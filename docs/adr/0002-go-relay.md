# ADR-0002: Go WebSocket relay; the relay never runs the CRDT

- Status: Accepted
- Date: 2026-12-23

## Context

The relay authenticates clients, stores the encrypted update log, fans out updates, enforces limits, and coordinates compaction. Because it is zero-knowledge (ADR-0003), it cannot decode CRDT updates. So it does not need to share a language with the CRDT core.

## Decision

- Write the relay in **Go**, with WebSocket transport and SQLite storage (an append-only log plus snapshots).
- The relay handles framed binary messages and readable metadata only: document id, sender, sequence number, version vector, hash, signature, size. The payload stays opaque.

## Why Go

- A goroutine per connection is a simple fit for a fan-out hub.
- It produces one static binary, so deployment is easy.
- `crypto/ed25519` in the standard library covers token and signature checks.
- Fuzzing is built in (`go test -fuzz`), which suits parsing a binary protocol.

## Rejected alternatives

- **Node/Bun:** one language with the SDK, but a weaker concurrency story and runtime-dependent deployment.
- **Rust:** could embed Loro natively, but the relay must not read documents anyway, so that advantage does not apply. Rust also costs more development time.

## Consequences

- The repo has two languages: TypeScript and Go.
- The protocol must be specified precisely ([spec/protocol.md](../spec/protocol.md)), because two implementations must agree on it.
- SQLite limits the relay to a single node. A Postgres adapter is a stretch goal.
- Go is not installed on the dev machine yet; it is needed before phase 2.
