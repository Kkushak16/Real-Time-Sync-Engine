// Client side of the relay protocol (docs/spec/protocol.md v0.3).
import { signChallenge } from "./auth.js";
import {
  decryptUpdate, encryptUpdate, Keyring, MissingKeyError, openPresence, sealEnvelope, sealPresence, verifyEnvelope,
} from "./crypto.js";
import {
  chainHash, Code, decode, decodeFrame, encodeFrame, equalBytes, GENESIS, T, toHex,
  type AckMsg, type BroadcastMsg, type Entry, type Envelope, type ErrorMsg, type PresenceMsg, type SyncMsg,
} from "./protocol.js";
import type { Replica } from "./replica.js";
import type { Cursor } from "./storage/types.js";

export type RelayStatus = "waiting-for-leader" | "connecting" | "online" | "offline" | "unauthorized" | "closed";

/**
 * kind: "rollback" | "chain" | "fork" | "signature" | "crypto" | "key" | "auth" | "forbidden" | "relay".
 * All but "auth" and "relay" stop syncing that doc. "key" means an entry uses a key epoch this
 * device lacks: add it to the Keyring, then detach and attach the replica to resume.
 */
export class RelayError extends Error {
  constructor(message: string, readonly kind: string, readonly doc?: string) {
    super(message);
    this.name = "RelayError";
  }
}

export interface RelayOptions {
  url: string;
  token: Uint8Array;
  /** This device's Ed25519 key: the private half signs the challenge. */
  deviceKey: CryptoKey;
  devicePublicKey: Uint8Array;
  onStatus?: (s: RelayStatus) => void;
  onError?: (e: unknown) => void;
  onPresence?: (doc: string, from: Uint8Array, data: Uint8Array) => void;
  /**
   * Web Locks name. Tabs of one device share an outbox, so only the tab holding the lock
   * talks to the relay; the others get relay updates over BroadcastChannel. `false` disables.
   */
  lock?: string | false;
  backoff?: { minMs: number; maxMs: number };
  /** Max updates in flight per doc. */
  window?: number;
}

interface DocState {
  replica: Replica;
  keys: Keyring;
  cursor: Cursor;
  recent: Map<string, number>; // chain hashes verified this session (hex -> pos), ahead of storage
  inflight: Map<number, Uint8Array>; // seq -> envelope bytes as sent
  firstSync: boolean;
  ready: boolean;
  halted: boolean;
  flushing: boolean;
  again: boolean;
  pausedUntil: number;
  unsub: () => void;
}

const EMPTY = new Uint8Array(0);

/**
 * Keeps attached replicas in sync with a relay: catch-up via SYNC, live BROADCASTs,
 * outbox flush with ACKs. Every entry is checked against the hash chain, and a relay
 * that rewinds history (head_pos behind our cursor) is detected (spec §6.1).
 */
export class RelayConnection {
  status: RelayStatus = "closed";
  private docs = new Map<string, DocState>();
  private ws: WebSocket | null = null;
  private gen = 0; // socket generation; frames from an old socket are dropped
  private online = false;
  private stopped = false;
  private attempt = 0;
  private retry?: ReturnType<typeof setTimeout>;
  private ticker?: ReturnType<typeof setInterval>;
  private releaseLock?: () => void;
  private queue: Promise<void> = Promise.resolve();

  constructor(private opts: RelayOptions) {}

  start(): this {
    const lock = this.opts.lock ?? "rtse:relay";
    const locks = (globalThis.navigator as { locks?: LockManager } | undefined)?.locks;
    if (lock && locks) {
      this.setStatus("waiting-for-leader");
      locks.request(lock, () => new Promise<void>((release) => {
        this.releaseLock = release;
        if (this.stopped) release();
        else this.connect();
      })).catch((e) => this.report(e));
    } else {
      this.connect();
    }
    return this;
  }

  /** Sync `replica` through the relay, encrypted with `keys` (end-to-end: the relay never sees them). */
  async attach(replica: Replica, keys: Keyring): Promise<void> {
    if (keys.doc !== replica.docId) throw new Error(`keyring is for doc ${keys.doc}, not ${replica.docId}`);
    const cursor = (await replica.getCursor()) ?? { pos: 0, hash: GENESIS };
    const st: DocState = {
      replica, keys, cursor, recent: new Map(), inflight: new Map(), firstSync: true, ready: false, halted: false,
      flushing: false, again: false, pausedUntil: 0, unsub: () => {},
    };
    st.unsub = replica.onLocalPersisted(() => void this.flush(st));
    this.docs.set(replica.docId, st);
    if (this.online) this.subscribe(st);
  }

  detach(docId: string): void {
    const st = this.docs.get(docId);
    if (!st) return;
    st.unsub();
    this.docs.delete(docId);
    if (this.online) this.send(T.Unsubscribe, { doc: docId });
  }

  /** Ephemeral data (cursor, selection) for other devices on this doc. Encrypted; never stored. */
  sendPresence(docId: string, data: Uint8Array): void {
    const st = this.docs.get(docId);
    if (this.online && st?.ready) this.send(T.Presence, { doc: docId, data: sealPresence(st.keys, this.opts.devicePublicKey, data) });
  }

  async close(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.retry);
    clearInterval(this.ticker);
    this.ws?.close(1000);
    this.releaseLock?.();
    for (const st of this.docs.values()) st.unsub();
    await this.queue;
    this.setStatus("closed");
  }

  private connect(): void {
    if (this.stopped) return;
    this.setStatus("connecting");
    const gen = ++this.gen;
    const ws = new WebSocket(this.opts.url);
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    ws.onopen = () => this.send(T.Hello, { token: this.opts.token });
    ws.onmessage = (e) => {
      const frame = new Uint8Array(e.data as ArrayBuffer);
      // Handle frames strictly in order: the chain is verified entry by entry.
      this.queue = this.queue.then(() => (gen === this.gen ? this.handle(frame) : undefined)).catch((err) => this.report(err));
    };
    ws.onclose = (e) => {
      if (gen === this.gen) this.onClose(e.code);
    };
  }

  private onClose(code: number): void {
    this.ws = null;
    this.online = false;
    this.gen++;
    clearInterval(this.ticker);
    for (const st of this.docs.values()) {
      st.inflight.clear();
      st.ready = false;
      st.firstSync = true;
    }
    if (this.stopped) return this.setStatus("closed");
    if (code === Code.BadToken) {
      this.setStatus("unauthorized");
      this.releaseLock?.();
      return this.report(new RelayError("relay rejected the token", "auth"));
    }
    this.setStatus("offline");
    const { minMs, maxMs } = this.opts.backoff ?? { minMs: 250, maxMs: 10_000 };
    const delay = Math.min(maxMs, minMs * 2 ** this.attempt++) * (0.5 + Math.random() / 2);
    this.retry = setTimeout(() => this.connect(), delay);
  }

  private async handle(frame: Uint8Array): Promise<void> {
    const { type, body } = decodeFrame(frame);
    switch (type) {
      case T.Challenge: {
        const { nonce } = decode<{ nonce: Uint8Array }>(body);
        this.send(T.HelloAck, { sig: await signChallenge(this.opts.deviceKey, nonce) });
        break;
      }
      case T.Welcome:
        this.attempt = 0;
        this.online = true;
        this.setStatus("online");
        // Commits made in other tabs land in the shared outbox without an event here.
        this.ticker = setInterval(() => this.docs.forEach((st) => void this.flush(st)), 1000);
        this.docs.forEach((st) => this.subscribe(st));
        break;
      case T.Sync:
        return this.onSync(decode<SyncMsg>(body));
      case T.Ack:
        return this.onAck(decode<AckMsg>(body));
      case T.Broadcast: {
        const m = decode<BroadcastMsg>(body);
        const st = this.docs.get(m.doc);
        if (st?.ready) await this.applyEntries(st, [m]);
        break;
      }
      case T.Presence: {
        const m = decode<PresenceMsg>(body);
        const st = this.docs.get(m.doc);
        if (!st || !m.from) break;
        let data: Uint8Array;
        try {
          data = openPresence(st.keys, m.from, m.data);
        } catch {
          break; // not from a key holder, or altered: presence is best effort, so drop it
        }
        this.opts.onPresence?.(m.doc, m.from, data);
        break;
      }
      case T.Error:
        return this.onRelayError(decode<ErrorMsg>(body));
    }
  }

  private subscribe(st: DocState): void {
    if (st.halted) return;
    st.firstSync = true;
    this.send(T.Subscribe, {
      doc: st.replica.docId,
      vv: st.replica.doc.version(),
      pos: st.cursor.pos,
      hash: st.cursor.pos ? st.cursor.hash : EMPTY,
    });
  }

  private async onSync(m: SyncMsg): Promise<void> {
    const st = this.docs.get(m.doc);
    if (!st || st.halted) return;
    const entries = m.entries ?? [];
    if (st.firstSync) {
      st.firstSync = false;
      if (m.head_pos < st.cursor.pos) {
        return this.halt(st, new RelayError(`relay log ends at ${m.head_pos}, but this device has seen up to ${st.cursor.pos}: possible rollback`, "rollback", m.doc));
      }
      if (st.cursor.pos > 0 && entries.length && entries[0].pos !== st.cursor.pos + 1) {
        return this.halt(st, new RelayError("relay history no longer contains what this device saw", "chain", m.doc));
      }
    }
    await this.applyEntries(st, entries);
    if (m.done && !st.halted) {
      st.ready = true;
      await this.flush(st);
    }
  }

  /**
   * Verify and apply entries in log order: hash chain, author signature, prev_hash (the author's
   * view of the log must be part of ours, or the relay forked it), then decryption.
   */
  private async applyEntries(st: DocState, entries: Entry[]): Promise<void> {
    const doc = st.replica.docId;
    const links: Cursor[] = [];
    let bad: RelayError | undefined;
    for (const e of entries) {
      if (e.pos !== st.cursor.pos + 1 || !equalBytes(e.hash, chainHash(st.cursor.hash, e.env))) {
        bad = new RelayError(`hash chain broken at position ${e.pos}`, "chain", doc);
        break;
      }
      const env = decode<Envelope>(e.env);
      if (env.doc !== doc) {
        bad = new RelayError("entry for another doc", "chain", doc);
        break;
      }
      if (!(await verifyEnvelope(env))) {
        bad = new RelayError(`bad author signature at position ${e.pos}`, "signature", doc);
        break;
      }
      if (!(await this.seen(st, env.prev_hash, e.pos))) {
        bad = new RelayError(`entry ${e.pos} was written on a history this device never saw: the relay forked the log`, "fork", doc);
        break;
      }
      if (equalBytes(env.device, this.opts.devicePublicKey)) {
        await st.replica.ack(env.seq); // ours, already stored by the relay (its ACK was lost)
      } else {
        let update: Uint8Array;
        try {
          update = decryptUpdate(st.keys, env);
        } catch (err) {
          bad = err instanceof MissingKeyError
            ? new RelayError(`entry ${e.pos} needs document key epoch ${err.epoch}`, "key", doc)
            : new RelayError(`entry ${e.pos} failed to decrypt`, "crypto", doc);
          break;
        }
        await st.replica.applyRemote(update);
      }
      st.cursor = { pos: e.pos, hash: e.hash };
      this.remember(st, st.cursor);
      links.push(st.cursor);
    }
    if (links.length) await st.replica.setCursor(st.cursor, links); // keep progress made before a bad entry
    if (bad) this.halt(st, bad);
  }

  private remember(st: DocState, c: Cursor): void {
    if (st.recent.size > 50_000) st.recent.clear(); // storage still has them
    st.recent.set(toHex(c.hash), c.pos);
  }

  /** Is `hash` genesis or a verified entry of this doc before position `before`? */
  private async seen(st: DocState, hash: Uint8Array, before: number): Promise<boolean> {
    if (equalBytes(hash, GENESIS)) return true;
    const pos = st.recent.get(toHex(hash)) ?? (await st.replica.chainPos(hash));
    return pos !== null && pos < before;
  }

  private async onAck(m: AckMsg): Promise<void> {
    const st = this.docs.get(m.doc);
    const env = st?.inflight.get(m.seq);
    if (!st || !env || st.halted) return;
    if (m.pos === st.cursor.pos + 1) {
      if (!equalBytes(m.hash, chainHash(st.cursor.hash, env))) {
        return this.halt(st, new RelayError(`ACK hash does not chain at position ${m.pos}`, "chain", m.doc));
      }
      st.cursor = { pos: m.pos, hash: m.hash };
      this.remember(st, st.cursor);
      await st.replica.setCursor(st.cursor, [st.cursor]);
    } else if (m.pos > st.cursor.pos) {
      return this.halt(st, new RelayError(`ACK skips positions (${st.cursor.pos} to ${m.pos})`, "chain", m.doc));
    } // else: a re-ACK of an entry we already saw in SYNC
    st.inflight.delete(m.seq);
    await st.replica.ack(m.seq);
    await this.flush(st);
  }

  private onRelayError(m: ErrorMsg): void {
    const st = m.doc ? this.docs.get(m.doc) : undefined;
    if (m.code === Code.RateLimited && st && m.seq) {
      st.inflight.delete(m.seq); // not stored; resent after a pause (seqs may arrive out of order)
      st.pausedUntil = Date.now() + 1000;
      setTimeout(() => void this.flush(st), 1000);
      return;
    }
    const kind = m.code === Code.Forbidden ? "forbidden" : "relay";
    const err = new RelayError(`relay error ${m.code}: ${m.msg}`, kind, m.doc);
    if (st && (m.code === Code.Forbidden || m.code === Code.Seq)) this.halt(st, err);
    else this.report(err);
  }

  private async flush(st: DocState): Promise<void> {
    if (st.flushing) {
      st.again = true;
      return;
    }
    st.flushing = true;
    try {
      do {
        st.again = false;
        if (!this.online || !st.ready || st.halted || Date.now() < st.pausedUntil) return;
        const window = this.opts.window ?? 64;
        for (const p of await st.replica.pending()) {
          if (st.inflight.size >= window || !this.online) break;
          if (st.inflight.has(p.seq)) continue;
          const device = this.opts.devicePublicKey;
          const env = await sealEnvelope(this.opts.deviceKey, {
            doc: st.replica.docId, device, seq: p.seq, ...encryptUpdate(st.keys, device, p.seq, p.update),
            vv: st.replica.doc.version(), prev_hash: st.cursor.hash,
          });
          if (st.inflight.has(p.seq) || !this.online) break; // state may have moved during the await
          st.inflight.set(p.seq, env);
          this.send(T.Update, { doc: st.replica.docId, env });
        }
      } while (st.again);
    } catch (e) {
      this.report(e);
    } finally {
      st.flushing = false;
    }
  }

  private halt(st: DocState, err: RelayError): void {
    st.halted = true;
    st.ready = false;
    this.report(err);
  }

  private send(type: number, body: unknown): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(encodeFrame(type, body) as Uint8Array<ArrayBuffer>);
  }

  private setStatus(s: RelayStatus): void {
    if (s === this.status) return;
    this.status = s;
    this.opts.onStatus?.(s);
  }

  private report(e: unknown): void {
    (this.opts.onError ?? ((x) => console.error("[rtse]", x)))(e);
  }
}
