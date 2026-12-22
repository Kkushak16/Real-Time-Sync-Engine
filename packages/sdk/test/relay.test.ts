// Integration: the TypeScript client against the real Go relay binary.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { Replica } from "../src/replica.js";
import { MemoryStorage } from "../src/storage/memory.js";
import { RelayConnection, RelayError, type RelayStatus } from "../src/relay.js";
import { generateDeviceKey, keyFromSeed, mintToken, publicKeyBytes } from "../src/auth.js";
import { toHex } from "../src/protocol.js";
import { generateBoxKey, Keyring, openKeyring, sealKeyring } from "../src/crypto.js";
import { CrdtDoc } from "../src/doc.js";

const relayDir = resolve(fileURLToPath(new URL("../../../relay", import.meta.url)));
const goBin = process.env.GO ?? (existsSync("D:/go/bin/go.exe") ? "D:/go/bin/go.exe" : "go");
const hasGo = (() => {
  try {
    execFileSync(goBin, ["version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const dir = mkdtempSync(join(tmpdir(), "rtse-relay-"));
const relayBin = join(dir, process.platform === "win32" ? "relay.exe" : "relay");
let root: Awaited<ReturnType<typeof keyFromSeed>>;
const procs = new Set<ChildProcess>();
const cleanups: (() => Promise<void>)[] = [];

beforeAll(async () => {
  if (!hasGo) return;
  execFileSync(goBin, ["build", "-o", relayBin, "./cmd/relay"], { cwd: relayDir, stdio: "inherit" });
  root = await keyFromSeed(randomBytes(32));
}, 180_000);

afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
  for (const p of procs) p.kill();
  procs.clear();
});
afterAll(() => {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
  } catch {
    // shortcut: Windows can keep relay.exe locked after exit, leaving a temp dir behind; harmless
  }
});

async function startRelay(opts: { addr?: string; db?: string; rootPub?: Uint8Array; args?: string[] } = {}) {
  const db = opts.db ?? join(dir, `${randomUUID()}.db`);
  const p = spawn(relayBin, ["serve", "-addr", opts.addr ?? "127.0.0.1:0", "-db", db, "-root-pub", toHex(opts.rootPub ?? root.publicKey), ...(opts.args ?? [])]);
  procs.add(p);
  const addr = await new Promise<string>((ok, fail) => {
    createInterface({ input: p.stdout! }).on("line", (l) => l.startsWith("READY ") && ok(l.slice(6)));
    p.on("exit", (c) => fail(new Error(`relay exited ${c}`)));
  });
  const stop = () => new Promise<void>((ok) => { p.once("exit", () => ok()); p.kill(); procs.delete(p); });
  return { url: `ws://${addr}`, addr, db, stop };
}

async function device(can = ["read", "write:main"], tokenRoot = root) {
  const key = await generateDeviceKey();
  const pub = await publicKeyBytes(key.publicKey);
  const token = await mintToken(tokenRoot, { sub: pub, kind: "human", docs: ["*"], can, exp: Math.floor(Date.now() / 1000) + 3600 });
  return { key, pub, token };
}

// One document key per doc, shared by every member. Each client gets its own copy.
const rings = new Map<string, Keyring>();
const ringFor = (doc: string) => {
  if (!rings.has(doc)) rings.set(doc, Keyring.create(doc));
  const r = rings.get(doc)!;
  return new Keyring(doc, r.entries(), r.current);
};

async function client(url: string, docId: string, extra: { lock?: string | false; dev?: Awaited<ReturnType<typeof device>>; storage?: MemoryStorage; keys?: Keyring } = {}) {
  const dev = extra.dev ?? (await device());
  const errors: unknown[] = [];
  const statuses: RelayStatus[] = [];
  const replica = await Replica.open({ docId, storage: extra.storage ?? new MemoryStorage(), channel: false });
  const relay = new RelayConnection({
    url, token: dev.token, deviceKey: dev.key.privateKey, devicePublicKey: dev.pub,
    lock: extra.lock ?? false, backoff: { minMs: 50, maxMs: 200 },
    onError: (e) => errors.push(e), onStatus: (s) => statuses.push(s),
  });
  const keys = extra.keys ?? ringFor(docId);
  await relay.attach(replica, keys);
  relay.start();
  cleanups.push(async () => { await relay.close(); await replica.close(); });
  return { replica, relay, errors, statuses, dev, keys };
}

const text = (r: Replica) => r.doc.loro.getText("t").toString();
const type = (r: Replica, s: string) => {
  const t = r.doc.loro.getText("t");
  t.insert(t.length, s);
  r.commit();
};
// Outbox writes are async: wait for them before asking whether the relay has acked everything.
const drained = (r: Replica) => async () => {
  await r.flush();
  return (await r.pending()).length === 0;
};

async function waitFor(check: () => boolean | Promise<boolean>, what = "condition", ms = 8000) {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe.skipIf(!hasGo)("RelayConnection against the Go relay", () => {
  it("two devices converge through the relay", async () => {
    const r = await startRelay();
    const doc = randomUUID();
    const a = await client(r.url, doc);
    const b = await client(r.url, doc);
    await waitFor(() => a.relay.status === "online" && b.relay.status === "online", "online");
    type(a.replica, "hello ");
    await waitFor(() => text(b.replica) === "hello ", "b to see a");
    type(b.replica, "world");
    await waitFor(() => text(a.replica) === "hello world", "a to see b");
    await waitFor(async () => (await drained(a.replica)()) && (await drained(b.replica)()), "outboxes to drain");
    expect(a.errors).toEqual([]);
    expect(b.errors).toEqual([]);
  });

  it("a late device catches up, then gets live updates", async () => {
    const r = await startRelay();
    const doc = randomUUID();
    const a = await client(r.url, doc);
    for (const ch of "abcde") type(a.replica, ch);
    await waitFor(async () => (await drained(a.replica)()), "a flushed");
    const b = await client(r.url, doc);
    await waitFor(() => text(b.replica) === "abcde", "catch-up");
    type(a.replica, "f");
    await waitFor(() => text(b.replica) === "abcdef", "live update");
  });

  it("edits made while the relay is down are sent on reconnect, and only deltas are resent", async () => {
    let r = await startRelay();
    const doc = randomUUID();
    const a = await client(r.url, doc);
    type(a.replica, "before ");
    await waitFor(async () => (await drained(a.replica)()), "first flush");

    await r.stop();
    await waitFor(() => a.relay.status === "offline", "offline");
    type(a.replica, "offline1 ");
    type(a.replica, "offline2");
    await a.replica.flush(); // outbox writes are async
    expect((await a.replica.pending()).length).toBe(2);

    const applied = vi.spyOn(a.replica, "applyRemote");
    r = await startRelay({ addr: r.addr, db: r.db }); // same port and log
    await waitFor(async () => a.relay.status === "online" && (await drained(a.replica)()), "reconnect + flush");
    expect(applied).not.toHaveBeenCalled(); // resumed from its cursor: nothing re-downloaded

    const b = await client(r.url, doc);
    await waitFor(() => text(b.replica) === "before offline1 offline2", "b to get everything");
  });

  it("starts offline and connects once the relay appears", async () => {
    const probe = await startRelay();
    const addr = probe.addr;
    await probe.stop();
    const doc = randomUUID();
    const a = await client(`ws://${addr}`, doc);
    type(a.replica, "queued while no relay existed");
    await new Promise((res) => setTimeout(res, 150));
    expect(a.relay.status).not.toBe("online");
    await startRelay({ addr });
    await waitFor(async () => (await drained(a.replica)()), "flush after relay starts");
  });

  it("detects a relay that rewinds history (rollback)", async () => {
    const r1 = await startRelay();
    const doc = randomUUID();
    const storage = new MemoryStorage();
    const dev = await device();
    const a = await client(r1.url, doc, { storage, dev });
    for (const ch of "xyz") type(a.replica, ch);
    await waitFor(async () => (await drained(a.replica)()), "flushed to r1");
    await a.relay.close();
    await a.replica.close();

    const r2 = await startRelay(); // a fresh, empty log: same keys, history gone
    const again = await client(r2.url, doc, { storage, dev });
    await waitFor(() => again.errors.length > 0, "rollback error");
    expect(again.errors[0]).toBeInstanceOf(RelayError);
    expect((again.errors[0] as RelayError).kind).toBe("rollback");
    expect(text(again.replica)).toBe("xyz"); // local data untouched
  });

  it("stops on a rejected token instead of retrying forever", async () => {
    const r = await startRelay();
    const stranger = await keyFromSeed(randomBytes(32));
    const a = await client(r.url, randomUUID(), { dev: await device(["read"], stranger) });
    await waitFor(() => a.relay.status === "unauthorized", "unauthorized");
    await new Promise((res) => setTimeout(res, 400));
    expect(a.statuses.filter((s) => s === "connecting")).toHaveLength(1);
    expect((a.errors[0] as RelayError).kind).toBe("auth");
  });

  it("a read-only device receives but cannot write", async () => {
    const r = await startRelay();
    const doc = randomUUID();
    const w = await client(r.url, doc);
    const ro = await client(r.url, doc, { dev: await device(["read"]) });
    type(w.replica, "from writer");
    await waitFor(() => text(ro.replica) === "from writer", "reader sees writes");
    type(ro.replica, "!");
    await waitFor(() => ro.errors.some((e) => (e as RelayError).kind === "forbidden"), "forbidden error");
    await new Promise((res) => setTimeout(res, 200));
    expect(text(w.replica)).toBe("from writer");
  });

  it("relays presence to other devices only", async () => {
    const r = await startRelay();
    const doc = randomUUID();
    const seen: string[] = [];
    const dev = await device();
    const replica = await Replica.open({ docId: doc, storage: new MemoryStorage(), channel: false });
    const b = new RelayConnection({
      url: r.url, token: dev.token, deviceKey: dev.key.privateKey, devicePublicKey: dev.pub, lock: false,
      onPresence: (_doc, from, data) => seen.push(`${toHex(from).slice(0, 8)}:${new TextDecoder().decode(data)}`),
    });
    await b.attach(replica, ringFor(doc));
    b.start();
    cleanups.push(async () => { await b.close(); await replica.close(); });
    const a = await client(r.url, doc);
    await waitFor(() => a.relay.status === "online" && b.status === "online", "online");
    await new Promise((res) => setTimeout(res, 100)); // let both finish SYNC
    a.relay.sendPresence(doc, new TextEncoder().encode("cursor@3"));
    await waitFor(() => seen.length === 1, "presence");
    expect(seen[0]).toBe(`${toHex(a.dev.pub).slice(0, 8)}:cursor@3`);
  });

  it("only one connection per device holds the relay lock (leader tab)", async () => {
    const r = await startRelay();
    const doc = randomUUID();
    const lock = `rtse:test:${randomUUID()}`;
    const dev = await device();
    const first = await client(r.url, doc, { lock, dev });
    await waitFor(() => first.relay.status === "online", "leader online");
    const second = await client(r.url, doc, { lock, dev });
    await new Promise((res) => setTimeout(res, 200));
    expect(second.relay.status).toBe("waiting-for-leader");
    await first.relay.close();
    await waitFor(() => second.relay.status === "online", "follower takes over");
  });

  it("the relay's database never holds plaintext, and its log passes the keyless audit", async () => {
    const r = await startRelay();
    const doc = randomUUID();
    const marker = `SECRET-${randomUUID()}`;
    const plain = new CrdtDoc();
    plain.loro.getText("t").insert(0, marker);
    plain.commit();
    expect(Buffer.from(plain.exportSince()).includes(marker)).toBe(true); // unencrypted, the update would leak it

    const a = await client(r.url, doc);
    const b = await client(r.url, doc);
    type(a.replica, marker);
    await waitFor(() => text(b.replica) === marker, "b decrypts the update");
    a.relay.sendPresence(doc, new TextEncoder().encode(marker));
    await waitFor(async () => (await drained(a.replica)()), "stored");
    await r.stop();

    for (const f of [r.db, `${r.db}-wal`].filter(existsSync)) expect(readFileSync(f).includes(marker)).toBe(false);
    const out = execFileSync(relayBin, ["audit", "-db", r.db], { encoding: "utf8" });
    expect(out).toContain("1 documents verified");
  });

  it("key rotation: a member without the new key stops, then resumes once it is shared", async () => {
    const r = await startRelay();
    const doc = randomUUID();
    const a = await client(r.url, doc);
    const b = await client(r.url, doc);
    type(a.replica, "one ");
    await waitFor(() => text(b.replica) === "one ", "b reads epoch 1");

    a.keys.rotate(); // e.g. a third member was removed
    type(a.replica, "two");
    await waitFor(() => b.errors.some((e) => (e as RelayError).kind === "key"), "b lacks epoch 2");
    expect(text(b.replica)).toBe("one ");

    const bBox = await generateBoxKey(); // b's key for receiving keyrings
    const received = await openKeyring(await sealKeyring(a.keys, bBox.publicKey), bBox);
    for (const [epoch, key] of received.entries()) b.keys.add(epoch, key);
    b.relay.detach(doc);
    await b.relay.attach(b.replica, b.keys);
    await waitFor(() => text(b.replica) === "one two", "b resumes with epoch 2");
  });
});

describe.skipIf(!hasGo)("fleet-aware compaction (spec §11)", () => {
  const audit = (db: string) => execFileSync(relayBin, ["audit", "-db", db], { encoding: "utf8" });
  const compacted = (db: string) => Number(/\((\d+) compacted\)/.exec(audit(db))?.[1] ?? 0);
  const isShallow = (r: Replica) => r.doc.loro.isShallow();

  /** b syncs and reports, then goes offline and edits; returns b's storage and identity to come back with. */
  const reported = (db: string, doc: string, pub: Uint8Array) => {
    const d = new DatabaseSync(db, { readOnly: true });
    try { return d.prepare("SELECT 1 FROM reports WHERE doc = ? AND device = ?").get(doc, pub) !== undefined; }
    finally { d.close(); }
  };

  async function offlineDevice(url: string, db: string, doc: string) {
    const storage = new MemoryStorage();
    const dev = await device();
    const keys = ringFor(doc);
    const b = await client(url, doc, { storage, dev, keys });
    await waitFor(() => b.relay.status === "online" && text(b.replica).length > 0, "b synced");
    await waitFor(() => reported(db, doc, dev.pub), "b's REPORT reaches the relay");
    await b.relay.close();
    type(b.replica, " [b offline]");
    await b.replica.flush();
    await b.replica.close();
    return { storage, dev, keys };
  }

  it("a new device starts from the snapshot; the relay's log is pruned and still audits", async () => {
    const r = await startRelay({ args: ["-compact-every", "5"] });
    const doc = randomUUID();
    const a = await client(r.url, doc);
    for (const ch of "abcdefgh") type(a.replica, ch);
    await waitFor(async () => (await drained(a.replica)()) && compacted(r.db) > 0, "compaction");
    const c = await client(r.url, doc);
    await waitFor(() => text(c.replica) === "abcdefgh", "c from snapshot");
    expect(isShallow(c.replica)).toBe(true); // it never downloaded the pruned history
    type(c.replica, "!");
    await waitFor(() => text(a.replica) === "abcdefgh!", "c writes on top");
    expect(a.errors).toEqual([]);
    expect(c.errors).toEqual([]);
  });

  it("an offline device holds compaction back, so its queued edit still merges", async () => {
    const r = await startRelay({ args: ["-compact-every", "5"] });
    const doc = randomUUID();
    const a = await client(r.url, doc);
    type(a.replica, "start");
    await waitFor(drained(a.replica), "start on the relay"); // so b's first SYNC, and its REPORT, include it
    const b = await offlineDevice(r.url, r.db, doc);
    for (const ch of "12345678") type(a.replica, ch);
    await waitFor(async () => (await drained(a.replica)()) && compacted(r.db) > 0, "compaction while b is away");

    const back = await client(r.url, doc, b); // b returns: behind the snapshot, with a queued edit
    await waitFor(() => text(a.replica).includes("[b offline]"), "a gets b's offline edit");
    await waitFor(() => text(back.replica) === text(a.replica), "b converges");
    expect(back.errors).toEqual([]);
    expect(a.errors).toEqual([]);
  });

  it("a device offline longer than max-offline is evicted: it stops, keeping its local edits", async () => {
    const r = await startRelay({ args: ["-compact-every", "5", "-max-offline", "1s"] });
    const doc = randomUUID();
    const a = await client(r.url, doc);
    type(a.replica, "start");
    await waitFor(drained(a.replica), "start on the relay"); // so b's first SYNC, and its REPORT, include it
    const b = await offlineDevice(r.url, r.db, doc);
    await new Promise((res) => setTimeout(res, 2500)); // b's report ages out
    for (const ch of "12345678") type(a.replica, ch);
    await waitFor(async () => (await drained(a.replica)()) && compacted(r.db) > 0, "compaction without b");

    const back = await client(r.url, doc, b);
    await waitFor(() => back.errors.some((e) => (e as RelayError).kind === "evicted"), "evicted");
    expect(text(back.replica)).toContain("[b offline]"); // nothing lost locally
    expect(text(a.replica)).not.toContain("[b offline]"); // and nothing unmergeable was sent
  });
});
