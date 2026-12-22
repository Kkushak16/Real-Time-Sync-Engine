import { decodeImportBlobMeta, LoroDoc, VersionVector } from "loro-crdt";

/**
 * Thin seam over Loro (ADR-0001). Sync, storage and transport code only use these
 * methods, so the CRDT can be swapped without touching them.
 * Apps edit through `loro` directly (getText, getMap, ...), then call `commit()`.
 */
export class CrdtDoc {
  readonly loro: LoroDoc;

  constructor(loro: LoroDoc = new LoroDoc()) {
    this.loro = loro;
  }

  /** Encoded version vector: what this replica has seen. */
  version(): Uint8Array {
    return this.loro.oplogVersion().encode();
  }

  /** Updates the holder of `version` is missing; all updates when omitted. */
  exportSince(version?: Uint8Array): Uint8Array {
    return version
      ? this.loro.export({ mode: "update", from: VersionVector.decode(version) })
      : this.loro.export({ mode: "update" });
  }

  snapshot(): Uint8Array {
    return this.loro.export({ mode: "snapshot" });
  }

  /** Idempotent and order-independent: duplicates and out-of-order updates are fine. */
  import(update: Uint8Array): void {
    this.loro.import(update);
  }

  importBatch(updates: Uint8Array[]): void {
    if (updates.length) this.loro.importBatch(updates);
  }

  commit(): void {
    this.loro.commit();
  }

  /** Fires once per local commit with the encoded update. Returns unsubscribe. */
  onLocalUpdate(cb: (update: Uint8Array) => void): () => void {
    return this.loro.subscribeLocalUpdates(cb);
  }

  /** Independent copy with a new peer id; merge back with `import(fork.exportSince(base))`. */
  fork(): CrdtDoc {
    return new CrdtDoc(this.loro.fork());
  }

  toJSON(): unknown {
    return this.loro.toJSON();
  }

  // ---- Compaction (spec §11) ------------------------------------------------------------

  isEmpty(): boolean {
    return this.loro.oplogVersion().toJSON().size === 0;
  }

  /**
   * The oldest version any update this replica still has to send can depend on: the current
   * version, lowered by the dependencies of each queued (unacknowledged) local update.
   * History before this point may be compacted away without breaking this replica.
   */
  safeVersion(pending: Uint8Array[]): Uint8Array {
    let vv = this.loro.oplogVersion();
    for (const u of pending) {
      vv = minVV(vv, this.loro.frontiersToVV(decodeImportBlobMeta(u, false).startFrontiers));
    }
    return vv.encode();
  }

  /** Element-wise minimum: the version every given replica has reached. */
  static minVersion(versions: Uint8Array[]): Uint8Array {
    return versions.map((v) => VersionVector.decode(v)).reduce(minVV).encode();
  }

  /** True if `version` includes everything in `root`. */
  static covers(version: Uint8Array, root: Uint8Array): boolean {
    const v = VersionVector.decode(version).toJSON();
    for (const [peer, n] of VersionVector.decode(root).toJSON()) if ((v.get(peer) ?? 0) < n) return false;
    return true;
  }

  /** Current state with history before `root` dropped (Loro shallow snapshot). Null if nothing to cut. */
  shallowSnapshot(root: Uint8Array): Uint8Array | null {
    const frontiers = this.loro.vvToFrontiers(VersionVector.decode(root));
    if (!frontiers.length) return null;
    return this.loro.export({ mode: "shallow-snapshot", frontiers });
  }

  /** The version a (shallow) snapshot contains. */
  static snapshotVersion(snapshot: Uint8Array): Uint8Array {
    const tmp = new LoroDoc();
    tmp.import(snapshot);
    return tmp.oplogVersion().encode();
  }

  /**
   * What this replica must import to catch up from a shallow snapshot: the snapshot itself if
   * this doc is empty, otherwise the updates it is missing. Null if it is older than the
   * snapshot's root (evicted: the history it would need is gone).
   */
  updateFromSnapshot(snapshot: Uint8Array): Uint8Array | null {
    if (this.isEmpty()) return snapshot;
    const tmp = new LoroDoc();
    tmp.import(snapshot);
    if (!CrdtDoc.covers(this.version(), tmp.shallowSinceVV().encode())) return null;
    try {
      return tmp.export({ mode: "update", from: this.loro.oplogVersion() });
    } catch {
      return null;
    }
  }
}

function minVV(a: VersionVector, b: VersionVector): VersionVector {
  const bm = b.toJSON();
  const out = new Map<`${number}`, number>();
  for (const [peer, n] of a.toJSON()) {
    const m = Math.min(n, bm.get(peer) ?? 0);
    if (m > 0) out.set(peer, m);
  }
  return new VersionVector(out);
}
