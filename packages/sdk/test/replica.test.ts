import { afterAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Replica } from "../src/replica.js";
import { MemoryStorage } from "../src/storage/memory.js";
import { SqliteStorage } from "../src/storage/sqlite.js";
import { CrdtDoc } from "../src/doc.js";

const dir = mkdtempSync(join(tmpdir(), "rtse-replica-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const text = (r: Replica) => r.doc.loro.getText("t").toString();
const type = (r: Replica, s: string) => {
  const t = r.doc.loro.getText("t");
  t.insert(t.length, s);
  r.commit();
};
async function waitFor(check: () => boolean, ms = 2000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe("Replica: persistence and outbox", () => {
  it("offline edits survive a restart", async () => {
    const path = join(dir, `${randomUUID()}.db`);
    let storage = new SqliteStorage(path);
    const a = await Replica.open({ docId: "d", storage, channel: false });
    type(a, "hello");
    type(a, " world");
    await a.close();
    await storage.close();

    storage = new SqliteStorage(path);
    const b = await Replica.open({ docId: "d", storage, channel: false });
    expect(text(b)).toBe("hello world");
    await b.close();
    await storage.close();
  });

  it("queues each commit with an increasing seq that continues after restart and ack", async () => {
    const path = join(dir, `${randomUUID()}.db`);
    let storage = new SqliteStorage(path);
    const a = await Replica.open({ docId: "d", storage, channel: false });
    type(a, "a");
    type(a, "b");
    type(a, "c");
    await a.flush();
    expect((await a.pending()).map((p) => p.seq)).toEqual([1, 2, 3]);
    await a.ack(2);
    await a.close();
    await storage.close();

    storage = new SqliteStorage(path);
    const b = await Replica.open({ docId: "d", storage, channel: false });
    type(b, "d");
    await b.flush();
    expect((await b.pending()).map((p) => p.seq)).toEqual([3, 4]);
    await b.close();
    await storage.close();
  });

  it("compacts stored updates into a snapshot on open", async () => {
    const storage = new MemoryStorage();
    const a = await Replica.open({ docId: "d", storage, channel: false });
    for (const ch of "abcde") type(a, ch);
    await a.close();

    const b = await Replica.open({ docId: "d", storage, channel: false, compactAfter: 3 });
    const stored = await storage.load("d");
    expect(stored.snapshot).not.toBeNull();
    expect(stored.updates).toHaveLength(0);
    expect(text(b)).toBe("abcde");
    expect((await b.pending()).length).toBe(5); // outbox untouched by compaction
    await b.close();
  });

  it("applyRemote persists the update but does not queue it", async () => {
    const storage = new MemoryStorage();
    const src = await Replica.open({ docId: "x", storage: new MemoryStorage(), channel: false });
    type(src, "from relay");
    const r = await Replica.open({ docId: "d", storage, channel: false });
    await r.applyRemote(src.doc.exportSince());
    expect(text(r)).toBe("from relay");
    expect(await r.pending()).toEqual([]);
    expect((await storage.load("d")).updates).toHaveLength(1);
    await Promise.all([src.close(), r.close()]);
  });
});

describe("Replica: cross-tab sync (BroadcastChannel)", () => {
  it("an edit in one tab appears in the other", async () => {
    const docId = randomUUID();
    const storage = new MemoryStorage(); // tabs of one origin share storage
    const a = await Replica.open({ docId, storage });
    const b = await Replica.open({ docId, storage });
    type(a, "hi from a");
    await waitFor(() => text(b) === "hi from a");
    await Promise.all([a.close(), b.close()]);
  });

  it("concurrent edits in both tabs converge", async () => {
    const docId = randomUUID();
    const storage = new MemoryStorage();
    const a = await Replica.open({ docId, storage });
    const b = await Replica.open({ docId, storage });
    for (let i = 0; i < 20; i++) {
      type(a, "a");
      type(b, "b");
    }
    await waitFor(() => text(a).length === 40 && text(a) === text(b));
    await Promise.all([a.close(), b.close()]);
  });

  it("a late tab catches up through hello, even without shared storage", async () => {
    const docId = randomUUID();
    const a = await Replica.open({ docId, storage: new MemoryStorage() });
    type(a, "written before b opened");
    await a.flush();
    const b = await Replica.open({ docId, storage: new MemoryStorage() });
    await waitFor(() => text(b) === "written before b opened");
    await Promise.all([a.close(), b.close()]);
  });

  it("reports malformed or corrupt messages instead of crashing", async () => {
    const docId = randomUUID();
    const onError = vi.fn();
    const r = await Replica.open({ docId, storage: new MemoryStorage(), onError });
    const evil = new BroadcastChannel(`rtse:${docId}`);
    evil.postMessage({ t: "update", u: "not bytes" });
    evil.postMessage({ t: "update", u: new Uint8Array([1, 2, 3, 4]) });
    await waitFor(() => onError.mock.calls.length >= 2);
    type(r, "still works");
    expect(text(r)).toBe("still works");
    evil.close();
    await r.close();
  });
});

describe("safeVersion (spec §11)", () => {
  it("counts a commit whose outbox write is still in flight (found by the chaos test)", async () => {
    const storage = new MemoryStorage();
    const append = storage.appendLocal.bind(storage);
    storage.appendLocal = async (doc, u) => { await new Promise((r) => setTimeout(r, 50)); return append(doc, u); };
    const r = await Replica.open({ docId: "d", storage, channel: false });
    r.doc.loro.getText("t").insert(0, "a");
    r.commit(); // queued; depends on nothing
    const other = new CrdtDoc();
    other.loro.getText("t").insert(0, "x");
    other.commit();
    r.doc.import(other.exportSince()); // arrives while the write above is still pending
    // The queued edit was made without "x": history up to "x" must not count as safe to cut.
    expect(CrdtDoc.covers(await r.safeVersion(), other.version())).toBe(false);
    await r.close();
  });
});
