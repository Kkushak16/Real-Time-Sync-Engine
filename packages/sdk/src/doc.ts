import { Doc, decodeVersion, encodeVersion } from "./crdt.js";

/**
 * Thin seam over the CRDT (ADR-0001, ADR-0010). Sync, storage and transport code only use these
 * methods, so the CRDT can be swapped without touching them.
 * Apps edit through `crdt` directly (getText, getMap, ...), then call `commit()`.
 */
export class CrdtDoc {
  readonly crdt: Doc;

  constructor(crdt: Doc = new Doc()) {
    this.crdt = crdt;
  }

  /** Encoded version vector: what this replica has seen. */
  version(): Uint8Array {
    return this.crdt.version();
  }

  /** Updates the holder of `version` is missing; all updates when omitted. */
  exportSince(version?: Uint8Array): Uint8Array {
    return this.crdt.exportFrom(version);
  }

  snapshot(): Uint8Array {
    return this.crdt.snapshot();
  }

  /** Idempotent and order-independent: duplicates and out-of-order updates are fine. */
  import(update: Uint8Array): void {
    this.crdt.import(update);
  }

  importBatch(updates: Uint8Array[]): void {
    if (updates.length) this.crdt.importBatch(updates);
  }

  commit(): void {
    this.crdt.commit();
  }

  /** Fires once per local commit with the encoded update. Returns unsubscribe. */
  onLocalUpdate(cb: (update: Uint8Array) => void): () => void {
    return this.crdt.subscribeLocalUpdates(cb);
  }

  /** Independent copy with a new peer id; merge back with `import(fork.exportSince(base))`. */
  fork(): CrdtDoc {
    return new CrdtDoc(this.crdt.fork());
  }

  toJSON(): unknown {
    return this.crdt.toJSON();
  }

  // ---- Compaction (spec §11) ------------------------------------------------------------

  isEmpty(): boolean {
    return decodeVersion(this.crdt.version()).size === 0;
  }

  /**
   * The oldest version any update this replica still has to send can depend on: the current
   * version, lowered by the start version of each queued (unacknowledged) local update.
   * History before this point may be compacted away without breaking this replica.
   */
  safeVersion(pending: Uint8Array[]): Uint8Array {
    return CrdtDoc.minVersion([this.crdt.version(), ...pending.map((u) => this.crdt.updateStart(u))]);
  }

  /** Element-wise minimum: the version every given replica has reached. */
  static minVersion(versions: Uint8Array[]): Uint8Array {
    const [first, ...rest] = versions.map(decodeVersion);
    for (const v of rest) {
      for (const [peer, n] of first) {
        const m = Math.min(n, v.get(peer) ?? 0);
        if (m > 0) first.set(peer, m);
        else first.delete(peer);
      }
    }
    return encodeVersion(first);
  }

  /** True if `version` includes everything in `root`. */
  static covers(version: Uint8Array, root: Uint8Array): boolean {
    const v = decodeVersion(version);
    for (const [peer, n] of decodeVersion(root)) if ((v.get(peer) ?? 0) < n) return false;
    return true;
  }

  /** Current state with history before `root` dropped. Null if nothing to cut. */
  shallowSnapshot(root: Uint8Array): Uint8Array | null {
    return this.crdt.shallowSnapshot(root);
  }

  /** The version a (shallow) snapshot contains. */
  static snapshotVersion(snapshot: Uint8Array): Uint8Array {
    const tmp = new Doc();
    tmp.import(snapshot);
    return tmp.version();
  }

  /**
   * What this replica must import to catch up from a shallow snapshot: the snapshot itself if
   * this doc is empty or lacks part of its root (its edits are then replayed on the snapshot's
   * base), otherwise the updates it is missing. Null if it cannot be rebuilt on the snapshot.
   */
  updateFromSnapshot(snapshot: Uint8Array): Uint8Array | null {
    if (this.isEmpty()) return snapshot;
    const tmp = new Doc();
    tmp.import(snapshot);
    if (!CrdtDoc.covers(this.version(), tmp.shallowRoot())) {
      try {
        this.crdt.fork().import(snapshot); // trial run: the rebuild is all or nothing
        return snapshot;
      } catch {
        return null;
      }
    }
    try {
      return tmp.exportFrom(this.version());
    } catch {
      return null;
    }
  }
}
