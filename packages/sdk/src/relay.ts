// Client side of the relay protocol (docs/spec/protocol.md v0.4).
import { signChallenge } from "./auth.js";
import {
  decryptUpdate, encryptUpdate, Keyring, MissingKeyError, openPresence, openProposal, openSnapshot, sealEnvelope,
  sealPresence, sealProposal, sealSnapshot, verifyEnvelope, type ProposalInfo,
} from "./crypto.js";
import { CrdtDoc } from "./doc.js";
import type { Preconnected } from "./preconnect.js";
import {
  chainHash, Code, decode, decodeFrame, encodeFrame, equalBytes, GENESIS, T, toHex,
  type AckMsg, type BroadcastMsg, type CompactReqMsg, type Entry, type Envelope, type ErrorMsg, type PresenceMsg, type ProposalMsg,
  type ProposalState, type SyncMsg,
} from "./protocol.js";
import type { Replica } from "./replica.js";
import type { Cursor } from "./storage/types.js";

export type RelayStatus = "waiting-for-leader" | "connecting" | "online" | "offline" | "unauthorized" | "closed";

/**
 * kind: "rollback" | "chain" | "fork" | "signature" | "crypto" | "key" | "evicted" | "snapshot" | "auth" | "forbidden" | "relay".
 * All but "auth" and "relay" stop syncing that doc; local data is never touched.
 * "key": an entry uses a key epoch this device lacks; add it to the Keyring, then detach and attach to resume.
 * "evicted": history this device's edits depend on was compacted away (it was offline too long).
 * "snapshot": a compaction snapshot lacks edits this device already saw in the log (threat model T10).
 */
export class RelayError extends Error {
  constructor(message: string, readonly kind: string, readonly doc?: string) {
    super(message);
    this.name = "RelayError";
  }
}

/** A proposal to merge a fork into a document (spec §12), decrypted. */
export interface Proposal extends ProposalInfo {
  doc: string;
  fork: string;
  from: Uint8Array;
  /** The proposer's token kind, set by the relay: "agent" or "human". */
  kind: string;
  state: ProposalState;
  by?: Uint8Array;
}

export interface RelayOptions {
  url: string;
  /** A promise lets the socket open while the token is still being fetched; HELLO waits for it. */
  token: Uint8Array | Promise<Uint8Array>;
  /** A socket `preconnect` opened early for `url`: the first connection uses it if it is still open. */
  socket?: Preconnected;
  /** This device's Ed25519 key: the private half signs the challenge. */
  deviceKey: CryptoKey;
  devicePublicKey: Uint8Array;
  onStatus?: (s: RelayStatus) => void;
  onError?: (e: unknown) => void;
  /** `kind` is the sender's token kind ("human" | "agent"), set by the relay. */
  onPresence?: (doc: string, from: Uint8Array, data: Uint8Array, kind?: string) => void;
  /** Proposals for attached documents: open ones after each catch-up, then every change. */
  onProposal?: (p: Proposal) => void;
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
  recent: Map<number, Uint8Array>; // chain hashes verified this session (pos -> hash), ahead of storage
  root?: Uint8Array; // the current snapshot's root: queued edits must not depend on anything older
  lastReport?: string; // hex of the last safe version sent
  pins: Set<Uint8Array>; // versions this device still needs kept (an open fork's base), spec §12
  onHalt?: (e: RelayError) => void;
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
  private authSent = false; // HELLO_ACK sent on this connection: SUBSCRIBEs may follow before WELCOME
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
  async attach(replica: Replica, keys: Keyring, onHalt?: (e: RelayError) => void): Promise<void> {
    if (keys.doc !== replica.docId) throw new Error(`keyring is for doc ${keys.doc}, not ${replica.docId}`);
    const cursor = (await replica.getCursor()) ?? { pos: 0, hash: GENESIS };
    const st: DocState = {
      replica, keys, cursor, recent: new Map(), inflight: new Map(), pins: new Set(), onHalt, firstSync: true, ready: false, halted: false,
      flushing: false, again: false, pausedUntil: 0, unsub: () => {},
    };
    st.unsub = replica.onLocalPersisted(() => void this.flush(st));
    this.docs.set(replica.docId, st);
    if (this.authSent) this.subscribe(st);
  }

  detach(docId: string): void {
    const st = this.docs.get(docId);
    if (!st) return;
    st.unsub();
    this.docs.delete(docId);
    if (this.authSent) this.send(T.Unsubscribe, { doc: docId });
  }

  /** Ephemeral data (cursor, selection) for other devices on this doc. Encrypted; never stored. */
  sendPresence(docId: string, data: Uint8Array): void {
    const st = this.docs.get(docId);
    if (this.online && st?.ready) this.send(T.Presence, { doc: docId, data: sealPresence(st.keys, this.opts.devicePublicKey, data) });
  }

  /** True once `docId` has caught up with the relay (its first SYNC is done) and is not halted. */
  isReady(docId: string): boolean {
    const st = this.docs.get(docId);
    return !!st && st.ready && !st.halted;
  }

  /** Ask reviewers to merge `fork` into `docId`. Uses `docId`'s keys; the fork need not be attached here. */
  propose(docId: string, fork: string, info: ProposalInfo): void {
    const st = this.docs.get(docId);
    if (!st) throw new Error(`attach ${docId} before proposing`);
    this.send(T.Propose, { doc: docId, fork, data: sealProposal(st.keys, this.opts.devicePublicKey, fork, info) });
  }

  /** Record a decision. Merge first (`Replica.merge`): the relay only stores the verdict. */
  resolve(docId: string, fork: string, state: "accepted" | "rejected"): void {
    this.send(T.Resolve, { doc: docId, fork, state });
  }

  /** Keep compaction from cutting history below `version` on `docId` until the returned function is called. */
  pin(docId: string, version: Uint8Array): () => void {
    const st = this.docs.get(docId);
    if (!st) throw new Error(`attach ${docId} before pinning`);
    st.pins.add(version);
    void this.reportVersion(st);
    return () => {
      st.pins.delete(version);
      void this.reportVersion(st);
    };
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
    const pre = this.opts.socket;
    this.opts.socket = undefined; // only the first connection may use it
    pre?.stop();
    const adopt = pre && pre.ws.readyState <= WebSocket.OPEN;
    const ws = adopt ? pre.ws : new WebSocket(this.opts.url);
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    // Through the frame queue, so HELLO goes out before the answer to the CHALLENGE that follows open.
    const hello = () => {
      this.queue = this.queue
        .then(async () => {
          const token = await this.opts.token;
          if (gen === this.gen) this.send(T.Hello, { token });
        })
        .catch((err) => { this.report(err); ws.close(); });
    };
    // Handle frames strictly in order: the chain is verified entry by entry.
    const onFrame = (data: ArrayBuffer) => {
      const frame = new Uint8Array(data);
      this.queue = this.queue.then(() => (gen === this.gen ? this.handle(frame) : undefined)).catch((err) => this.report(err));
    };
    ws.onopen = hello;
    ws.onmessage = (e) => onFrame(e.data as ArrayBuffer);
    ws.onclose = (e) => {
      if (gen === this.gen) this.onClose(e.code);
    };
    if (adopt && ws.readyState === WebSocket.OPEN) {
      hello(); // open already fired; frames that came since wait behind HELLO
      pre.early.forEach(onFrame);
    }
  }

  private onClose(code: number): void {
    this.ws = null;
    this.online = false;
    this.authSent = false;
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
        // Pipeline the subscriptions (spec §3): the relay reads them only after it accepts the signature,
        // and its WELCOME is queued ahead of every SYNC, so this saves a round trip without changing order.
        this.authSent = true;
        this.docs.forEach((st) => this.subscribe(st));
        break;
      }
      case T.Welcome:
        this.attempt = 0;
        this.online = true;
        this.setStatus("online");
        // Commits made in other tabs land in the shared outbox without an event here.
        this.ticker = setInterval(() => this.docs.forEach((st) => {
          void this.flush(st);
          void this.reportVersion(st);
        }), 1000);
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
        this.opts.onPresence?.(m.doc, m.from, data, m.kind);
        break;
      }
      case T.Proposal: {
        const m = decode<ProposalMsg>(body);
        const st = this.docs.get(m.doc);
        if (!st) break;
        let info: ProposalInfo;
        try {
          info = openProposal(st.keys, m.from, m.fork, m.data);
        } catch (e) {
          this.report(new RelayError(`dropped a proposal that does not decrypt: ${e}`, "crypto", m.doc));
          break;
        }
        this.opts.onProposal?.({ ...info, doc: m.doc, fork: m.fork, from: m.from, kind: m.kind, state: m.state, by: m.by });
        break;
      }
      case T.CompactReq:
        return this.onCompactReq(decode<CompactReqMsg>(body));
      case T.Error:
        return this.onRelayError(decode<ErrorMsg>(body));
    }
  }

  private subscribe(st: DocState): void {
    if (st.halted) return;
    st.firstSync = true;
    st.lastReport = undefined; // a REPORT can die with the old connection: always report again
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
      if (m.root) st.root = m.root;
      if (m.snap && !(await this.applySnapshot(st, m.snap))) return;
      if (st.cursor.pos > 0 && entries.length && entries[0].pos !== st.cursor.pos + 1) {
        return this.halt(st, new RelayError("relay history no longer contains what this device saw", "chain", m.doc));
      }
    }
    await this.applyEntries(st, entries);
    if (m.done && !st.halted) {
      if (st.root && !CrdtDoc.covers(await st.replica.safeVersion(), st.root)) {
        return this.halt(st, new RelayError("this device's queued edits depend on history the other devices already compacted away", "evicted", m.doc));
      }
      await this.reportVersion(st); // before any UPDATE, so compaction accounts for our queue
      st.ready = true;
      await this.flush(st);
    }
  }

  /** Replace log entries up to the snapshot's position (spec §11). Returns false if it halted. */
  private async applySnapshot(st: DocState, bytes: Uint8Array): Promise<boolean> {
    const doc = st.replica.docId;
    let s: Awaited<ReturnType<typeof openSnapshot>>;
    try {
      s = await openSnapshot(st.keys, bytes);
    } catch (err) {
      const kind = err instanceof MissingKeyError ? "key" : (err as Error).message === "signature" ? "signature" : "crypto";
      this.halt(st, new RelayError(`snapshot rejected (${kind})`, kind, doc));
      return false;
    }
    if (s.doc !== doc || s.upto <= st.cursor.pos) {
      this.halt(st, new RelayError(`snapshot at ${s.upto} does not advance this device's cursor ${st.cursor.pos}`, "chain", doc));
      return false;
    }
    // Everything this device saw in the log is at positions <= its cursor < upto, so the snapshot must contain it.
    if (!CrdtDoc.covers(CrdtDoc.snapshotVersion(s.data), await st.replica.safeVersion())) {
      this.halt(st, new RelayError("snapshot is missing edits this device already saw in the log", "snapshot", doc));
      return false;
    }
    const update = st.replica.doc.updateFromSnapshot(s.data);
    if (!update) {
      this.halt(st, new RelayError("this device is older than the compacted history and cannot merge", "evicted", doc));
      return false;
    }
    await st.replica.applyRemote(update);
    st.root = s.root;
    st.cursor = { pos: s.upto, hash: s.hash };
    this.remember(st, st.cursor);
    await st.replica.setCursor(st.cursor, [st.cursor]);
    return true;
  }

  /** Tell the relay our safe version when it changed (spec §11). */
  private async reportVersion(st: DocState): Promise<void> {
    if (!this.online || st.halted || st.firstSync) return;
    try {
      const vv = CrdtDoc.minVersion([await st.replica.safeVersion(), ...st.pins]);
      const hex = toHex(vv);
      if (hex === st.lastReport) return;
      st.lastReport = hex;
      this.send(T.Report, { doc: st.replica.docId, vv });
    } catch (e) {
      this.report(e);
    }
  }

  /** Build the snapshot the relay asked for: history is cut only below every recent replica's safe version. */
  private async onCompactReq(m: CompactReqMsg): Promise<void> {
    const st = this.docs.get(m.doc);
    const decline = () => this.send(T.CompactPut, { doc: m.doc, id: m.id, snap: EMPTY });
    if (!st?.ready || st.halted || st.cursor.pos === 0) return decline();
    try {
      // Our own report may be stale; safe versions only grow, so the fresh one replaces it.
      const others = (m.reports ?? []).filter((r) => !equalBytes(r.device, this.opts.devicePublicKey)).map((r) => r.vv);
      const root = CrdtDoc.minVersion([await st.replica.safeVersion(), ...others]);
      const data = st.replica.doc.shallowSnapshot(root);
      if (!data) return decline(); // nothing every replica has seen yet
      const snap = await sealSnapshot(st.keys, this.opts.deviceKey, {
        device: this.opts.devicePublicKey, upto: st.cursor.pos, hash: st.cursor.hash, root, data,
      });
      this.send(T.CompactPut, { doc: m.doc, id: m.id, snap });
    } catch (e) {
      decline();
      this.report(e); // e.g. a report from a replica this doc can't place: skip this round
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
      if (!(await this.seen(st, env.prev_pos, env.prev_hash, e.pos))) {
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
    st.recent.set(c.pos, c.hash);
  }

  /**
   * Is (pos, hash) the genesis or the entry this device verified at that earlier position?
   * Positions this device never saw (below a snapshot it jumped over) can't be checked: accepted.
   */
  private async seen(st: DocState, pos: number, hash: Uint8Array, before: number): Promise<boolean> {
    if (!Number.isSafeInteger(pos) || pos < 0) return false; // malformed (or a pre-v0.4 envelope without prev_pos)
    if (pos === 0) return equalBytes(hash, GENESIS);
    if (pos >= before) return false;
    const known = st.recent.get(pos) ?? (await st.replica.chainHash(pos));
    return known === null || equalBytes(known, hash);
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
            vv: st.replica.doc.version(), prev_pos: st.cursor.pos, prev_hash: st.cursor.hash,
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
    st.onHalt?.(err);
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
