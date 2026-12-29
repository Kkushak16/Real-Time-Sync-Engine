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
import { RelayConnection, RelayError, type Proposal, type RelayStatus } from "../src/relay.js";
import { preconnect, takePreconnected } from "../src/preconnect.js";
import { forkId, openFork, previewMerge } from "../src/agents.js";
import { generateDeviceKey, keyFromSeed, mintToken, publicKeyBytes } from "../src/auth.js";
import { toHex } from "../src/protocol.js";
import { generateBoxKey, Keyring, keyringFor, openKeyring, sealKeyring } from "../src/crypto.js";
import { CrdtDoc } from "../src/doc.js";
import { Workspace } from "../src/workspace.js";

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

async function device(can = ["read", "write:main"], tokenRoot = root, kind: "human" | "agent" = "human") {
  const key = await generateDeviceKey();
  const pub = await publicKeyBytes(key.publicKey);
  const token = await mintToken(tokenRoot, { sub: pub, kind, docs: ["*"], can, exp: Math.floor(Date.now() / 1000) + 3600 });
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
  const proposals: Proposal[] = [];
  const presence: { data: string; kind?: string }[] = [];
  const replica = await Replica.open({ docId, storage: extra.storage ?? new MemoryStorage(), channel: false });
  const relay = new RelayConnection({
    url, token: dev.token, deviceKey: dev.key.privateKey, devicePublicKey: dev.pub,
    lock: extra.lock ?? false, backoff: { minMs: 50, maxMs: 200 },
    onError: (e) => errors.push(e), onStatus: (s) => statuses.push(s),
    onProposal: (p) => proposals.push(p),
    onPresence: (_d, _f, data, kind) => presence.push({ data: new TextDecoder().decode(data), kind }),
  });
  const keys = extra.keys ?? ringFor(docId);
  await relay.attach(replica, keys);
  relay.start();
  cleanups.push(async () => { await relay.close(); await replica.close(); });
  return { replica, relay, errors, statuses, dev, keys, proposals, presence };
}

const text = (r: Replica) => r.doc.crdt.getText("t").toString();
const type = (r: Replica, s: string) => {
  const t = r.doc.crdt.getText("t");
  t.insert(t.length, s);
  r.commit();
};
// Outbox writes are async: wait for them before asking whether the relay has acked everything.
const drained = (r: Replica) => async () => {
  await r.flush();
  return (await r.pending()).length === 0;
};

const audit = (db: string) => execFileSync(relayBin, ["audit", "-db", db], { encoding: "utf8" });
const compacted = (db: string) => Number(/\((\d+) compacted\)/.exec(audit(db))?.[1] ?? 0);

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

  it("a token still being fetched: the socket opens first and HELLO waits for it", async () => {
    const r = await startRelay();
    const doc = randomUUID();
    const a = await client(r.url, doc);
    type(a.replica, "hi");
    await waitFor(drained(a.replica), "a's edit on the relay");
    const dev = await device();
    let opened = false, release!: () => void;
    const token = new Promise<Uint8Array>((res) => (release = () => res(dev.token)));
    const replica = await Replica.open({ docId: doc, storage: new MemoryStorage(), channel: false });
    const b = new RelayConnection({
      url: r.url, token, deviceKey: dev.key.privateKey, devicePublicKey: dev.pub, lock: false,
      onStatus: (s) => { if (s === "connecting") setTimeout(() => { opened = true; release(); }, 300); },
    });
    await b.attach(replica, ringFor(doc));
    b.start();
    cleanups.push(async () => { await b.close(); await replica.close(); });
    await waitFor(() => text(replica) === "hi", "b syncs once its token arrives");
    expect(opened).toBe(true);
  });

  it.each(["open, its CHALLENGE buffered", "still connecting"])("adopts a preconnected socket (%s)", async (when) => {
    const r = await startRelay();
    const doc = randomUUID();
    const a = await client(r.url, doc);
    type(a.replica, "hi");
    await waitFor(drained(a.replica), "a's edit on the relay");
    const pre = preconnect(r.url);
    if (when.startsWith("open")) await waitFor(() => pre.early.length > 0, "challenge buffered");
    let frames = 0;
    pre.ws.addEventListener("message", () => frames++); // traffic on this socket proves it was adopted
    const dev = await device();
    const replica = await Replica.open({ docId: doc, storage: new MemoryStorage(), channel: false });
    const b = new RelayConnection({
      url: r.url, token: dev.token, socket: takePreconnected(r.url), deviceKey: dev.key.privateKey, devicePublicKey: dev.pub, lock: false,
    });
    await b.attach(replica, ringFor(doc));
    b.start();
    cleanups.push(async () => { await b.close(); await replica.close(); });
    await waitFor(() => text(replica) === "hi", "b syncs over the adopted socket");
    expect(frames).toBeGreaterThan(1); // more than the CHALLENGE: the session ran on it
    expect(takePreconnected(r.url)).toBeUndefined(); // handed out once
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
    plain.crdt.getText("t").insert(0, marker);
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
  const isShallow = (r: Replica) => r.doc.crdt.isShallow();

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

  it("a device offline longer than max-offline rejoins: its edits are replayed on the snapshot", async () => {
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
    await waitFor(() => text(back.replica) === text(a.replica) && text(a.replica).includes("[b offline]"), "b's edits merge");
    expect(back.errors.filter((e) => e instanceof RelayError)).toEqual([]);
  });
});

describe.skipIf(!hasGo)("agents on forks (spec §12, ADR-0005)", () => {
  type Client = Awaited<ReturnType<typeof client>>;

  /** An agent device: reads main, edits a fork, proposes it. Returns its fork replica. */
  async function agentEdits(url: string, doc: string, name: string, edit: (t: string) => string) {
    const agent = await client(url, doc, { dev: await device(["read", "fork"], root, "agent") });
    await waitFor(() => agent.replica.doc.crdt.getText("t").length > 0, "agent synced main");
    const fork = await openFork(agent.replica, name, new MemoryStorage());
    const base = agent.replica.doc.version();
    await agent.relay.attach(fork, keyringFor(agent.keys, fork.docId));
    const t = fork.doc.crdt.getText("t");
    t.update(edit(t.toString()));
    fork.commit();
    await waitFor(drained(fork), "fork edits on the relay");
    const unpin = agent.relay.pin(doc, base);
    agent.relay.propose(doc, fork.docId, { title: `edit by ${name}`, summary: "test", base });
    cleanups.push(() => fork.close());
    return { agent, fork, unpin };
  }

  /** The reviewer opens the fork through the relay, previews it, and merges or rejects. */
  async function review(human: Client, fork: string, accept: boolean) {
    await waitFor(() => human.proposals.some((p) => p.fork === fork && p.state === "open"), "proposal reaches the human");
    const name = fork.split("~")[1];
    const f = await openFork(human.replica, name, new MemoryStorage());
    await human.relay.attach(f, keyringFor(human.keys, f.docId));
    await waitFor(async () => (await f.getCursor())?.pos === 1, "reviewer has the fork's edits");
    const preview = previewMerge(human.replica.doc, f.doc);
    if (accept) await human.replica.merge(preview.update);
    human.relay.resolve(human.replica.docId, fork, accept ? "accepted" : "rejected");
    human.relay.detach(f.docId);
    await f.close();
    return preview;
  }

  it("an agent proposes on a fork; a human previews, accepts, and the merge reaches everyone", async () => {
    const r = await startRelay();
    const doc = randomUUID();
    const human = await client(r.url, doc);
    type(human.replica, "hello world");
    await waitFor(drained(human.replica), "main written");

    const { agent, fork } = await agentEdits(r.url, doc, "claude-1", (t) => t.replace("world", "brave world"));
    expect(text(human.replica)).toBe("hello world"); // nothing reaches main before review
    await waitFor(() => human.proposals.length > 0, "proposal");
    expect(human.proposals[0]).toMatchObject({ fork: fork.docId, kind: "agent", state: "open", title: "edit by claude-1" });

    const preview = await review(human, fork.docId, true);
    expect(preview.after).toEqual({ t: "hello brave world" });
    await waitFor(() => text(agent.replica) === "hello brave world", "the merge reaches the agent's main");
    await waitFor(() => agent.proposals.some((x) => x.state === "accepted"), "agent learns the verdict");
    expect(human.errors).toEqual([]);
    expect(agent.errors).toEqual([]);
    expect(audit(r.db)).toContain("ok"); // the merge is an ordinary signed entry by the human
  });

  it("a rejected proposal changes nothing", async () => {
    const r = await startRelay();
    const doc = randomUUID();
    const human = await client(r.url, doc);
    type(human.replica, "keep me");
    await waitFor(drained(human.replica), "main written");
    const { agent, fork } = await agentEdits(r.url, doc, "claude-2", () => "replaced");
    await review(human, fork.docId, false);
    await waitFor(() => agent.proposals.some((x) => x.state === "rejected"), "agent learns the verdict");
    expect(text(human.replica)).toBe("keep me");
  });

  it("an agent cannot write to main, and its presence is labelled", async () => {
    const r = await startRelay();
    const doc = randomUUID();
    const human = await client(r.url, doc);
    type(human.replica, "x");
    const agent = await client(r.url, doc, { dev: await device(["read", "fork", "write:main"], root, "agent") });
    await waitFor(() => agent.relay.status === "online" && text(agent.replica) === "x", "agent online");
    agent.relay.sendPresence(doc, new TextEncoder().encode("claude here"));
    await waitFor(() => human.presence.some((p) => p.data === "claude here" && p.kind === "agent"), "agent presence");
    type(agent.replica, "!");
    await waitFor(() => agent.errors.some((e) => (e as RelayError).kind === "forbidden"), "4403 for an agent on main");
    expect(text(human.replica)).toBe("x");
  });

  it("an open fork pins its base: a device that joins after compaction can still merge it", async () => {
    const r = await startRelay({ args: ["-compact-every", "8"] });
    const doc = randomUUID();
    const human = await client(r.url, doc);
    type(human.replica, "base");
    await waitFor(drained(human.replica), "main written");
    const { agent, fork } = await agentEdits(r.url, doc, "claude-3", (t) => t + " +agent");
    for (const ch of "1234") type(human.replica, ch); // 5 entries: below the trigger
    await waitFor(() => text(agent.replica) === "base1234", "agent's main moves past the fork's base");
    await new Promise((res) => setTimeout(res, 1500)); // its newer version is reported, so only the pin holds the base
    for (const ch of "56789") type(human.replica, ch);
    await waitFor(async () => (await drained(human.replica)()) && compacted(r.db) > 0, "compaction");

    const late = await client(r.url, doc); // starts from the snapshot
    await waitFor(() => text(late.replica) === "base123456789", "late device synced");
    expect(late.replica.doc.crdt.isShallow()).toBe(true);
    await review(late, fork.docId, true);
    // Both inserted at position 4 concurrently; peer ids decide the order, so check both survived.
    expect(text(late.replica)).toMatch(/^base(123456789 \+agent| \+agent123456789)$/);
    expect(late.errors).toEqual([]);
  });
});


describe.skipIf(!hasGo)("partial sync (spec §13)", () => {
  async function member(url: string, id: string, ring: Keyring, window: number, docs = [`${id}/*`]) {
    const key = await generateDeviceKey();
    const pub = await publicKeyBytes(key.publicKey);
    const token = await mintToken(root, { sub: pub, kind: "human", docs, can: ["read", "write:main"], exp: Math.floor(Date.now() / 1000) + 3600 });
    const storage = new MemoryStorage();
    const errors: unknown[] = [];
    const relay = new RelayConnection({
      url, token, deviceKey: key.privateKey, devicePublicKey: pub, lock: false, backoff: { minMs: 50, maxMs: 200 },
      onError: (e) => errors.push(e),
    }).start();
    const ws = await Workspace.open({ id, keys: new Keyring(ring.doc, ring.entries(), ring.current), storage, relay, window });
    cleanups.push(() => relay.close());
    return { ws, relay, storage, errors };
  }
  const empty = async (storage: MemoryStorage, id: string) => {
    const s = await storage.load(id);
    return !s.snapshot && s.updates.length === 0;
  };

  it("a 10k-doc workspace syncs only a 50-doc window, fetches the rest on demand, and converges", async () => {
    const r = await startRelay();
    const ring = Keyring.create("ws-keys");
    const w = await member(r.url, "team", ring, 60);
    const names = Array.from({ length: 60 }, (_, i) => `doc-${i}`);
    for (const [i, name] of names.entries()) {
      type(await w.ws.open(name), name);
      w.ws.touch(name, `Title ${i}`, 100_000 + i);
    }
    for (let b = 0; b < 4; b++) {
      w.ws.touchAll(Array.from({ length: 2485 }, (_, i) => ({ name: `old-${b}-${i}`, updated: b * 2485 + i })));
    }
    expect(w.ws.list()).toHaveLength(10_000);
    for (const name of names) await waitFor(drained((await w.ws.open(name))), `writer drained ${name}`);
    await waitFor(drained(w.ws.index), "writer index drained");

    const rd = await member(r.url, "team", ring, 50);
    const window = names.slice(10);
    await waitFor(() => rd.ws.list().length === 10_000, "reader index");
    await rd.ws.refresh();
    expect(rd.ws.synced().sort()).toEqual([...window].sort());
    for (const name of window) {
      const doc = await rd.ws.open(name);
      await waitFor(() => text(doc) === name, `reader has ${name}`);
      rd.ws.close(name);
    }
    // Outside the window: nothing stored until opened, then fetched on demand.
    expect(await empty(rd.storage, rd.ws.docId("doc-0"))).toBe(true);
    expect(await empty(rd.storage, rd.ws.docId("old-0-0"))).toBe(true);
    const doc0 = await rd.ws.open("doc-0");
    await waitFor(() => text(doc0) === "doc-0", "doc-0 on demand");

    // Edits converge both ways; a bumped document moves into the window and the oldest leaves.
    type(await rd.ws.open("doc-55"), "+reader");
    await waitFor(async () => text(await w.ws.open("doc-55")) === "doc-55+reader", "writer sees reader's edit");
    rd.ws.close("doc-55");
    w.ws.touch("doc-1", undefined, 200_000);
    await waitFor(() => rd.ws.synced().includes("doc-1") && !rd.ws.synced().includes("doc-10"), "window moved");
    expect(rd.ws.synced()).toContain("doc-0"); // opened, so kept outside the window
    expect(rd.ws.synced()).toHaveLength(51);
    expect(w.ws.list().find((e) => e.name === "doc-1")?.title).toBe("Title 1");
    expect([...w.errors, ...rd.errors]).toEqual([]);

    // The relay sees "team/<tag>" ids only: no names or titles in its database.
    const db = readFileSync(r.db);
    for (const leak of ["doc-1", "Title 1", "old-0-0"]) expect(db.includes(leak)).toBe(false);
  }, 120_000);

  it("a workspace grant covers only its own workspace", async () => {
    const r = await startRelay();
    const ring = Keyring.create("ws-keys");
    const outsider = await member(r.url, "team", ring, 5, ["other/*"]);
    await waitFor(() => outsider.errors.length > 0, "outsider refused");
    expect(String(outsider.errors[0])).toMatch(/4403: token lacks read/);
  });
});

describe.skipIf(!hasGo)("chaos", () => {
  // Seeded, so a failure replays: CHAOS_SEED=<n> npm test.
  const seed = Number(process.env.CHAOS_SEED ?? Date.now() % 100_000);
  let s = seed;
  const rand = () => ((s = (s * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31);

  it(`relay crashes, a device going offline and compaction still converge (seed ${seed})`, async () => {
    const args = ["-compact-every", "20"];
    let r = await startRelay({ args });
    const doc = randomUUID();
    const clients = [await client(r.url, doc), await client(r.url, doc), await client(r.url, doc)];
    const flaky = { storage: new MemoryStorage(), dev: await device() };
    let away = await client(r.url, doc, flaky);
    let typed = 0;
    const edit = (c: { replica: Replica }) => {
      const t = c.replica.doc.crdt.getText("t");
      t.insert(Math.floor(rand() * (t.length + 1)), "abcdefghij"[Math.floor(rand() * 10)]);
      c.replica.commit();
      typed++;
    };

    for (let round = 0; round < 12; round++) {
      for (let i = 0; i < 8; i++) edit(clients[Math.floor(rand() * clients.length)]);
      edit(away);
      const roll = rand();
      if (roll < 0.3) {
        await r.stop(); // crash mid-stream: in-flight updates are lost and must be resent
        for (const c of clients) edit(c); // edits while the relay is down
        await new Promise((res) => setTimeout(res, rand() * 300));
        r = await startRelay({ addr: r.addr, db: r.db, args });
      } else if (roll < 0.5) {
        await away.relay.close(); // the device goes away and comes back with the same storage
        await away.replica.close();
        await new Promise((res) => setTimeout(res, rand() * 300));
        away = await client(r.url, doc, flaky);
        edit(away);
      }
      await new Promise((res) => setTimeout(res, rand() * 150));
    }

    const all = [...clients, away];
    try {
      await waitFor(async () => {
        for (const c of all) if (!(await drained(c.replica)())) return false;
        const t = text(all[0].replica);
        return t.length === typed && all.every((c) => text(c.replica) === t);
      }, `all ${all.length} replicas converge on ${typed} chars`, 30_000);
    } catch (e) {
      // Say which replica is stuck and how, so a failure under load can be diagnosed from the log.
      const state = await Promise.all(all.map(async (c, i) =>
        `#${i}: status=${c.relay.status} chars=${text(c.replica).length} pending=${(await c.replica.pending()).length} ` +
        `statuses=${c.statuses.slice(-6).join(">")} errors=${c.errors.map(String).join("; ") || "none"}`));
      throw new Error(`${(e as Error).message}\n${state.join("\n")}`);
    }
    const late = await client(r.url, doc); // a new device after all of it
    await waitFor(() => text(late.replica) === text(all[0].replica), "new device catches up", 15_000);
    expect(audit(r.db)).toMatch(/1 documents verified/);
    const halts = [...all, late].flatMap((c) => c.errors).filter((e) => e instanceof RelayError);
    expect(halts).toEqual([]);
  }, 120_000);
});
