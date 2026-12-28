/**
 * JS side of the rtse-crdt WASM module (crdt/ in the repo, ADR-0010): text, list and map
 * containers with a small, Loro-like API. Documents live in WASM memory as handles; a
 * FinalizationRegistry frees them when the JS object is collected.
 */

interface Exports {
  memory: WebAssembly.Memory;
  alloc(n: number): number;
  dealloc(p: number, n: number): void;
  ret_ptr(): number;
  doc_new(hi: number, lo: number): number;
  doc_free(h: number): void;
  doc_set_peer(h: number, hi: number, lo: number): void;
  doc_fork(h: number, hi: number, lo: number): number;
  seq_insert(h: number, k: number, np: number, nl: number, pos: number, dp: number, dl: number): void;
  seq_delete(h: number, k: number, np: number, nl: number, pos: number, len: number): void;
  seq_len(h: number, k: number, np: number, nl: number): number;
  seq_read(h: number, k: number, np: number, nl: number): number;
  map_set(h: number, np: number, nl: number, kp: number, kl: number, vp: number, vl: number, has: number): void;
  map_read(h: number, np: number, nl: number): number;
  containers(h: number): number;
  commit(h: number): number;
  import(h: number, p: number, n: number): number;
  export_since(h: number, p: number, n: number): number;
  snapshot(h: number): number;
  shallow_snapshot(h: number, p: number, n: number): number;
  version(h: number): number;
  shallow_root(h: number): number;
  update_start(h: number, p: number, n: number): number;
}

// Node (tests, MCP server) reads the file; browsers stream it. getBuiltinModule keeps bundlers from
// trying to pull node:fs into a browser build.
const url = new URL("./crdt.wasm", import.meta.url);
const nodeFs = (globalThis as { process?: { getBuiltinModule?: (m: string) => { readFileSync(u: URL): Uint8Array } } })
  .process?.getBuiltinModule?.("node:fs");
const { instance } = nodeFs
  ? await WebAssembly.instantiate(nodeFs.readFileSync(url) as BufferSource)
  : await WebAssembly.instantiateStreaming(fetch(url));
const w = instance.exports as unknown as Exports;

const utf8 = new TextEncoder();
const fromUtf8 = new TextDecoder();
const fromUtf16 = new TextDecoder("utf-16le");

/** Run `f` with `bytes` copied into WASM memory. */
function withBytes<T>(bytes: Uint8Array, f: (p: number, n: number) => T): T {
  const p = w.alloc(bytes.length);
  new Uint8Array(w.memory.buffer, p, bytes.length).set(bytes);
  try {
    return f(p, bytes.length);
  } finally {
    w.dealloc(p, bytes.length);
  }
}
const withStr = <T>(s: string, f: (p: number, n: number) => T) => withBytes(utf8.encode(s), f);

/** The bytes a call left in the return buffer (copied out: the next call reuses it). */
function out(n: number): Uint8Array {
  return n <= 0 ? new Uint8Array() : new Uint8Array(w.memory.buffer, w.ret_ptr(), n).slice();
}

function randomPeer(): [number, number] {
  const r = crypto.getRandomValues(new Uint32Array(2));
  return [r[0], r[1]];
}
const split = (peer: bigint): [number, number] => [Number((peer >> 32n) & 0xffffffffn), Number(peer & 0xffffffffn)];

const freed = new FinalizationRegistry<number>((h) => w.doc_free(h));

export type DocEvent = { by: "local" | "import" };

const TEXT = 0;
const LIST = 1;

export class Doc {
  /** @internal */ readonly h: number;
  private listeners = new Set<(e: DocEvent) => void>();
  private localListeners = new Set<(update: Uint8Array) => void>();

  constructor(handle?: number) {
    this.h = handle ?? w.doc_new(...randomPeer());
    freed.register(this, this.h);
  }

  /** Fixed peer id (tests replay deterministic traces). */
  setPeerId(peer: bigint): void {
    w.doc_set_peer(this.h, ...split(peer));
  }

  getText(name: string): Text {
    return new Text(this, name);
  }
  getMap(name: string): CMap {
    return new CMap(this, name);
  }
  getList(name: string): List {
    return new List(this, name);
  }

  /** Seal the edits made since the last commit into one update; local listeners get it. */
  commit(): void {
    const update = out(w.commit(this.h));
    if (!update.length) return;
    this.localListeners.forEach((cb) => cb(update));
    this.emit("local");
  }

  /** Apply an update or snapshot. Idempotent and order-independent. Throws on malformed bytes. */
  import(bytes: Uint8Array): void {
    this.commit();
    if (withBytes(bytes, (p, n) => w.import(this.h, p, n)) < 0) throw new Error("crdt: malformed update or unplaceable snapshot");
    this.emit("import");
  }

  importBatch(list: Uint8Array[]): void {
    this.commit();
    for (const b of list) {
      if (withBytes(b, (p, n) => w.import(this.h, p, n)) < 0) throw new Error("crdt: malformed update or unplaceable snapshot");
    }
    this.emit("import");
  }

  /** Updates the holder of `from` (an encoded version) lacks; everything when omitted. */
  exportFrom(from?: Uint8Array): Uint8Array {
    this.commit();
    const n = withBytes(from ?? new Uint8Array([0]), (p, l) => w.export_since(this.h, p, l));
    if (n < 0) throw new Error("crdt: version predates this shallow document's root");
    return out(n);
  }

  snapshot(): Uint8Array {
    this.commit();
    return out(w.snapshot(this.h));
  }

  /** State rooted at `root` with every later change; null if there is nothing to cut. */
  shallowSnapshot(root: Uint8Array): Uint8Array | null {
    this.commit();
    const n = withBytes(root, (p, l) => w.shallow_snapshot(this.h, p, l));
    return n < 0 ? null : out(n);
  }

  /** Encoded version vector of the committed history. */
  version(): Uint8Array {
    return out(w.version(this.h));
  }

  /** Version history was cut at (empty encoding for a full-history doc). */
  shallowRoot(): Uint8Array {
    return out(w.shallow_root(this.h));
  }

  isShallow(): boolean {
    return decodeVersion(this.shallowRoot()).size > 0;
  }

  /** The version an update's changes start from, resolved against this doc's history. */
  updateStart(update: Uint8Array): Uint8Array {
    return out(withBytes(update, (p, n) => w.update_start(this.h, p, n)));
  }

  /** Independent copy with a new peer id. */
  fork(): Doc {
    this.commit();
    return new Doc(w.doc_fork(this.h, ...randomPeer()));
  }

  subscribe(cb: (e: DocEvent) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  subscribeLocalUpdates(cb: (update: Uint8Array) => void): () => void {
    this.localListeners.add(cb);
    return () => this.localListeners.delete(cb);
  }

  toJSON(): Record<string, unknown> {
    const json: Record<string, unknown> = {};
    for (const line of fromUtf8.decode(out(w.containers(this.h))).split("\n")) {
      if (!line) continue;
      const name = line.slice(2);
      json[name] = line[0] === "0" ? this.getText(name).toString() : line[0] === "1" ? this.getList(name).toArray() : this.getMap(name).toJSON();
    }
    return json;
  }

  private emit(by: DocEvent["by"]): void {
    this.listeners.forEach((cb) => cb({ by }));
  }
}

export class Text {
  constructor(private doc: Doc, private name: string) {}

  /** Insert at a UTF-16 index (the index JS strings use). */
  insert(pos: number, s: string): void {
    if (!s) return;
    const units = new Uint16Array(s.length);
    for (let i = 0; i < s.length; i++) units[i] = s.charCodeAt(i);
    withStr(this.name, (np, nl) => withBytes(new Uint8Array(units.buffer), (dp, dl) => w.seq_insert(this.doc.h, TEXT, np, nl, pos, dp, dl)));
  }

  delete(pos: number, len: number): void {
    withStr(this.name, (np, nl) => w.seq_delete(this.doc.h, TEXT, np, nl, pos, len));
  }

  get length(): number {
    return withStr(this.name, (np, nl) => w.seq_len(this.doc.h, TEXT, np, nl));
  }

  toString(): string {
    return fromUtf16.decode(out(withStr(this.name, (np, nl) => w.seq_read(this.doc.h, TEXT, np, nl))));
  }

  /** Replace the whole text with `next`, as the smallest single splice between the two. */
  update(next: string): void {
    // shortcut: one splice (common prefix and suffix kept), not a minimal multi-hunk diff; fine for typing,
    // a paste that changes two distant places at once resends the text between them.
    const cur = this.toString();
    const { at, del, ins } = splice(cur, next);
    if (del) this.delete(at, del);
    if (ins) this.insert(at, ins);
  }
}

export class List {
  constructor(private doc: Doc, private name: string) {}

  insert(pos: number, value: unknown): void {
    withStr(this.name, (np, nl) => withBytes(utf8.encode(JSON.stringify(value)), (dp, dl) => w.seq_insert(this.doc.h, LIST, np, nl, pos, dp, dl)));
  }
  push(value: unknown): void {
    this.insert(this.length, value);
  }
  delete(pos: number, len: number): void {
    withStr(this.name, (np, nl) => w.seq_delete(this.doc.h, LIST, np, nl, pos, len));
  }
  get length(): number {
    return withStr(this.name, (np, nl) => w.seq_len(this.doc.h, LIST, np, nl));
  }
  toArray(): unknown[] {
    return JSON.parse(fromUtf8.decode(out(withStr(this.name, (np, nl) => w.seq_read(this.doc.h, LIST, np, nl))))) as unknown[];
  }
  toJSON(): unknown[] {
    return this.toArray();
  }
  get(i: number): unknown {
    return this.toArray()[i];
  }
}

export class CMap {
  constructor(private doc: Doc, private name: string) {}

  /** Values are JSON: they are stored as JSON text and parsed back on read. */
  set(key: string, value: unknown): void {
    const v = utf8.encode(JSON.stringify(value));
    withStr(this.name, (np, nl) => withStr(key, (kp, kl) => withBytes(v, (vp, vl) => w.map_set(this.doc.h, np, nl, kp, kl, vp, vl, 1))));
  }
  delete(key: string): void {
    withStr(this.name, (np, nl) => withStr(key, (kp, kl) => w.map_set(this.doc.h, np, nl, kp, kl, 0, 0, 0)));
  }
  toJSON(): Record<string, unknown> {
    return JSON.parse(fromUtf8.decode(out(withStr(this.name, (np, nl) => w.map_read(this.doc.h, np, nl))))) as Record<string, unknown>;
  }
  get(key: string): unknown {
    return this.toJSON()[key];
  }
  keys(): string[] {
    return Object.keys(this.toJSON());
  }
  values(): unknown[] {
    return Object.values(this.toJSON());
  }
  entries(): [string, unknown][] {
    return Object.entries(this.toJSON());
  }
  get size(): number {
    return this.keys().length;
  }
}

/** The single splice that turns `a` into `b`: keep the common prefix and suffix, replace the middle. */
export function splice(a: string, b: string): { at: number; del: number; ins: string } {
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let s = 0;
  while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
  return { at: p, del: a.length - p - s, ins: b.slice(p, b.length - s) };
}

// ---- versions: peer -> count of that peer's ops seen, encoded as LEB128 pairs ----------------

export function decodeVersion(b: Uint8Array): Map<bigint, number> {
  let i = 0;
  const next = (): bigint => {
    let v = 0n;
    for (let shift = 0n; ; shift += 7n) {
      if (i >= b.length) throw new Error("crdt: malformed version");
      const byte = b[i++];
      v |= BigInt(byte & 0x7f) << shift;
      if (!(byte & 0x80)) return v;
    }
  };
  const vv = new Map<bigint, number>();
  if (!b.length) return vv;
  for (let n = Number(next()); n > 0; n--) {
    const peer = next();
    const c = Number(next());
    if (c > 0) vv.set(peer, c);
  }
  return vv;
}

export function encodeVersion(vv: Map<bigint, number>): Uint8Array {
  const bytes: number[] = [];
  const put = (v: bigint) => {
    do {
      let byte = Number(v & 0x7fn);
      v >>= 7n;
      if (v) byte |= 0x80;
      bytes.push(byte);
    } while (v);
  };
  const live = [...vv].filter(([, n]) => n > 0).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  put(BigInt(live.length));
  for (const [peer, n] of live) {
    put(peer);
    put(BigInt(n));
  }
  return new Uint8Array(bytes);
}
