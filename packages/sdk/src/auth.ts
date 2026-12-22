// Device keys and capability tokens (spec §3), on WebCrypto Ed25519: no crypto dependency.
import { encode } from "./protocol.js";

export const AUTH_DOMAIN = new TextEncoder().encode("rtse/auth/v1");

export interface Claims {
  sub: Uint8Array;
  kind: "human" | "agent";
  docs: string[];
  can: string[];
  exp: number;
}

/** New device key. The private half is not extractable: it can sign but never leave WebCrypto. */
export function generateDeviceKey(): Promise<CryptoKeyPair> {
  return crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"]) as Promise<CryptoKeyPair>;
}

export async function publicKeyBytes(key: CryptoKey): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.exportKey("raw", key));
}

export async function sign(key: CryptoKey, data: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.sign("Ed25519", key, data as BufferSource));
}

/** Signature for the relay's CHALLENGE: domain-separated so it cannot be reused for anything else. */
export function signChallenge(key: CryptoKey, nonce: Uint8Array): Promise<Uint8Array> {
  const msg = new Uint8Array(AUTH_DOMAIN.length + nonce.length);
  msg.set(AUTH_DOMAIN);
  msg.set(nonce, AUTH_DOMAIN.length);
  return sign(key, msg);
}

// PKCS#8 wrapper for a raw 32-byte Ed25519 seed (RFC 8410).
const PKCS8_PREFIX = new Uint8Array([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20]);

/** Import a key pair from a 32-byte seed (admin tooling, tests, keys kept outside the browser). */
export async function keyFromSeed(seed: Uint8Array): Promise<{ privateKey: CryptoKey; publicKey: Uint8Array }> {
  if (seed.length !== 32) throw new Error("seed must be 32 bytes");
  const pkcs8 = new Uint8Array(PKCS8_PREFIX.length + 32);
  pkcs8.set(PKCS8_PREFIX);
  pkcs8.set(seed, PKCS8_PREFIX.length);
  const privateKey = await crypto.subtle.importKey("pkcs8", pkcs8, { name: "Ed25519" }, true, ["sign"]);
  const jwk = await crypto.subtle.exportKey("jwk", privateKey);
  const publicKey = Uint8Array.from(atob(jwk.x!.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
  return { privateKey, publicKey };
}

/** Sign a capability token with the workspace root key (admins and tests; the relay verifies it). */
export async function mintToken(root: { privateKey: CryptoKey; publicKey: Uint8Array }, claims: Claims): Promise<Uint8Array> {
  const p = encode({ iss: root.publicKey, ...claims });
  return encode({ p, s: await sign(root.privateKey, p) });
}
