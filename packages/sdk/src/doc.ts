import { LoroDoc, VersionVector } from "loro-crdt";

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
}
