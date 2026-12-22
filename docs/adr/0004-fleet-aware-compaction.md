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
