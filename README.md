# Real-Time Sync Engine

A local-first sync engine where **the server only ever sees ciphertext** and **AI agents are scoped, auditable collaborators**.

> Status: **all seven phases built** (protocol v0.9). The roadmap is in [docs/roadmap.md](docs/roadmap.md); measured numbers are in [docs/benchmark-report.md](docs/benchmark-report.md).

## Try it

Live demo: **https://rtse-demo.fly.dev**. Each visit creates a private, end-to-end encrypted workspace. Use **Copy invite link** to edit it together with someone else. Demo data may be deleted at any time.

To run it yourself:

```bash
docker compose up --build
```

Open the two links the `keys` service prints (one for alice, one for bob). Then:
- type in both windows;
- add notes;
- stop the relay with `docker compose stop relay`, keep typing, and start it again with `docker compose start relay`.

The relay's database holds only ciphertext. To check its hash chain, run `docker compose exec relay relay audit -db /data/relay.db`.

To let Claude propose edits, run `npm run demo` instead (it needs Node and Go). It prints a `claude --mcp-config ...` command. The agent can only write to a fork, and you accept or reject its diff in the page.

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
| CRDT core | Our own, in Rust compiled to WASM (`crdt/`, 40 KB brotli; [ADR-0010](docs/adr/0010-own-rust-crdt.md)). It replaced Loro. |
| Client SDK | TypeScript; IndexedDB (browser), SQLite (Node) |
| Relay | Go + WebSocket; SQLite append-only log |
| Crypto | XChaCha20-Poly1305 and BLAKE2b (`@noble`), Ed25519 and X25519 (WebCrypto) |
| Auth | Ed25519-signed capability tokens |
| AI bridge | MCP server |

The reasons for each choice are in [docs/adr/](docs/adr/).

## Repository layout

```
docs/
  roadmap.md            phases and exit criteria
  spec/protocol.md      wire protocol v0.9
  threat-model.md       what the relay can and cannot learn
  adr/                  architecture decision records
  research/             benchmarks, claim verification, prior art
  benchmark-report.md   every measured number in one place
crdt/                   Rust CRDT (text, list, map), compiled to WASM
packages/sdk/           TypeScript client SDK (CRDT wrapper, storage, outbox, tabs, relay, encryption, forks, workspaces)
packages/mcp/           MCP server: AI agents propose edits on forks
relay/                  Go relay (WebSocket, SQLite hash-chained log, tokens, limits, compaction, audit)
examples/notes/         notes demo (dev only; `docker compose up` or `npm run demo`)
bench/                  benchmarks: CRDT baselines, compaction, relay latency
compose.yaml            relay + demo in Docker
```

## Develop

Needs Node ≥ 22.5 and Go ≥ 1.27.

```bash
npm install
npm test                          # SDK tests, including the client against the real Go relay
cd relay && go test ./...         # relay tests
npm run demo                      # two-browser demo: open the two printed URLs
```

## Run the benchmarks

```bash
cd bench
npm install
npm run bench          # 20k ops; writes results/baseline-<date>.json
npm run bench:quick    # 2k ops
npm run bench:structured  # map + rich-text workloads
npm run bench:compaction  # what compaction saves
npm run bench:relay       # latency and catch-up against the real relay (run `npm run build` at the root first)
```

## License

TBD.
