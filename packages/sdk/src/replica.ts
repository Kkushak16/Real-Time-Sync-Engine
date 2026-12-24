import { CrdtDoc } from "./doc.js";
import type { Cursor, PendingUpdate, Storage } from "./storage/types.js";

/** Minimal BroadcastChannel shape, so tests or other transports can stand in. */
export interface ChannelLike {
  postMessage(msg: unknown): void;
  addEventListener(type: "message", fn: (e: { data: unknown }) => void): void;
  close(): void;
}

export interface ReplicaOptions {
  docId: string;
  storage: Storage;
  /** Cross-tab sync. Default: a BroadcastChannel named `rtse:<docId>` when available. `false` disables it. */
  channel?: ChannelLike | false;
  /** Compact stored updates into one snapshot on open when at least this many are stored. Default 500. */
  compactAfter?: number;
  /** Called with errors that must not crash the app (bad bytes from another tab, failed writes). */
  onError?: (err: unknown) => void;
}

type Msg = { t: "update"; u: Uint8Array } | { t: "hello"; v: Uint8Array };

const isMsg = (m: unknown): m is Msg =>
  typeof m === "object" && m !== null &&
  (((m as Msg).t === "update" && (m as { u: unknown }).u instanceof Uint8Array) ||
    ((m as Msg).t === "hello" && (m as { v: unknown }).v instanceof Uint8Array));

/**
 * One open document on this device: a CRDT doc, persisted locally, kept in sync with
 * other tabs. Edit through `doc.loro`, then call `commit()`.
 *
 * Tabs of one origin share Storage, so updates arriving over the channel are not
 * persisted again: the tab that created them already did.
 */
export class Replica {
  readonly doc = new CrdtDoc();
  private writes: Promise<void> = Promise.resolve();
  private unsubscribe: () => void = () => {};
  private closed = false;
  private persistedListeners = new Set<() => void>();

  private constructor(
    readonly docId: string,
    private storage: Storage,
    private channel: ChannelLike | null,
    private onError: (err: unknown) => void,
  ) {}

  static async open(opts: ReplicaOptions): Promise<Replica> {
    const channel =
      opts.channel === false ? null
      : opts.channel ?? (typeof BroadcastChannel === "function" ? new BroadcastChannel(`rtse:${opts.docId}`) : null);
    const r = new Replica(opts.docId, opts.storage, channel, opts.onError ?? ((e) => console.error("[rtse]", e)));

    // Listen before loading: anything another tab publishes meanwhile is imported
    // (imports are idempotent, so overlap with storage is harmless).
    channel?.addEventListener("message", (e) => r.onMessage(e.data));

    const stored = await opts.storage.load(opts.docId);
    if (stored.snapshot) r.doc.import(stored.snapshot);
    r.doc.importBatch(stored.updates);

    r.unsubscribe = r.doc.onLocalUpdate((u) => r.persistLocal(u));

    if (stored.updates.length >= (opts.compactAfter ?? 500)) {
      await opts.storage.compact(opts.docId, r.doc.snapshot(), stored.lastId);
    }

    channel?.postMessage({ t: "hello", v: r.doc.version() } satisfies Msg);
    return r;
  }

  /** Commit pending edits; they are persisted, queued for the relay and sent to other tabs. */
  commit(): void {
    this.doc.commit();
  }

  /** Resolves once every committed local update is durable in storage. */
  flush(): Promise<void> {
    return this.writes;
  }

  /** Local updates waiting for the relay (phase 2). */
  pending(): Promise<PendingUpdate[]> {
    return this.storage.pending(this.docId);
  }

  ack(seq: number): Promise<void> {
    return this.storage.ack(this.docId, seq);
  }

  getCursor(): Promise<Cursor | null> {
    return this.storage.getCursor(this.docId);
  }

  setCursor(c: Cursor, links?: Cursor[]): Promise<void> {
    return this.storage.setCursor(this.docId, c, links);
  }

  chainHash(pos: number): Promise<Uint8Array | null> {
    return this.storage.chainHash(this.docId, pos);
  }

  /** Oldest version this replica's queued or future updates can depend on (spec §11). */
  async safeVersion(): Promise<Uint8Array> {
    // Read the version before waiting: commits made later depend on at least this version.
    // Commits made earlier may still be in the write queue, so wait for them to show in pending().
    const now = this.doc.version();
    await this.writes;
    return CrdtDoc.minVersion([now, this.doc.safeVersion((await this.pending()).map((p) => p.update))]);
  }

  /** Called after each local commit is durable and queued (the relay connection flushes then). */
  onLocalPersisted(cb: () => void): () => void {
    this.persistedListeners.add(cb);
    return () => this.persistedListeners.delete(cb);
  }

  /**
   * Merge someone else's update (an accepted fork) as this device's own change: it is imported,
   * then queued and signed like a local commit, so it reaches the document's log.
   */
  async merge(update: Uint8Array): Promise<void> {
    const before = this.doc.version();
    this.doc.import(update);
    const delta = this.doc.exportSince(before);
    if (!CrdtDoc.covers(before, this.doc.version())) this.persistLocal(delta);
    await this.writes;
  }

  /** Apply an update that came from outside this device (the relay). */
  async applyRemote(update: Uint8Array): Promise<void> {
    this.doc.import(update);
    await this.storage.appendRemote(this.docId, update);
    this.channel?.postMessage({ t: "update", u: update } satisfies Msg);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.unsubscribe();
    this.channel?.close();
    await this.writes;
  }

  private persistLocal(update: Uint8Array): void {
    // Chain writes so seq order matches commit order; announce only once durable.
    this.writes = this.writes
      .then(() => this.storage.appendLocal(this.docId, update))
      .then(() => {
        if (this.closed) return;
        this.channel?.postMessage({ t: "update", u: update } satisfies Msg);
        this.persistedListeners.forEach((cb) => cb());
      })
      .catch(this.onError);
  }

  private onMessage(data: unknown): void {
    if (this.closed) return;
    if (!isMsg(data)) return this.onError(new Error("ignored malformed channel message"));
    try {
      if (data.t === "update") this.doc.import(data.u);
      else this.channel?.postMessage({ t: "update", u: this.doc.exportSince(data.v) } satisfies Msg);
    } catch (e) {
      this.onError(e);
    }
  }
}
