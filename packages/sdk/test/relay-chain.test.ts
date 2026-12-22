// A lying relay: the client must refuse tampered, forged, forked or gapped history (spec §5, §6, threat model T2/T3).
import { afterEach, describe, expect, it, vi } from "vitest";
import { Replica } from "../src/replica.js";
import { MemoryStorage } from "../src/storage/memory.js";
import { CrdtDoc } from "../src/doc.js";
import { RelayConnection, RelayError } from "../src/relay.js";
import { generateDeviceKey, publicKeyBytes } from "../src/auth.js";
import { encryptUpdate, Keyring, sealEnvelope, sealSnapshot } from "../src/crypto.js";
import { chainHash, decode, decodeFrame, encode, encodeFrame, GENESIS, T, type Envelope } from "../src/protocol.js";

type Script = (type: number, body: Record<string, unknown>, reply: (type: number, body: unknown) => void) => void;

// Minimal stand-in for the browser WebSocket, wired to a scripted fake relay.
function fakeWebSocket(script: Script) {
  return class FakeWS {
    static OPEN = 1;
    readyState = 1;
    binaryType = "arraybuffer";
    onopen?: () => void;
    onmessage?: (e: { data: ArrayBuffer }) => void;
    onclose?: (e: { code: number }) => void;
    constructor() {
      setTimeout(() => this.onopen?.());
    }
    send(frame: Uint8Array) {
      const { type, body } = decodeFrame(frame);
      script(type, decode(body), (t, b) => {
        const f = encodeFrame(t, b);
        setTimeout(() => this.onmessage?.({ data: f.buffer.slice(f.byteOffset, f.byteOffset + f.byteLength) as ArrayBuffer }));
      });
    }
    close() {
      this.readyState = 3;
    }
  };
}

// The document key shared by the client under test and an honest remote member.
const ring = Keyring.create("d");
const remote = (async () => {
  const k = await generateDeviceKey();
  return { key: k.privateKey, pub: await publicKeyBytes(k.publicKey) };
})();

/** A real envelope from the remote member: encrypted with `o.ring`, signed, then optionally altered. */
async function remoteEnv(seq: number, text: string, o: { ring?: Keyring; prev?: [number, Uint8Array]; alter?: (e: Envelope) => void } = {}) {
  const { key, pub } = await remote;
  const d = new CrdtDoc();
  d.loro.getText("t").insert(0, text);
  d.commit();
  const body = { doc: "d", device: pub, seq, ...encryptUpdate(o.ring ?? ring, pub, seq, d.exportSince()), vv: d.version(), prev_pos: o.prev?.[0] ?? 0, prev_hash: o.prev?.[1] ?? GENESIS };
  const env = decode<Envelope>(await sealEnvelope(key, body));
  o.alter?.(env);
  return encode(env);
}

/** A relay that serves `envs` as an honestly chained log: the chain checks pass, so later checks decide. */
const serves = (...envs: Uint8Array[]) => relayScript((_, __, reply) => {
  let hash: Uint8Array = GENESIS;
  const entries = envs.map((env, i) => ({ pos: i + 1, hash: (hash = chainHash(hash, env)), env }));
  reply(T.Sync, { doc: "d", head_pos: entries.length, entries, done: true });
});

// Handshake, then hand SUBSCRIBE / UPDATE to the test.
const relayScript = (onSubscribe: Script, onUpdate?: Script): Script => (type, body, reply) => {
  if (type === T.Hello) reply(T.Challenge, { nonce: new Uint8Array(32) });
  else if (type === T.HelloAck) reply(T.Welcome, { device: new Uint8Array(32) });
  else if (type === T.Subscribe) onSubscribe(type, body, reply);
  else if (type === T.Update) onUpdate?.(type, body, reply);
};

async function run(script: Script, before?: (r: Replica) => void | Promise<void>) {
  vi.stubGlobal("WebSocket", fakeWebSocket(script));
  const key = await generateDeviceKey();
  const replica = await Replica.open({ docId: "d", storage: new MemoryStorage(), channel: false });
  await before?.(replica);
  const errors: unknown[] = [];
  const relay = new RelayConnection({
    url: "ws://fake", token: new Uint8Array([1]), deviceKey: key.privateKey,
    devicePublicKey: await publicKeyBytes(key.publicKey), lock: false, onError: (e) => errors.push(e),
  });
  await relay.attach(replica, new Keyring("d", ring.entries(), ring.current));
  relay.start();
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 10));
  };
  return { replica, relay, errors, until };
}

afterEach(() => vi.unstubAllGlobals());

describe("client verifies the relay's hash chain", () => {
  it("accepts an honest chain", async () => {
    const env = await remoteEnv(1, "honest");
    const { replica, relay, errors, until } = await run(relayScript((_, __, reply) =>
      reply(T.Sync, { doc: "d", head_pos: 1, entries: [{ pos: 1, hash: chainHash(GENESIS, env), env }], done: true })));
    await until(() => replica.doc.loro.getText("t").toString() === "honest");
    expect(replica.doc.loro.getText("t").toString()).toBe("honest");
    expect(errors).toEqual([]);
    await relay.close();
  });

  it("rejects an entry whose hash does not match its content", async () => {
    const env = await remoteEnv(1, "tampered");
    const original = await remoteEnv(1, "original");
    const { replica, relay, errors, until } = await run(relayScript((_, __, reply) =>
      reply(T.Sync, { doc: "d", head_pos: 1, entries: [{ pos: 1, hash: chainHash(GENESIS, original), env }], done: true })));
    await until(() => errors.length > 0);
    expect((errors[0] as RelayError).kind).toBe("chain");
    expect(replica.doc.loro.getText("t").toString()).toBe(""); // nothing applied
    await relay.close();
  });

  it("rejects a gap in positions", async () => {
    const env = await remoteEnv(1, "skipped");
    const { errors, relay, until } = await run(relayScript((_, __, reply) =>
      reply(T.Sync, { doc: "d", head_pos: 2, entries: [{ pos: 2, hash: chainHash(GENESIS, env), env }], done: true })));
    await until(() => errors.length > 0);
    expect((errors[0] as RelayError).kind).toBe("chain");
    await relay.close();
  });

  it("rejects an ACK whose hash does not chain onto the sent envelope", async () => {
    const { errors, relay, replica, until } = await run(
      relayScript(
        (_, __, reply) => reply(T.Sync, { doc: "d", head_pos: 0, entries: [], done: true }),
        (_, body, reply) => {
          const env = decode<Envelope>(body.env as Uint8Array);
          reply(T.Ack, { doc: "d", seq: env.seq, pos: 1, hash: new Uint8Array(32).fill(1) });
        },
      ),
      (r) => {
        r.doc.loro.getText("t").insert(0, "mine");
        r.commit();
      },
    );
    await until(() => errors.length > 0);
    expect((errors[0] as RelayError).kind).toBe("chain");
    expect((await replica.pending()).length).toBe(1); // not dropped from the outbox
    await relay.close();
  });
});

describe("client verifies authors and encryption", () => {
  const expectHalt = async (kind: string, ...envs: Uint8Array[]) => {
    const { replica, relay, errors, until } = await run(serves(...envs));
    await until(() => errors.length > 0);
    expect((errors[0] as RelayError).kind).toBe(kind);
    await relay.close();
    return replica;
  };

  it("rejects an entry whose author signature does not verify", async () => {
    // A relay (or anyone) changing a signed field, then re-chaining the log so the hashes match.
    const replica = await expectHalt("signature", await remoteEnv(1, "x", { alter: (e) => void (e.vv = new Uint8Array([9])) }));
    expect(replica.doc.loro.getText("t").toString()).toBe("");
  });

  it("rejects an entry encrypted under a key that is not the document's", async () => {
    await expectHalt("crypto", await remoteEnv(1, "x", { ring: Keyring.create("d") }));
  });

  it("stops with kind 'key' for an epoch it does not have yet, keeping earlier progress", async () => {
    const newer = new Keyring("d", ring.entries(), ring.current);
    newer.rotate();
    const first = await remoteEnv(1, "old ");
    const firstHash = chainHash(GENESIS, first);
    const replica = await expectHalt("key", first, await remoteEnv(2, "new", { ring: newer, prev: [1, firstHash] }));
    expect(replica.doc.loro.getText("t").toString()).toBe("old ");
    expect((await replica.getCursor())?.pos).toBe(1); // resumes after entry 1 once the key arrives
  });

  it("detects a forked log: an author's view (prev_pos, prev_hash) that differs from this device's history", async () => {
    // The author wrote on top of an entry 1 the relay showed only to them.
    const e1 = await remoteEnv(1, "a");
    await expectHalt("fork", e1, await remoteEnv(2, "x", { prev: [1, new Uint8Array(32).fill(3)] }));
    await expectHalt("fork", await remoteEnv(1, "x", { prev: [0, new Uint8Array(32).fill(3)] })); // fake genesis
    // A signed envelope without a usable prev_pos (e.g. written before v0.4) stops cleanly, not in storage.
    await expectHalt("fork", await remoteEnv(1, "x", { prev: [-1 as number, GENESIS] }));
  });

  it("accepts prev_hash pointing at any earlier entry", async () => {
    const e1 = await remoteEnv(1, "a");
    const h1 = chainHash(GENESIS, e1);
    const e2 = await remoteEnv(2, "b", { prev: [1, h1] });
    const e3 = await remoteEnv(3, "c", { prev: [1, h1] }); // author lagged one entry behind: fine
    const { replica, relay, errors, until } = await run(serves(e1, e2, e3));
    await until(() => replica.doc.loro.getText("t").toString().length === 3);
    expect(errors).toEqual([]);
    await relay.close();
  });
});

describe("client checks compaction snapshots (spec §11, threat model T10)", () => {
  /** A snapshot of `text` signed by the remote member, replacing entries 1..upto. */
  async function snapshotOf(text: string, upto: number, alter?: (b: Uint8Array) => void) {
    const { key, pub } = await remote;
    const d = new CrdtDoc();
    d.loro.getText("t").insert(0, text);
    d.commit();
    const snap = await sealSnapshot(ring, key, {
      device: pub, upto, hash: new Uint8Array(32).fill(5), root: d.version(), data: d.loro.export({ mode: "snapshot" }),
    });
    alter?.(snap);
    return snap;
  }
  const servesSnapshot = (snap: Uint8Array, upto: number) => relayScript((_, __, reply) =>
    reply(T.Sync, { doc: "d", head_pos: upto, entries: [], done: true, snap }));

  it("a new device starts from a valid snapshot", async () => {
    const snap = await snapshotOf("from snapshot", 4);
    const { replica, relay, errors, until } = await run(servesSnapshot(snap, 4));
    await until(() => replica.doc.loro.getText("t").toString() === "from snapshot");
    expect(errors).toEqual([]);
    expect((await replica.getCursor())?.pos).toBe(4);
    await relay.close();
  });

  it("rejects a snapshot with a forged signature", async () => {
    const snap = await snapshotOf("x", 4, (b) => void (b[b.length - 1] ^= 1));
    const { relay, errors, until } = await run(servesSnapshot(snap, 4));
    await until(() => errors.length > 0);
    expect((errors[0] as RelayError).kind).toBe("signature");
    await relay.close();
  });

  it("rejects a snapshot that drops edits this device already saw in the log", async () => {
    const snap = await snapshotOf("rewritten history", 4); // does not contain "seen"
    const { replica, relay, errors, until } = await run(servesSnapshot(snap, 4), async (r) => {
      const d = new CrdtDoc();
      d.loro.getText("t").insert(0, "seen");
      d.commit();
      await r.applyRemote(d.exportSince()); // as if from log entry 1
      await r.setCursor({ pos: 1, hash: new Uint8Array(32).fill(1) });
    });
    await until(() => errors.length > 0);
    expect((errors[0] as RelayError).kind).toBe("snapshot");
    expect(replica.doc.loro.getText("t").toString()).toBe("seen"); // untouched
    await relay.close();
  });
});

