# ADR-0007: Relay protocol decisions made while building phase 2

- Status: Accepted
- Date: 2026-12-23

## Context

Implementing spec v0.1 in two languages surfaced places where the spec was ambiguous, or would have failed in practice. This ADR records why the protocol changed. The full diff is in the [v0.2 changelog](../spec/protocol.md#changelog).

## Decisions

1. **Hash the envelope bytes as sent.** Re-encoding an envelope to hash it would require Go and TypeScript to agree byte for byte on CBOR forever. Carrying the envelope as a byte string, and hashing exactly those bytes, removes that coupling. (Both sides also encode canonically; the shared vectors prove it.)
2. **seq is unique, not ordered.** v0.1 required a strictly increasing `seq`. The client sends up to 64 updates in flight. If update *k* is rate-limited and *k+1* is accepted, *k* could never be stored under v0.1, and the edit would be stuck in the outbox forever. CRDT updates commute, so arrival order carries no meaning. Uniqueness per (doc, device) is enough to catch replays and conflicting content.
3. **Idempotent retransmits by content.** After a reconnect, the client rebuilds an unacknowledged envelope with a fresh `prev_hash`/`vv`. The relay treats the same `(doc, device, seq)` with the same `ct` as a duplicate: it re-ACKs, does not store it twice and does not broadcast it twice.
4. **Order through one lock per document.** Appending and queueing every frame for a document under one lock guarantees each connection sees log order. That makes the client's incremental chain check (§6.2) possible without buffering or reordering.
5. **Slow consumers are dropped, not waited on.** Each connection's send queue is bounded (1,024 frames). When it is full, the relay closes the connection rather than block the document lock. The client resyncs from its cursor on reconnect, which costs only the missed entries.
6. **One leader tab per device (Web Locks).** Tabs share an outbox (ADR-0006). Only the tab holding `navigator.locks` lock `rtse:relay` connects. The others receive relay updates over BroadcastChannel, because `applyRemote` re-announces them.
7. **Pure-Go SQLite (`modernc.org/sqlite`)** instead of the cgo driver, so the relay builds with no C compiler on Windows and in CI.

## Consequences

- (+) The client verifies every entry it receives. A relay that tampers with, reorders, skips or rewinds history is detected (tests: `relay-chain.test.ts`, `relay.test.ts`).
- (+) Offline backlogs flush safely even when rate-limited.
- (−) Out-of-order seqs weaken "detect withheld updates by seq gaps" (threat model T4). A gap may only mean "not arrived yet", so detection becomes eventual.
- (−) `doc` ids are readable strings. Apps must use random ids if titles are sensitive.
