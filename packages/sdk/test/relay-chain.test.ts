// A lying relay: the client must refuse tampered or gapped history (spec §5, §6.1, threat model T2/T3).
import { afterEach, describe, expect, it, vi } from "vitest";
import { Replica } from "../src/replica.js";
import { MemoryStorage } from "../src/storage/memory.js";
import { CrdtDoc } from "../src/doc.js";
import { RelayConnection, RelayError } from "../src/relay.js";
import { generateDeviceKey, publicKeyBytes } from "../src/auth.js";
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

const remoteEnv = (seq: number, text: string) => {
  const d = new CrdtDoc();
  d.loro.getText("t").insert(0, text);
  d.commit();
  return encode({ doc: "d", device: new Uint8Array(32).fill(7), seq, vv: d.version(), prev_hash: GENESIS, nonce: new Uint8Array(), ct: d.exportSince(), sig: new Uint8Array() } satisfies Envelope);
};

// Handshake, then hand SUBSCRIBE / UPDATE to the test.
const relayScript = (onSubscribe: Script, onUpdate?: Script): Script => (type, body, reply) => {
  if (type === T.Hello) reply(T.Challenge, { nonce: new Uint8Array(32) });
  else if (type === T.HelloAck) reply(T.Welcome, { device: new Uint8Array(32) });
  else if (type === T.Subscribe) onSubscribe(type, body, reply);
  else if (type === T.Update) onUpdate?.(type, body, reply);
};

async function run(script: Script, before?: (r: Replica) => void) {
  vi.stubGlobal("WebSocket", fakeWebSocket(script));
  const key = await generateDeviceKey();
  const replica = await Replica.open({ docId: "d", storage: new MemoryStorage(), channel: false });
  before?.(replica);
  const errors: unknown[] = [];
  const relay = new RelayConnection({
    url: "ws://fake", token: new Uint8Array([1]), deviceKey: key.privateKey,
    devicePublicKey: await publicKeyBytes(key.publicKey), lock: false, onError: (e) => errors.push(e),
  });
  await relay.attach(replica);
  relay.start();
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 10));
  };
  return { replica, relay, errors, until };
}

afterEach(() => vi.unstubAllGlobals());

describe("client verifies the relay's hash chain", () => {
  it("accepts an honest chain", async () => {
    const env = remoteEnv(1, "honest");
    const { replica, relay, errors, until } = await run(relayScript((_, __, reply) =>
      reply(T.Sync, { doc: "d", head_pos: 1, entries: [{ pos: 1, hash: chainHash(GENESIS, env), env }], done: true })));
    await until(() => replica.doc.loro.getText("t").toString() === "honest");
    expect(replica.doc.loro.getText("t").toString()).toBe("honest");
    expect(errors).toEqual([]);
    await relay.close();
  });

  it("rejects an entry whose hash does not match its content", async () => {
    const env = remoteEnv(1, "tampered");
    const { replica, relay, errors, until } = await run(relayScript((_, __, reply) =>
      reply(T.Sync, { doc: "d", head_pos: 1, entries: [{ pos: 1, hash: chainHash(GENESIS, remoteEnv(1, "original")), env }], done: true })));
    await until(() => errors.length > 0);
    expect((errors[0] as RelayError).kind).toBe("chain");
    expect(replica.doc.loro.getText("t").toString()).toBe(""); // nothing applied
    await relay.close();
  });

  it("rejects a gap in positions", async () => {
    const env = remoteEnv(1, "skipped");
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
