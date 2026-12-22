# Roadmap

Week estimates assume part-time work. They are guesses, not measurements.

| # | Phase | Deliverable | Exit criteria | Weeks |
|---|---|---|---|---|
| 0 | Spec + research | Protocol spec, threat model, ADRs, CRDT baseline benchmark, claim verification | Benchmarks committed; spec and threat model reviewed; all claims in `research/claims.md` resolved | 1 |
| 1 | Local-first core | `packages/sdk`: TS SDK on Loro, IndexedDB/SQLite storage, offline queue, cross-tab sync (BroadcastChannel) | Property test: N replicas, random edits, random delivery order: all converge | 2–3 |
| 2 | Relay v1 | `relay/`: Go WebSocket relay; version-vector handshake that sends only missing deltas; rate limits, payload caps; presence channel | Two browsers edit live; after going offline, reconnect sends deltas only | 4–5 |
| 3 | Zero-knowledge | E2E encryption, per-member key wrapping, signed updates, hash-chained audit log, retention policies | Relay DB has no plaintext; audit chain verifies; tampering detected | 6–7 |
| 4 | Fleet-aware GC | Replica registry, stable frontier, client-side compaction, policy config, handling of stale replicas | Metadata-size chart, with GC vs without, over 100k edits | 8–9 |
| 5 | AI-native | Agent identity + scoped token, fork-only writes, diff/review/merge API, agent presence, MCP server | Claude edits a doc through MCP; a human accepts or rejects the live diff | 10–11 |
| 6 | Partial sync | Document collections, HMAC-tagged subscriptions, recency windows | A 10k-doc workspace syncs only a 50-doc window; convergence holds | 12 |
| 7 | Demo + launch | Collaborative notes/whiteboard demo, chaos tests, benchmark report, docs | Public demo; `docker compose up` works | 13–14 |

**Stretch:** WebRTC LAN mode, Postgres multi-node relay, key rotation when a member is removed.

## Phase 0 checklist

- [x] Repo scaffold
- [x] CRDT baseline benchmark ([research/benchmarks.md](research/benchmarks.md))
- [x] ADRs 0001–0005
- [x] Protocol spec draft
- [x] Threat model draft
- [x] Resolve unverified claims ([research/claims.md](research/claims.md)): 4 verified, 2 corrected, 4 dropped
- [x] Prior-art review ([research/prior-art.md](research/prior-art.md))
- [x] Review spec + threat model; freeze v0.1 (added rollback protection)

**Phase 0 complete: 2026-12-23.**

## Phase 1 checklist

- [x] `packages/sdk` scaffold (TypeScript, Vitest, fast-check)
- [x] `CrdtDoc` wrapper over Loro (ADR-0001 mitigation)
- [x] Storage adapters: memory, SQLite (`node:sqlite`), IndexedDB, with one shared contract suite
- [x] Offline queue with persistent, never-reused `seq`
- [x] Cross-tab sync via BroadcastChannel, with `hello` catch-up for late tabs
- [x] Convergence property tests (2–5 replicas, random syncs, random order + duplicates; 200 runs each)
- [x] Rich-text + map benchmark workload ([research/benchmarks.md](research/benchmarks.md))
- [x] CI (GitHub Actions: typecheck, test, build)
- [x] ADR-0006: local storage and cross-tab model

**Phase 1 complete: 2026-12-23.** 36 tests passing.

## Phase 2 checklist

- [x] Go 1.27.5 (portable, `D:\go`); `relay/` module
- [x] Frame codec (type + length + canonical CBOR); shared vectors: Go and TS byte-identical ([spec/vectors.json](spec/vectors.json))
- [x] HELLO / CHALLENGE / HELLO_ACK / WELCOME with Ed25519 capability tokens
- [x] SUBSCRIBE / SYNC (split, `head_pos`, `done`) / UPDATE / ACK / BROADCAST with `pos` and the hash chain
- [x] SQLite log on the relay (pure Go), idempotent retransmits
- [x] Limits: frame size, update rate, subscriptions, send queue, handshake timeout
- [x] Presence fan-out
- [x] SDK `RelayConnection`: chain verification, rollback detection, outbox flush with window, reconnect backoff, leader tab via Web Locks
- [x] Go fuzz test for frames/bodies/tokens (4.4M execs, no crash)
- [x] Two-browser demo (`npm run demo`), checked in Chrome; reconnect sends deltas only (integration test)
- [x] Spec v0.2, threat model v0.2, ADR-0007

**Phase 2 complete: 2026-12-23.** Go: 25 tests. TS: 62 tests, including 9 against the real Go relay.

## Phase 3 checklist

- [ ] Read the secsync and any-sync key-management designs (prior-art follow-ups)
- [ ] Document keys: random 256-bit, wrapped per member (X25519 `crypto_box_seal`)
- [ ] Encrypt `ct` (XChaCha20-Poly1305, AD = doc ‖ device ‖ seq); encrypt presence
- [ ] Sign envelopes (Ed25519); relay and clients verify
- [ ] Key rotation on member removal
- [ ] Key backup / recovery design (threat model T12)
- [ ] Audit-chain verifier that needs no keys
- [ ] Retention policies
- [ ] Test: relay DB dump contains no plaintext
