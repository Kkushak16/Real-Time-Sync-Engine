// Forks and merge review (spec §12, ADR-0005). An agent edits a fork; a human previews and merges it.
import type { ContainerID, JsonDiff } from "loro-crdt";
import { CrdtDoc } from "./doc.js";
import { Replica } from "./replica.js";
import type { Storage } from "./storage/types.js";

export const FORK_SEP = "~";

/** The id of fork `name` of document `doc`: "notes~claude-1". */
export function forkId(doc: string, name: string): string {
  if (!doc || doc.includes(FORK_SEP) || !name || name.includes(FORK_SEP)) {
    throw new Error(`fork ids are <doc>${FORK_SEP}<name>, both non-empty and without "${FORK_SEP}"`);
  }
  return doc + FORK_SEP + name;
}

/** The document a fork belongs to (the id itself for a main document). */
export const mainDoc = (id: string): string => id.split(FORK_SEP)[0];

/**
 * Open fork `name` of `main`. A new fork starts from main's current state, which stays local:
 * only edits made on the fork are queued for the fork's log. Attach the result with
 * `keyringFor(keys, fork.docId)`.
 */
export async function openFork(main: Replica, name: string, storage: Storage): Promise<Replica> {
  const fork = await Replica.open({ docId: forkId(main.docId, name), storage, channel: false });
  if (fork.doc.isEmpty()) await fork.applyRemote(main.doc.snapshot());
  return fork;
}

export interface MergePreview {
  /** Main as it is, and as it would be after the merge (`toJSON`). */
  before: unknown;
  after: unknown;
  /** Loro's per-container diff from main to the merged state. */
  diff: [ContainerID, JsonDiff][];
  /** Pass to `main.merge(update)` to accept. */
  update: Uint8Array;
}

/**
 * What merging `fork` into `main` would change. If main moved on since the fork's base, the
 * preview is the CRDT merge of both: the same result accepting it will produce.
 */
export function previewMerge(main: CrdtDoc, fork: CrdtDoc): MergePreview {
  const preview = main.fork();
  preview.import(fork.exportSince(main.version()));
  return {
    before: main.toJSON(),
    after: preview.toJSON(),
    diff: preview.loro.diff(main.loro.frontiers(), preview.loro.frontiers(), true),
    update: preview.exportSince(main.version()),
  };
}
