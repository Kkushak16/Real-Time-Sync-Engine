// End-to-end encryption and envelope signatures (spec §5, §7, §10). The relay sees only ciphertext.
//
// Primitives: XChaCha20-Poly1305 (@noble/ciphers), BLAKE2b (@noble/hashes), and WebCrypto for
// Ed25519 signatures and X25519 key agreement, so device private keys stay non-extractable.
import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { blake2b } from "@noble/hashes/blake2.js";
import { sign } from "./auth.js";
import { decode, encode, toHex, type Envelope } from "./protocol.js";

const te = new TextEncoder();
export const ENV_DOMAIN = te.encode("rtse/env/v1");
const NONCE_DOMAIN = te.encode("rtse/nonce/v1");
const SEAL_DOMAIN = te.encode("rtse/seal/v1");
const NONCE = 24;

const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let i = 0;
  for (const p of parts) out.set(p, (i += p.length) - p.length);
  return out;
};
const random = (n: number) => crypto.getRandomValues(new Uint8Array(n));

/** Thrown when an entry uses a key epoch this device doesn't have yet. */
export class MissingKeyError extends Error {
  constructor(readonly epoch: number) {
    super(`no document key for epoch ${epoch}`);
  }
}

/**
 * The symmetric keys of one document, by epoch. New updates use `current`; old updates stay
 * readable with older epochs. Rotate when a member leaves, then share the new ring (sealKeyring)
 * with the members who remain.
 */
export class Keyring {
  private keys = new Map<number, Uint8Array>();
  private nonceKeys = new Map<number, Uint8Array>();

  constructor(readonly doc: string, keys: Iterable<[number, Uint8Array]>, public current: number) {
    for (const [e, k] of keys) this.add(e, k);
    if (!this.keys.has(current)) throw new Error(`keyring has no key for its current epoch ${current}`);
  }

  /** A new document: one random 256-bit key, epoch 1. */
  static create(doc: string): Keyring {
    return new Keyring(doc, [[1, random(32)]], 1);
  }

  add(epoch: number, key: Uint8Array): void {
    if (!Number.isInteger(epoch) || epoch < 1 || epoch > 0xffffffff) throw new Error("epoch must be a u32 >= 1");
    if (key.length !== 32) throw new Error("document keys are 32 bytes");
    this.keys.set(epoch, key);
    // A separate key for nonce derivation: never use one key for two primitives.
    this.nonceKeys.set(epoch, blake2b(NONCE_DOMAIN, { key, dkLen: 32 }));
  }

  /** Start a new epoch with a fresh key and make it current. Returns the epoch. */
  rotate(): number {
    const epoch = Math.max(...this.keys.keys()) + 1;
    this.add(epoch, random(32));
    this.current = epoch;
    return epoch;
  }

  has(epoch: number): boolean {
    return this.keys.has(epoch);
  }

  key(epoch: number): Uint8Array {
    const k = this.keys.get(epoch);
    if (!k) throw new MissingKeyError(epoch);
    return k;
  }

  nonceKey(epoch: number): Uint8Array {
    this.key(epoch);
    return this.nonceKeys.get(epoch)!;
  }

  entries(): [number, Uint8Array][] {
    return [...this.keys.entries()];
  }
}

// ---- Updates ---------------------------------------------------------------------------

/** Associated data: binds a ciphertext to its doc, author, seq and epoch, so the relay can't relabel it. */
const updateAD = (doc: string, device: Uint8Array, seq: number, key: number) => encode({ doc, device, seq, key });

/**
 * Encrypt one CRDT update. The nonce is derived from the key, the associated data and the
 * plaintext (synthetic IV): a retransmit produces the same ciphertext, so the relay's dedup on
 * (seq, ct) keeps working, and two different plaintexts never share a nonce, even if a seq is
 * ever reused by mistake.
 */
export function encryptUpdate(ring: Keyring, device: Uint8Array, seq: number, update: Uint8Array) {
  const key = ring.current;
  const ad = updateAD(ring.doc, device, seq, key);
  const nonce = blake2b(concat(ad, update), { key: ring.nonceKey(key), dkLen: NONCE });
  const ct = xchacha20poly1305(ring.key(key), nonce, ad).encrypt(update);
  return { key, nonce, ct };
}

/** Decrypt an envelope's ct. Throws MissingKeyError, or an Error if it was tampered with. */
export function decryptUpdate(ring: Keyring, env: Envelope): Uint8Array {
  const ad = updateAD(env.doc, env.device, env.seq, env.key);
  return xchacha20poly1305(ring.key(env.key), env.nonce, ad).decrypt(env.ct);
}

// ---- Signatures ------------------------------------------------------------------------

export type EnvelopeBody = Omit<Envelope, "sig">;

/** ENV_DOMAIN ‖ canonical CBOR of every field except sig. Same bytes as the Go relay's SigningBytes. */
export function signingBytes(body: EnvelopeBody): Uint8Array {
  const { doc, device, seq, key, vv, prev_pos, prev_hash, nonce, ct } = body;
  return concat(ENV_DOMAIN, encode({ doc, device, seq, key, vv, prev_pos, prev_hash, nonce, ct }));
}

export async function sealEnvelope(deviceKey: CryptoKey, body: EnvelopeBody): Promise<Uint8Array> {
  return encode({ ...body, sig: await sign(deviceKey, signingBytes(body)) } satisfies Envelope);
}

const verifyKeys = new Map<string, Promise<CryptoKey>>();

/** Check the author's Ed25519 signature. Needs no document key. */
export async function verifyEnvelope(env: Envelope): Promise<boolean> {
  if (env.device?.length !== 32 || env.sig?.length !== 64 || env.nonce?.length !== NONCE) return false;
  const id = toHex(env.device);
  let k = verifyKeys.get(id);
  if (!k) verifyKeys.set(id, (k = crypto.subtle.importKey("raw", env.device as BufferSource, { name: "Ed25519" }, false, ["verify"])));
  return crypto.subtle.verify("Ed25519", await k, env.sig as BufferSource, signingBytes(env) as BufferSource);
}

// ---- Snapshots (compaction, spec §11) ---------------------------------------------------

export const SNAP_DOMAIN = te.encode("rtse/snap/v1");

/** A signed, encrypted snapshot that replaces log entries 1..upto. `hash` is the chain hash at upto. */
export interface SnapshotRecord {
  doc: string;
  device: Uint8Array;
  upto: number;
  hash: Uint8Array;
  root: Uint8Array; // the version history was cut at (plaintext: the relay hands it to clients as a hint)
  key: number;
  nonce: Uint8Array;
  ct: Uint8Array;
  sig: Uint8Array;
}

const snapAD = (r: { doc: string; device: Uint8Array; upto: number; key: number }) =>
  encode({ doc: r.doc, device: r.device, upto: r.upto, key: r.key, t: "snapshot" });

export function snapshotSigningBytes(r: Omit<SnapshotRecord, "sig">): Uint8Array {
  const { doc, device, upto, hash, root, key, nonce, ct } = r;
  return concat(SNAP_DOMAIN, encode({ doc, device, upto, hash, root, key, nonce, ct }));
}

export async function sealSnapshot(
  ring: Keyring, deviceKey: CryptoKey,
  s: { device: Uint8Array; upto: number; hash: Uint8Array; root: Uint8Array; data: Uint8Array },
): Promise<Uint8Array> {
  const key = ring.current;
  const nonce = random(NONCE); // a snapshot is uploaded once per request: a random nonce is fine
  const base = { doc: ring.doc, device: s.device, upto: s.upto, key };
  const ct = xchacha20poly1305(ring.key(key), nonce, snapAD(base)).encrypt(s.data);
  const body = { ...base, hash: s.hash, root: s.root, nonce, ct };
  return encode({ ...body, sig: await sign(deviceKey, snapshotSigningBytes(body)) } satisfies SnapshotRecord);
}

/** Verify the author's signature, then decrypt. Throws "signature", MissingKeyError, or a decryption error. */
export async function openSnapshot(ring: Keyring, bytes: Uint8Array): Promise<SnapshotRecord & { data: Uint8Array }> {
  const r = decode<SnapshotRecord>(bytes);
  if (r.device?.length !== 32 || r.sig?.length !== 64 || r.nonce?.length !== NONCE || r.hash?.length !== 32) {
    throw new Error("signature");
  }
  const pub = await crypto.subtle.importKey("raw", r.device as BufferSource, { name: "Ed25519" }, false, ["verify"]);
  if (!(await crypto.subtle.verify("Ed25519", pub, r.sig as BufferSource, snapshotSigningBytes(r) as BufferSource))) {
    throw new Error("signature");
  }
  return { ...r, data: xchacha20poly1305(ring.key(r.key), r.nonce, snapAD(r)).decrypt(r.ct) };
}

// ---- Presence --------------------------------------------------------------------------

const presenceAD = (doc: string, from: Uint8Array, key: number) => encode({ doc, from, key, t: "presence" });

/** Encrypt presence data. `from` is in the associated data, so the relay can't change the sender. */
export function sealPresence(ring: Keyring, from: Uint8Array, data: Uint8Array): Uint8Array {
  const key = ring.current;
  const nonce = random(NONCE); // presence is never retransmitted, so a random nonce is fine
  const ct = xchacha20poly1305(ring.key(key), nonce, presenceAD(ring.doc, from, key)).encrypt(data);
  return encode({ key, nonce, ct });
}

export function openPresence(ring: Keyring, from: Uint8Array, sealed: Uint8Array): Uint8Array {
  const { key, nonce, ct } = decode<{ key: number; nonce: Uint8Array; ct: Uint8Array }>(sealed);
  return xchacha20poly1305(ring.key(key), nonce, presenceAD(ring.doc, from, key)).decrypt(ct);
}

// ---- Proposals (spec §12) -------------------------------------------------------------

/** What a proposal says, readable only by document members. `base` is the fork's base version. */
export interface ProposalInfo { title: string; summary: string; base: Uint8Array }

const proposalAD = (doc: string, fork: string, from: Uint8Array, key: number) => encode({ doc, fork, from, key, t: "proposal" });

/** Encrypt a proposal for `fork` of `ring.doc`. Sender and fork are bound in the associated data. */
export function sealProposal(ring: Keyring, from: Uint8Array, fork: string, info: ProposalInfo): Uint8Array {
  const key = ring.current;
  const nonce = random(NONCE);
  const ct = xchacha20poly1305(ring.key(key), nonce, proposalAD(ring.doc, fork, from, key)).encrypt(encode(info));
  return encode({ key, nonce, ct });
}

export function openProposal(ring: Keyring, from: Uint8Array, fork: string, sealed: Uint8Array): ProposalInfo {
  const { key, nonce, ct } = decode<{ key: number; nonce: Uint8Array; ct: Uint8Array }>(sealed);
  const info = decode<ProposalInfo>(xchacha20poly1305(ring.key(key), nonce, proposalAD(ring.doc, fork, from, key)).decrypt(ct));
  if (typeof info?.title !== "string" || typeof info.summary !== "string" || !(info.base instanceof Uint8Array)) {
    throw new Error("malformed proposal");
  }
  return info;
}

// ---- Document tags (spec §13) ---------------------------------------------------------

const TAG_DOMAIN = te.encode("rtse/doctag/v1");

/**
 * The relay-visible id of document `name` in a workspace: "<workspace>/<128-bit MAC of the name>",
 * so the relay never learns names, and every member derives the same id without a lookup. Keyed by the
 * workspace's oldest key epoch, so ids survive rotation (a removed member can still compute tags
 * of names it guesses, never content).
 */
export function docTag(ring: Keyring, workspace: string, name: string): string {
  const oldest = Math.min(...ring.entries().map(([e]) => e));
  const tagKey = blake2b(TAG_DOMAIN, { key: ring.key(oldest), dkLen: 32 });
  return `${workspace}/${toHex(blake2b(encode({ w: workspace, n: name }), { key: tagKey, dkLen: 16 }))}`;
}

/** The same keys for another document id (a fork is encrypted with its document's keys). */
export function keyringFor(ring: Keyring, doc: string): Keyring {
  return new Keyring(doc, ring.entries(), ring.current);
}

// ---- Sharing keyrings (invites, new devices, recovery) ---------------------------------

/**
 * An X25519 key pair for receiving keyrings. The private half is not extractable.
 * Separate from the Ed25519 signing key: WebCrypto can't convert a non-extractable key.
 */
export async function generateBoxKey(): Promise<{ privateKey: CryptoKey; publicKey: Uint8Array }> {
  const kp = (await crypto.subtle.generateKey({ name: "X25519" }, false, ["deriveBits"])) as CryptoKeyPair;
  return { privateKey: kp.privateKey, publicKey: new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey)) };
}

// PKCS#8 wrapper for a raw 32-byte X25519 private key (RFC 8410).
const X25519_PKCS8 = new Uint8Array([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x04, 0x22, 0x04, 0x20]);

/**
 * A recovery key from a 32-byte secret the user writes down. Seal the keyring to its public key
 * and store the sealed blob anywhere, even on the relay: without the secret it is useless.
 */
export async function boxKeyFromSeed(seed: Uint8Array): Promise<{ privateKey: CryptoKey; publicKey: Uint8Array }> {
  if (seed.length !== 32) throw new Error("seed must be 32 bytes");
  const privateKey = await crypto.subtle.importKey("pkcs8", concat(X25519_PKCS8, seed), { name: "X25519" }, true, ["deriveBits"]);
  const jwk = await crypto.subtle.exportKey("jwk", privateKey);
  const publicKey = Uint8Array.from(atob(jwk.x!.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
  return { privateKey, publicKey };
}

async function sealKey(shared: Uint8Array, ephPub: Uint8Array, recipient: Uint8Array) {
  if (shared.every((b) => b === 0)) throw new Error("invalid X25519 public key"); // low-order point
  const key = blake2b(concat(SEAL_DOMAIN, ephPub, recipient), { key: shared, dkLen: 32 });
  const nonce = blake2b(concat(ephPub, recipient), { dkLen: NONCE }); // fresh ephemeral key per seal
  return xchacha20poly1305(key, nonce, SEAL_DOMAIN);
}

const x25519 = (pub: Uint8Array) => crypto.subtle.importKey("raw", pub as BufferSource, { name: "X25519" }, false, []);

/** Encrypt a keyring to one recipient's X25519 public key (anonymous sealed box). */
export async function sealKeyring(ring: Keyring, recipient: Uint8Array): Promise<Uint8Array> {
  const eph = (await crypto.subtle.generateKey({ name: "X25519" }, false, ["deriveBits"])) as CryptoKeyPair;
  const ephPub = new Uint8Array(await crypto.subtle.exportKey("raw", eph.publicKey));
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "X25519", public: await x25519(recipient) }, eph.privateKey, 256));
  const payload = encode({ doc: ring.doc, current: ring.current, keys: ring.entries().map(([e, k]) => ({ e, k })) });
  return concat(ephPub, (await sealKey(shared, ephPub, recipient)).encrypt(payload));
}

/** Open a sealed keyring with this device's box key. Throws if it was not sealed to us or was altered. */
export async function openKeyring(sealed: Uint8Array, me: { privateKey: CryptoKey; publicKey: Uint8Array }): Promise<Keyring> {
  const ephPub = sealed.subarray(0, 32);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "X25519", public: await x25519(ephPub) }, me.privateKey, 256));
  const p = decode<{ doc: string; current: number; keys: { e: number; k: Uint8Array }[] }>(
    (await sealKey(shared, ephPub, me.publicKey)).decrypt(sealed.subarray(32)),
  );
  return new Keyring(p.doc, p.keys.map(({ e, k }) => [e, k]), p.current);
}
