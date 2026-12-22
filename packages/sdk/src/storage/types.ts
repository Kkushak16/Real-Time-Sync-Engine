export interface StoredDoc {
  snapshot: Uint8Array | null;
  updates: Uint8Array[];
  /** Id of the newest stored update (0 if none). Pass to `compact`. */
  lastId: number;
}

/** How far this device has read the relay's log for a doc (spec §6.1). */
export interface Cursor {
  pos: number;
  hash: Uint8Array;
}

export interface PendingUpdate {
  seq: number;
  update: Uint8Array;
}

/**
 * Local persistence for one device. Several tabs may share one Storage (same origin),
 * so every multi-step write must be atomic.
 */
export interface Storage {
  load(docId: string): Promise<StoredDoc>;

  /** Persist an update that came from outside this device. Returns its id. */
  appendRemote(docId: string, update: Uint8Array): Promise<number>;

  /**
   * Persist a local update AND queue it for the relay, atomically.
   * `seq` is strictly increasing per doc and never reused, even after `ack` or a restart.
   */
  appendLocal(docId: string, update: Uint8Array): Promise<{ id: number; seq: number }>;

  /**
   * Store `snapshot` and delete updates with id <= `upToId` (the ones it covers).
   * Updates appended after `load` by another tab survive.
   */
  compact(docId: string, snapshot: Uint8Array, upToId: number): Promise<void>;

  /** Queued local updates not yet acknowledged by the relay, in seq order. */
  pending(docId: string): Promise<PendingUpdate[]>;

  /** Drop queued updates with seq <= `seq`. */
  ack(docId: string, seq: number): Promise<void>;

  getCursor(docId: string): Promise<Cursor | null>;

  /**
   * Store the cursor and, in the same transaction, the chain links (pos, hash) verified on
   * the way to it. The links let the client check each envelope's prev_hash (fork detection).
   */
  setCursor(docId: string, cursor: Cursor, links?: Cursor[]): Promise<void>;

  /** The verified chain hash at `pos`, or null if this device never saw that position (e.g. below a snapshot). */
  chainHash(docId: string, pos: number): Promise<Uint8Array | null>;

  close(): Promise<void>;
}
