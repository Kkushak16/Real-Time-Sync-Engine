import { describe, expect, it } from "vitest";
import {
  boxKeyFromSeed, decryptUpdate, encryptUpdate, generateBoxKey, Keyring, MissingKeyError, openKeyring, openPresence,
  sealEnvelope, sealKeyring, sealPresence, verifyEnvelope, docTag } from "../src/crypto.js";
import { generateDeviceKey, publicKeyBytes } from "../src/auth.js";
import { decode, GENESIS, type Envelope } from "../src/protocol.js";

const te = new TextEncoder();
const dev = new Uint8Array(32).fill(7);
const envOf = (ring: Keyring, seq: number, data: Uint8Array): Envelope =>
  ({ doc: ring.doc, device: dev, seq, ...encryptUpdate(ring, dev, seq, data), vv: new Uint8Array(), prev_pos: 0, prev_hash: GENESIS, sig: new Uint8Array() });

describe("update encryption", () => {
  it("round-trips, and the ciphertext hides the plaintext", () => {
    const ring = Keyring.create("d");
    const env = envOf(ring, 1, te.encode("secret text"));
    expect(Buffer.from(env.ct).includes("secret")).toBe(false);
    expect(new TextDecoder().decode(decryptUpdate(ring, env))).toBe("secret text");
  });

  it("is deterministic for a retransmit, but never reuses a nonce for different input", () => {
    const ring = Keyring.create("d");
    const a = encryptUpdate(ring, dev, 1, te.encode("x"));
    expect(encryptUpdate(ring, dev, 1, te.encode("x"))).toEqual(a); // same seq + content: same bytes
    expect(encryptUpdate(ring, dev, 2, te.encode("x")).nonce).not.toEqual(a.nonce);
    expect(encryptUpdate(ring, dev, 1, te.encode("y")).nonce).not.toEqual(a.nonce); // seq reused by mistake
  });

  it("rejects altered ciphertext and relabeled routing fields", () => {
    const ring = Keyring.create("d");
    const env = envOf(ring, 1, te.encode("x"));
    const flipped = { ...env, ct: env.ct.map((b, i) => (i === 0 ? b ^ 1 : b)) };
    expect(() => decryptUpdate(ring, flipped)).toThrow();
    expect(() => decryptUpdate(ring, { ...env, seq: 2 })).toThrow();
    expect(() => decryptUpdate(ring, { ...env, device: new Uint8Array(32).fill(8) })).toThrow();
    expect(() => decryptUpdate(new Keyring("d", ring.entries(), 1), { ...env, doc: "other" })).toThrow();
    expect(() => decryptUpdate(Keyring.create("d"), env)).toThrow(); // someone else's key
  });

  it("keeps old epochs readable after rotation and reports missing epochs", () => {
    const ring = Keyring.create("d");
    const old = envOf(ring, 1, te.encode("before"));
    const stale = new Keyring("d", ring.entries(), 1); // a member who missed the rotation
    expect(ring.rotate()).toBe(2);
    const next = envOf(ring, 2, te.encode("after"));
    expect(next.key).toBe(2);
    expect(new TextDecoder().decode(decryptUpdate(ring, old))).toBe("before");
    expect(() => decryptUpdate(stale, next)).toThrow(MissingKeyError);
  });

  it("validates keyrings", () => {
    expect(() => new Keyring("d", [[1, new Uint8Array(32)]], 2)).toThrow();
    expect(() => new Keyring("d", [[0, new Uint8Array(32)]], 0)).toThrow();
    expect(() => new Keyring("d", [[1, new Uint8Array(16)]], 1)).toThrow();
  });
});

describe("envelope signatures", () => {
  it("verify, and fail for any change", async () => {
    const key = await generateDeviceKey();
    const device = await publicKeyBytes(key.publicKey);
    const ring = Keyring.create("d");
    const body = { doc: "d", device, seq: 1, ...encryptUpdate(ring, device, 1, te.encode("x")), vv: new Uint8Array([1]), prev_pos: 0, prev_hash: GENESIS };
    const env = decode<Envelope>(await sealEnvelope(key.privateKey, body));
    expect(await verifyEnvelope(env)).toBe(true);
    expect(await verifyEnvelope({ ...env, seq: 2 })).toBe(false);
    expect(await verifyEnvelope({ ...env, prev_hash: new Uint8Array(32).fill(1) })).toBe(false);
    expect(await verifyEnvelope({ ...env, prev_pos: 1 })).toBe(false);
    expect(await verifyEnvelope({ ...env, vv: new Uint8Array([2]) })).toBe(false);
    expect(await verifyEnvelope({ ...env, sig: new Uint8Array(3) })).toBe(false);
  });
});

describe("presence encryption", () => {
  it("round-trips and binds the sender", () => {
    const ring = Keyring.create("d");
    const sealed = sealPresence(ring, dev, te.encode("cursor@3"));
    expect(new TextDecoder().decode(openPresence(ring, dev, sealed))).toBe("cursor@3");
    expect(() => openPresence(ring, new Uint8Array(32).fill(9), sealed)).toThrow(); // relay swapped `from`
    expect(() => openPresence(Keyring.create("d"), dev, sealed)).toThrow();
  });
});

describe("sharing keyrings", () => {
  it("seals to one recipient only", async () => {
    const ring = Keyring.create("doc-1");
    ring.rotate();
    const bob = await generateBoxKey();
    const sealed = await sealKeyring(ring, bob.publicKey);
    const opened = await openKeyring(sealed, bob);
    expect(opened.doc).toBe("doc-1");
    expect(opened.current).toBe(2);
    expect(opened.entries()).toEqual(ring.entries());

    const eve = await generateBoxKey();
    await expect(openKeyring(sealed, eve)).rejects.toThrow();
    const altered = sealed.slice();
    altered[40] ^= 1;
    await expect(openKeyring(altered, bob)).rejects.toThrow();
  });

  it("a recovery key re-derived from its written-down seed opens the backup", async () => {
    const seed = crypto.getRandomValues(new Uint8Array(32));
    const ring = Keyring.create("d");
    const backup = await sealKeyring(ring, (await boxKeyFromSeed(seed)).publicKey);
    const later = await boxKeyFromSeed(seed); // e.g. on a new device
    expect((await openKeyring(backup, later)).entries()).toEqual(ring.entries());
  });

  it("sealed blobs reveal nothing about the keys", async () => {
    const ring = Keyring.create("d");
    const sealed = await sealKeyring(ring, (await generateBoxKey()).publicKey);
    expect(Buffer.from(sealed).includes(Buffer.from(ring.key(1)))).toBe(false);
  });
});

describe("docTag (spec §13)", () => {
  it("is stable per workspace and name, survives rotation, and hides the name", () => {
    const ring = Keyring.create("ws");
    const id = docTag(ring, "team", "Q3 plan");
    expect(id).toMatch(/^team\/[0-9a-f]{32}$/);
    expect(docTag(new Keyring("other", ring.entries(), ring.current), "team", "Q3 plan")).toBe(id);
    expect(docTag(ring, "team", "Q3 plan.")).not.toBe(id);
    expect(docTag(ring, "team2", "Q3 plan").slice(6)).not.toBe(id.slice(5));
    expect(docTag(Keyring.create("ws"), "team", "Q3 plan")).not.toBe(id); // another key ring
    ring.rotate();
    expect(docTag(ring, "team", "Q3 plan")).toBe(id);
  });
});
