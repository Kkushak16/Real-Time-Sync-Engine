# ADR-0004: Fleet-aware compaction by a blind relay

- Status: Accepted
- Date: 2026-12-23

## Context

CRDT history and tombstones grow without bound. Compaction is safe below the *stable frontier*: the version that every replica has already seen. A replica that is still behind needs the history it is missing, or it cannot merge.

The difficulty is that the relay can see version vectors but cannot read or rewrite documents (ADR-0003).

## Decision

1. **Replica registry.** Each replica reports its version vector to the relay on handshake and after it applies updates. The relay stores `(doc_id, replica_id, version_vector, last_seen)`.
2. **Stable frontier.** The relay computes the element-wise minimum of all active replicas' version vectors.
3. **Compaction job.** When the policy triggers, the relay asks one online, authorized client to compact. The policy can trigger on log size, update count, or age. The client builds a Loro shallow snapshot at the stable frontier, seals it under the document key, signs it, and uploads it.
4. **Swap.** The relay checks the signature and version metadata. It stores the snapshot, then drops log entries covered by it. It keeps their hashes, so the audit chain stays verifiable.
5. **Stale replicas.** A replica unseen for longer than `max_offline` (policy, default 30 days) is evicted from the frontier calculation. When it returns, it must resync from the latest snapshot, which is a full state transfer. Its unsynced local edits are rebased as new operations.

## Policy surface (per document or workspace)

```yaml
compaction:
  trigger: { log_bytes: 1MiB, updates: 5000 }
  keep_history: 30d        # never compact newer than this
  max_offline: 30d         # evict silent replicas from the frontier
```

## Consequences

- (+) Bounded metadata without the relay ever reading content.
- (+) The policy is explicit and configurable. Yjs and Automerge users do not have this option today.
- (−) Compaction depends on a trusted client coming online.
- (−) Evicting a stale replica forces a full resync and can surprise users. The SDK must report it.
- Open: should the version history kept for review (ADR-0005) be exempt from compaction? Default for now: forks pin their base version until they are merged or rejected.

## Implementation (v0.4, 2026-12-23)

Built in phase 4. It differs from the plan above in these places:

1. **Safe version, not document version.** A client reports the minimum of its document version and the start version of every queued update. The document version alone is not enough: a device that edits offline has a version that includes edits the others never saw. Its queue depends on the older version.
2. **The compactor computes the root, not the relay.** The relay sends the stored reports in `COMPACT_REQ` and never decodes a version vector. The compactor replaces its own report with its fresh safe version and takes the minimum. The relay stays fully opaque.
3. **No rebase on eviction** (superseded in v0.9 by ADR-0010: such a client now rebuilds on the snapshot and its queued edits merge). An evicted client halts the document with kind `evicted` and keeps its local data. Rebasing its edits onto the snapshot is deferred. Loro cannot import an update whose dependencies predate a shallow root, and it cannot import a shallow snapshot into a non-empty document. The SDK works around the second limit by exporting from a temporary document.
4. **Policy is relay-wide flags for now:** `-compact-every` (default 1,000 entries), `-compact-age` (retention; off by default), `-max-offline` (720h). Per-document policy is deferred.
5. **Liveness rules found in testing.** A compactor with nothing to cut must say so (an empty `COMPACT_PUT`); otherwise the request blocks the document until it expires. Reports that arrive while a request is outstanding void it or mark it for a recheck. A PUT for a voided request is dropped without an error, so an honest client never halts because it lost a race.

Measured trade-off: one lagging device holds history back. In the SDK test the snapshot that keeps a lagging device's base is about 2.6 times larger than the one that evicts it. Benchmarks: `docs/research/benchmarks.md`.
