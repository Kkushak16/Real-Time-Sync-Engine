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

- [x] Read the secsync and any-sync key designs (credited in ADR-0008)
- [x] Document keys by epoch (`Keyring`); shared by sealed box over X25519 (WebCrypto), not libsodium
- [x] Encrypt `ct` (XChaCha20-Poly1305, AD = doc, device, seq, epoch; synthetic nonce keeps retransmits idempotent); encrypt presence
- [x] Sign envelopes (Ed25519, domain-separated); relay and clients verify; shared Go/TS vector
- [x] Client fork detection: `prev_hash` checked against stored chain hashes
- [x] Key rotation (`rotate`, kind `key` until shared, then resume): integration test
- [x] Key backup / recovery: recovery key from a written-down secret (threat model T12)
- [x] Audit verifier that needs no keys: `relay audit`
- [x] Retention policies: designed (ADR-0008); built with phase 4 snapshots
- [x] Test: relay DB contains no plaintext (integration test and browser demo)
- [x] Spec v0.3, threat model v0.3, ADR-0008

## Phase 4 checklist

- [x] Safe version per replica (document version, held back by queued updates); clients `REPORT` it, the relay stores it opaquely
- [x] `COMPACT_REQ` / `COMPACT_PUT`: the compactor roots a Loro shallow snapshot at the fleet minimum; encrypted, signed record
- [x] Relay prunes envelope bytes up to `upto`; keeps hashes so the chain and `relay audit` still verify; retransmits still recognised
- [x] Clients with history check a snapshot against their own state (threat model T10); new devices start from it
- [x] Stale replicas: evicted after `-max-offline`; the client halts with `evicted` and keeps its edits
- [x] `prev_pos` in the envelope: exact fork check, also enforced by the relay
- [x] Retention: `-compact-age` triggers compaction on age
- [x] Measured with and without compaction at 10k and 100k edits ([research/benchmarks.md](research/benchmarks.md))
- [x] Spec v0.4, threat model v0.4, ADR-0004 implementation notes

## Phase 5 checklist

- [x] Agent identity: `kind: "agent"` tokens; the relay never grants them `write:main` (ADR-0005)
- [x] Forks as ordinary documents (`<doc>~<name>`): own log, chain, encryption, compaction, audit
- [x] `PROPOSE` / `PROPOSAL` / `RESOLVE` (0x40–0x42); encrypted title, summary and base
- [x] SDK: `openFork`, `previewMerge` (live three-way result + Loro diff), `Replica.merge`, `RelayConnection.propose/resolve/pin`
- [x] Agent presence: the relay labels presence with the sender's kind
- [x] Forks pin their base against compaction until the verdict (mutation-tested)
- [x] MCP server (`packages/mcp`): `read_document`, `propose_edit`, `list_proposals`, `wait_for_review`
- [x] Review panel in the notes demo: live diff, Accept / Reject
- [x] Exit test: a real Claude proposed through MCP; a human accepted the live diff in the browser
- [x] Spec v0.5, threat model v0.5, ADR-0005 implementation notes

## Phase 6 checklist

- [x] Document collections: a workspace index of documents a member can see (`Workspace`, encrypted index doc)
- [x] Subscriptions by collection, with HMAC-tagged ids so the relay doesn't learn titles or structure (`docTag`, `w/*` grants)
- [x] Recency windows: sync only the N most recent documents; fetch others on demand
- [x] `SUBSCRIBE` shape for collections and windows: unchanged; a window is ordinary subscriptions (ADR-0009)
- [x] Exit test: a 10k-document workspace syncs only a 50-document window; convergence holds (`relay.test.ts`, "partial sync")

## Phase 7 checklist

- [x] Notes demo on partial sync: note list from the encrypted index, new notes, per-note presence and proposals
- [x] `docker compose up` runs the relay, a one-shot key setup and the demo; checked in two browsers, across a relay restart, and with `relay audit`
- [x] Chaos test: relay crashes mid-stream, a device leaves and returns, compaction every 20 entries; all replicas converge and the log audits. It found three compaction bugs, all fixed (protocol v0.7)
- [x] Relay benchmark (`bench/relay.mjs`) and [benchmark report](benchmark-report.md)
- [x] Docs: README quick start, spec v0.7
- [x] Public demo: https://rtse-demo.fly.dev (one Fly machine; each visitor gets their own workspace, see deploy/README.md)
