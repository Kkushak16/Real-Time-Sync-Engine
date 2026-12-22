# ADR-0006: Local storage model and cross-tab sync

- Status: Accepted
- Date: 2026-12-23

## Context

Phase 1 needs local persistence that survives restarts and crashes, an outbox for the relay (phase 2), and sync between tabs of one browser. Tabs of one origin share one IndexedDB, and several tabs can write to it at the same time.

## Decision

1. **One `Storage` interface, three adapters:** memory (tests), SQLite through Node's built-in `node:sqlite` (no native dependency), and IndexedDB. One contract test suite runs against all three.
2. **A local update is persisted and queued in one atomic write** (`appendLocal`). If these were two writes, a crash between them could leave an update stored but never sent.
3. **`seq` is a per-document counter that is never reused**, even after `ack` or a restart. The relay rejects a non-increasing `seq` (protocol error `4409`).
4. **Compaction deletes only the updates the snapshot covers** (`compact(doc, snapshot, upToId)`). Without that bound, an update written by another tab between `load` and `compact` would be lost.
5. **Cross-tab sync uses BroadcastChannel `rtse:<docId>`.**
   - A tab persists its local update *first*, then announces it.
   - Other tabs import the announced update but do **not** persist it again, because storage is shared and the author already saved it.
   - A new tab sends `hello` with its version vector. Every open tab replies with the updates it is missing.
6. **Loro peer ids are random for each open replica**, and are never persisted or shared between tabs. Two tabs with the same peer id would produce conflicting op ids and corrupt the document.
7. **Messages from the channel are untrusted input.** They are shape-checked, decode errors go to `onError`, and nothing crashes.

## Consequences

- (+) Restarting or crashing loses at most the commit that was being written at that moment.
- (+) Tabs converge without a server; phase 2 builds on top of this.
- (−) The outbox is shared by every tab. In phase 2, exactly one tab must send it (leader election, e.g. Web Locks).
- (−) The "storage is shared" assumption breaks if two tabs use different Storage instances for the same doc. The `hello` catch-up keeps them convergent in memory, but each tab persists only its own edits.
- (−) `node:sqlite` needs Node ≥ 22.5.
