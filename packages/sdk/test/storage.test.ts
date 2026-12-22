import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { afterAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { Storage } from "../src/storage/types.js";
import { MemoryStorage } from "../src/storage/memory.js";
import { SqliteStorage } from "../src/storage/sqlite.js";
import { IndexedDbStorage } from "../src/storage/indexeddb.js";

const dir = mkdtempSync(join(tmpdir(), "rtse-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const b = (...n: number[]) => new Uint8Array(n);

// Each adapter: make() opens a fresh store; reopen() reopens the same one (null if not durable).
type Adapter = { make: () => Promise<{ s: Storage; reopen: (() => Promise<Storage>) | null }> };
const adapters: Record<string, Adapter> = {
  memory: { make: async () => ({ s: new MemoryStorage(), reopen: null }) },
  sqlite: {
    make: async () => {
      const path = join(dir, `${randomUUID()}.db`);
      return { s: new SqliteStorage(path), reopen: async () => new SqliteStorage(path) };
    },
  },
  indexeddb: {
    make: async () => {
      const factory = new IDBFactory();
      return { s: await IndexedDbStorage.open("t", factory), reopen: () => IndexedDbStorage.open("t", factory) };
    },
  },
};

describe.each(Object.entries(adapters))("Storage contract: %s", (_, { make }) => {
  it("empty doc loads empty", async () => {
    const { s } = await make();
    expect(await s.load("d")).toEqual({ snapshot: null, updates: [], lastId: 0 });
    await s.close();
  });

  it("keeps updates in append order and reports lastId", async () => {
    const { s } = await make();
    await s.appendRemote("d", b(1));
    const { id } = await s.appendLocal("d", b(2));
    const loaded = await s.load("d");
    expect(loaded.updates).toEqual([b(1), b(2)]);
    expect(loaded.lastId).toBe(id);
    await s.close();
  });

  it("queues only local updates, with seq 1, 2, 3 ...", async () => {
    const { s } = await make();
    await s.appendLocal("d", b(1));
    await s.appendRemote("d", b(9));
    await s.appendLocal("d", b(2));
    expect(await s.pending("d")).toEqual([{ seq: 1, update: b(1) }, { seq: 2, update: b(2) }]);
    await s.close();
  });

  it("ack drops up to seq, and seq is never reused", async () => {
    const { s } = await make();
    await s.appendLocal("d", b(1));
    await s.appendLocal("d", b(2));
    await s.ack("d", 2);
    expect(await s.pending("d")).toEqual([]);
    expect((await s.appendLocal("d", b(3))).seq).toBe(3);
    await s.close();
  });

  it("compact keeps updates appended after load (another tab)", async () => {
    const { s } = await make();
    await s.appendRemote("d", b(1));
    const { lastId } = await s.load("d");
    await s.appendRemote("d", b(2)); // arrives between load and compact
    await s.compact("d", b(7, 7), lastId);
    expect(await s.load("d")).toMatchObject({ snapshot: b(7, 7), updates: [b(2)] });
    await s.close();
  });

  it("compact keeps the outbox", async () => {
    const { s } = await make();
    await s.appendLocal("d", b(1));
    await s.compact("d", b(7), (await s.load("d")).lastId);
    expect(await s.pending("d")).toEqual([{ seq: 1, update: b(1) }]);
    await s.close();
  });

  it("isolates documents", async () => {
    const { s } = await make();
    await s.appendLocal("a", b(1));
    await s.appendLocal("b", b(2));
    expect((await s.load("a")).updates).toEqual([b(1)]);
    expect((await s.appendLocal("b", b(3))).seq).toBe(2);
    await s.close();
  });

  it("stores the relay cursor per doc", async () => {
    const { s } = await make();
    expect(await s.getCursor("d")).toBeNull();
    await s.setCursor("d", { pos: 4, hash: b(9, 9) });
    await s.setCursor("d", { pos: 5, hash: b(8) });
    expect(await s.getCursor("d")).toEqual({ pos: 5, hash: b(8) });
    expect(await s.getCursor("other")).toBeNull();
    await s.close();
  });

  it("stores chain links with the cursor and finds them by position", async () => {
    const { s } = await make();
    expect(await s.chainHash("d", 1)).toBeNull();
    await s.setCursor("d", { pos: 2, hash: b(2) }, [{ pos: 1, hash: b(1) }, { pos: 2, hash: b(2) }]);
    await s.setCursor("d", { pos: 2, hash: b(2) }, [{ pos: 2, hash: b(2) }]); // re-adding is harmless
    expect(await s.chainHash("d", 1)).toEqual(b(1));
    expect(await s.chainHash("d", 2)).toEqual(b(2));
    expect(await s.chainHash("other", 2)).toBeNull();
    await s.close();
  });

  it("survives reopen: updates, snapshot, outbox and seq", async () => {
    const { s, reopen } = await make();
    if (!reopen) return; // memory is not durable
    await s.appendLocal("d", b(1));
    await s.compact("d", b(5), (await s.load("d")).lastId);
    await s.appendLocal("d", b(2));
    await s.setCursor("d", { pos: 3, hash: b(3) }, [{ pos: 3, hash: b(3) }]);
    await s.close();
    const s2 = await reopen();
    expect(await s2.getCursor("d")).toEqual({ pos: 3, hash: b(3) });
    expect(await s2.chainHash("d", 3)).toEqual(b(3));
    expect(await s2.load("d")).toMatchObject({ snapshot: b(5), updates: [b(2)] });
    expect((await s2.pending("d")).map((p) => p.seq)).toEqual([1, 2]);
    expect((await s2.appendLocal("d", b(3))).seq).toBe(3);
    await s2.close();
  });
});
