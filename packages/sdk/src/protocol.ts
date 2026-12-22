// Wire format of docs/spec/protocol.md (v0.4): frames, message bodies, envelopes, hash chain.
import { Encoder } from "cbor-x";
import { blake2b } from "@noble/hashes/blake2.js";

export const T = {
  Hello: 0x01, Challenge: 0x02, HelloAck: 0x03, Welcome: 0x04,
  Subscribe: 0x10, Sync: 0x11, Update: 0x12, Broadcast: 0x13, Ack: 0x14, Unsubscribe: 0x15, Report: 0x16,
  Presence: 0x20, CompactReq: 0x30, CompactPut: 0x31, Propose: 0x40, Proposal: 0x41, Resolve: 0x42, Error: 0x7f,
} as const;

export const Code = {
  BadToken: 4401, Forbidden: 4403, Seq: 4409, TooLarge: 4413, Malformed: 4422, RateLimited: 4429,
} as const;

export interface Entry { pos: number; hash: Uint8Array; env: Uint8Array }
/** `snap` (a snapshot record replacing entries up to its upto) and `root` come in the first frame only. */
export interface SyncMsg { doc: string; head_pos: number; entries: Entry[] | null; done: boolean; snap?: Uint8Array; root?: Uint8Array }
export interface CompactReqMsg { doc: string; id: Uint8Array; reports: { device: Uint8Array; vv: Uint8Array }[] | null }
export interface AckMsg { doc: string; seq: number; pos: number; hash: Uint8Array }
export interface BroadcastMsg { doc: string; pos: number; hash: Uint8Array; env: Uint8Array }
export interface PresenceMsg { doc: string; from?: Uint8Array; kind?: string; data: Uint8Array }
export type ProposalState = "open" | "accepted" | "rejected";
export interface ProposalMsg {
  doc: string; fork: string; from: Uint8Array; kind: string; data: Uint8Array; state: ProposalState; by?: Uint8Array;
}
export interface ErrorMsg { code: number; msg: string; doc?: string; seq?: number }

/** Signed and chained unit (spec §5). `ct` is the encrypted Loro update. */
export interface Envelope {
  doc: string;
  device: Uint8Array;
  seq: number;
  /** Document key epoch that encrypted ct. */
  key: number;
  vv: Uint8Array;
  /** Position and hash of the last log entry the author had seen (0 and genesis if none). */
  prev_pos: number;
  prev_hash: Uint8Array;
  nonce: Uint8Array;
  ct: Uint8Array;
  sig: Uint8Array;
}

const cbor = new Encoder({ useRecords: false, mapsAsObjects: true, tagUint8Array: false, variableMapSize: true });

// Canonical CBOR key order (RFC 7049 §3.9, same as the Go relay): shorter keys first, then bytewise.
function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === "object" && !(v instanceof Uint8Array)) {
    const keys = Object.keys(v).filter((k) => (v as Record<string, unknown>)[k] !== undefined);
    keys.sort((a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0));
    return Object.fromEntries(keys.map((k) => [k, canonical((v as Record<string, unknown>)[k])]));
  }
  return v;
}

export const encode = (v: unknown): Uint8Array => cbor.encode(canonical(v));
export const decode = <X>(b: Uint8Array): X => cbor.decode(b) as X;

export function encodeFrame(type: number, body: unknown): Uint8Array {
  const b = encode(body);
  const out = new Uint8Array(5 + b.length);
  out[0] = type;
  new DataView(out.buffer).setUint32(1, b.length);
  out.set(b, 5);
  return out;
}

export function decodeFrame(frame: Uint8Array): { type: number; body: Uint8Array } {
  if (frame.length < 5) throw new Error("frame shorter than header");
  const n = new DataView(frame.buffer, frame.byteOffset, frame.byteLength).getUint32(1);
  if (n !== frame.length - 5) throw new Error("frame length field does not match body");
  return { type: frame[0], body: frame.subarray(5) };
}

export const GENESIS = new Uint8Array(32);

/** hash_n = BLAKE2b-256(hash_{n-1} || env_n), over the envelope bytes as sent. */
export function chainHash(prev: Uint8Array, env: Uint8Array): Uint8Array {
  const buf = new Uint8Array(prev.length + env.length);
  buf.set(prev);
  buf.set(env, prev.length);
  return blake2b(buf, { dkLen: 32 });
}

export const equalBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);
export const toHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
export const fromHex = (h: string) => new Uint8Array(h.match(/../g)?.map((x) => parseInt(x, 16)) ?? []);
