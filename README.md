# Real-Time Sync Engine

A local-first sync engine where **the server only ever sees ciphertext** and **AI agents are scoped, auditable collaborators**.

> Status: **Phase 6 complete**: partial sync. A workspace of 10,000 documents syncs only its encrypted index and the 50 most recently updated documents; any other document is fetched when opened. The relay sees MAC-tagged ids, never names or titles. Phases 1–5 built the blind relay, end-to-end encryption, fleet-aware compaction and AI agents on forks. **Phase 7** (demo and launch) is next. See [docs/roadmap.md](docs/roadmap.md).

## Why another sync engine?

CRDT libraries (Yjs, Automerge, Loro) solve convergence. They leave out the rest: transport, storage, auth, encryption, history cleanup, and partial sync. Server-authoritative engines handle those, but they read your data. This project builds the full stack around a CRDT, and keeps the relay blind.

Four features that work together:

| Feature | What it means |
|---|---|
| **Zero-knowledge relay** | Updates are end-to-end encrypted. The relay stores and forwards opaque bytes. A dump of its database reveals no document content. |
| **Fleet-aware compaction** | The relay tracks every replica's version vector (metadata, not content) and computes a *stable frontier*. A trusted client compacts history below it and uploads an encrypted snapshot. Tombstones stop growing forever. |
| **AI agents on forks** | An agent holds a scoped, revocable capability. It can only write to a fork. A human reviews the diff, then merges or rejects it. Every change is signed and logged. An MCP server lets Claude and other agents join documents. |
| **Partial sync** | Clients subscribe to a set of documents and a recency window. They do not download the whole workspace. Filters use HMAC tags, so the relay can match them without learning what they mean. |

Every update is signed by its device and **hash-chained** into an audit log. Anyone can verify the chain without decrypting it.

None of these ideas is new on its own. secsync already relays E2E-encrypted CRDTs, and Zed DeltaDB already treats agents as collaborators. What's new is making all of them work together. See [docs/research/prior-art.md](docs/research/prior-art.md).

## Stack

| Layer | Choice |
|---|---|
| CRDT core | [Loro](https://loro.dev) (Rust, JS/WASM bindings) |
| Client SDK | TypeScript; IndexedDB (browser), SQLite (Node) |
| Relay | Go + WebSocket; SQLite append-only log |
| Crypto | libsodium: XChaCha20-Poly1305, Ed25519, X25519 |
| Auth | Ed25519-signed capability tokens |
| AI bridge | MCP server |

The reasons for each choice are in [docs/adr/](docs/adr/).

## Repository layout

```
docs/
  roadmap.md            phases and exit criteria
  spec/protocol.md      wire protocol v0.1
  threat-model.md       what the relay can and cannot learn
  adr/                  architecture decision records
  research/             benchmarks, claim verification, prior art
packages/sdk/           TypeScript client SDK (Loro, storage, outbox, tabs, relay connection)
relay/                  Go relay (WebSocket, SQLite hash-chained log, tokens, limits)
examples/notes/         two-browser demo (dev only)
bench/                  CRDT benchmarks (Yjs vs Automerge vs Loro)
```

## Develop

Needs Node ≥ 22.5 and Go ≥ 1.24.

```bash
npm install
npm test                          # SDK tests, including the client against the real Go relay
cd relay && go test ./...         # relay tests
npm run demo                      # two-browser demo: open the two printed URLs
```

## Run the baseline benchmark

```bash
cd bench
npm install
npm run bench          # 20k ops; writes results/baseline-<date>.json
npm run bench:quick    # 2k ops
npm run bench:structured  # map + rich-text workloads
```

## License

TBD.
