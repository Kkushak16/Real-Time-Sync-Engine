import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { chainHash, decode, decodeFrame, encodeFrame, fromHex, toHex } from "../src/protocol.js";
import { keyFromSeed, mintToken, sign } from "../src/auth.js";
import { signingBytes, snapshotSigningBytes, verifyEnvelope, type SnapshotRecord } from "../src/crypto.js";
import type { Envelope } from "../src/protocol.js";

// Shared with the Go relay (relay/internal/protocol/protocol_test.go), which generates it.
const vectors = JSON.parse(readFileSync(fileURLToPath(new URL("../../../docs/spec/vectors.json", import.meta.url)), "utf8"));
const BYTE_FIELDS = new Set(["nonce", "device", "hash", "env", "from", "data", "token", "sig", "vv"]);

// Turn the vector's JSON body (bytes as hex) into the in-memory message.
function fromJson(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(fromJson);
  if (v && typeof v === "object")
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, BYTE_FIELDS.has(k) && typeof x === "string" ? fromHex(x) : fromJson(x)]));
  return v;
}
const norm = (v: unknown) => JSON.parse(JSON.stringify(v, (_, x) => (x instanceof Uint8Array ? toHex(x) : x)));

describe("shared vectors with the Go relay", () => {
  for (const f of vectors.frames as { name: string; type: number; frame: string; body: unknown }[]) {
    it(`${f.name}: TS decodes Go's frame and re-encodes it byte for byte`, () => {
      const { type, body } = decodeFrame(fromHex(f.frame));
      expect(type).toBe(f.type);
      expect(norm(decode(body))).toEqual(f.body);
      expect(toHex(encodeFrame(f.type, fromJson(f.body)))).toBe(f.frame);
    });
  }

  it("chain hash matches", () => {
    expect(toHex(chainHash(fromHex(vectors.chain.Prev), fromHex(vectors.chain.Env)))).toBe(vectors.chain.Hash);
  });

  it("a token minted in TS is byte-identical to Go's", async () => {
    const root = await keyFromSeed(fromHex(vectors.token.RootSeed));
    const dev = await keyFromSeed(fromHex(vectors.token.DeviceSeed));
    const tok = await mintToken(root, { sub: dev.publicKey, kind: "human", docs: ["*"], can: ["read", "write:main"], exp: vectors.token.Exp });
    expect(toHex(tok)).toBe(vectors.token.Token);
  });

  it("an envelope signed by Go: same signing bytes and signature in TS, and it verifies", async () => {
    const v = vectors.envelope;
    const env = decode<Envelope>(fromHex(v.Env));
    expect(toHex(signingBytes(env))).toBe(v.Signing);
    const dev = await keyFromSeed(fromHex(v.DeviceSeed));
    expect(toHex(await sign(dev.privateKey, signingBytes(env)))).toBe(v.Sig); // Ed25519 is deterministic
    expect(await verifyEnvelope(env)).toBe(true);
  });

  it("a snapshot record signed by Go: same signing bytes and signature in TS", async () => {
    const v = vectors.snapshot;
    const rec = decode<SnapshotRecord>(fromHex(v.Rec));
    expect(toHex(snapshotSigningBytes(rec))).toBe(v.Signing);
    const dev = await keyFromSeed(fromHex(vectors.envelope.DeviceSeed));
    expect(toHex(await sign(dev.privateKey, snapshotSigningBytes(rec)))).toBe(v.Sig);
  });

  it("rejects frames with a wrong length field", () => {
    expect(() => decodeFrame(new Uint8Array([0x10, 0, 0, 0, 9, 0xa0]))).toThrow();
    expect(() => decodeFrame(new Uint8Array([0x10]))).toThrow();
  });
});
