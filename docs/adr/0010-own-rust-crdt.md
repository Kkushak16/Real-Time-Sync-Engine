# ADR-0010: Replace Loro with our own Rust CRDT

- Status: Accepted
- Date: 2026-12-29
- Supersedes: ADR-0001

## Context

ADR-0001 chose Loro and accepted that "the WASM bundle adds size in the browser". On the public demo that cost turned out to dominate a first visit: the Loro WASM is 815 KB brotli (2.46 MB raw), about 95% of the page's bytes, and about 450 ms of a 1.45 s cold load. That download is limited by the network, not by the code: preloading it and running `wasm-opt` both gave nothing (benchmark report §5, §6).

The SDK only uses a small part of Loro: text, a list, maps, version vectors, update export and import, snapshots, shallow snapshots for compaction, forks, and change events. The `CrdtDoc` seam from ADR-0001 already kept sync, storage and transport code away from Loro itself.

## Decision

Write our own CRDT in Rust (`crdt/`), compile it to WASM, and call it through a small TypeScript wrapper (`packages/sdk/src/crdt.ts`).

- **Text and lists:** YATA, the algorithm Yjs uses. Items are runs of units from one peer, kept in chunks of at most 128 with an id index. Text is indexed in UTF-16 code units, the index JS strings use.
- **Maps:** each key is a last-writer-wins register, ordered by (Lamport time, peer).
- **Changes:** ops are grouped into changes that carry their dependencies (frontiers). Import is idempotent and buffers a change until its dependencies arrive.
- **Shallow snapshots:** the state at the root (every item, tombstones included, with its origins), plus the changes after it.
- **Binary format `rc2`:** varints, plus a table of peers and a table of container names. On export, a chain of one peer's changes becomes a single change, and consecutive inserts join one run.
- **Interface:** raw `extern "C"` exports, with no wasm-bindgen. The `.wasm` file is committed, so the SDK, the demo and the Docker image build without a Rust toolchain. `crdt/build.sh` rebuilds it.

## Evidence

**First load** (demo production build, brotli):

| | Loro | rtse-crdt |
|---|---:|---:|
| WASM | 815 KB | 40 KB |
| JS + WASM | about 870 KB | 68 KB |

**CRDT benchmark** (`bench/crdt-baseline.mjs`, 20,000 single-character edits at random positions):

| | Loro | rtse-crdt |
|---|---:|---:|
| Edits | 107–216 ms | 146–247 ms |
| Load from snapshot | 5–10 ms | 26–60 ms |
| Snapshot | 123 KB | 204 KB |
| Reconnect delta (2 × 1,000 offline edits) | 9.9 KB | 21.2 KB |
| Shallow snapshot at the head | 40 KB | 236 KB |

All 111 SDK tests and 4 MCP tests pass, including convergence property tests, the relay chaos test and the partial-sync exit test.

## Consequences

- (+) The demo's first visit downloads about 13× fewer bytes.
- (+) A shallow replica still merges an edit made before the root exactly as a full-history replica does, because the base keeps every item's origins. Loro could not place such an edit. So a device left out of the root, or one that edited offline before its first sync, rebuilds on the snapshot and its queued edits still merge, instead of halting as `evicted` (spec §11).
- (−) Edits are about the same speed as Loro, and snapshot load is 3–6× slower; both stay under a tenth of a second on this workload. Updates and snapshots are about 2× larger. Shallow snapshots are about 6× larger: the base keeps tombstones and origins, and Loro's columnar encoding is denser.
- (−) Documents written with Loro cannot be read. The format change is protocol v0.9.
- (−) It is our code to maintain. Rich text, trees, `checkout` and minimal multi-hunk diffs are not implemented. `Text.update` replaces the text with one splice (it keeps the common prefix and suffix).
- Things to improve next, measured with the same benchmark: delta-encode ids and add columnar encoding (size), and encode the materialised state in snapshots so load does not replay every change.
