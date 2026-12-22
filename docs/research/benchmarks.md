# CRDT baseline benchmark

Source: [`bench/crdt-baseline.mjs`](../../bench/crdt-baseline.mjs). Raw output: [`bench/results/`](../../bench/results/).

## Workload

- 20,000 single-character edits on one text field: about 80% inserts and 20% deletes, at random positions. One commit per edit, like keystrokes.
- The trace is deterministic (seed 42), so every library gets the identical edit sequence.
- Reconnect test: two replicas load the final snapshot, go offline, and each make 1,000 edits. Then they swap only the deltas since their shared version, and convergence is asserted.
- Environment: Node v24.15.0, Windows 11. Versions: yjs ^13.6, @automerge/automerge ^3, loro-crdt ^1.

## Results (2026-12-22, 20k ops)

| Metric | Yjs | Automerge | Loro |
|---|---:|---:|---:|
| Local edits/sec | 127,065 | 11,083 | 123,001 |
| Snapshot bytes | 147,057 | 83,037 | 122,701 |
| Overhead vs plain text | 12.1× | 6.8× | 10.1× |
| Cold load from snapshot (ms) | 29.0 | 106.6 | **4.8** |
| Reconnect delta bytes (2×1k offline edits) | 29,377 | 207,468 | **9,907** |
| Full-state exchange bytes (for comparison) | 308,737 | 178,255 | 268,837 |
| Shallow snapshot (history trimmed) | n/a | n/a | **40,490** |
| Converged | ✓ | ✓ | ✓ |

## Reading the results

- **Loro matches Yjs on edit speed.** Its reconnect deltas are 3× smaller and it loads 6× faster. Reconnect cost is what phase 2 optimizes, so this metric matters most.
- **Automerge stores the smallest snapshots.** But in this test, its `saveSince` delta was *larger* than a full `save`: the delta format is not compressed column-wise. It was also about 11× slower on keystroke-sized commits. Batching edits would narrow that gap, but this workload is keystroke-shaped on purpose.
- **Loro's shallow snapshot is 3× smaller than its full snapshot.** That gap is the room fleet-aware GC (phase 4) can reclaim. Yjs garbage-collects deleted content, but it has no history to trim. Trimming history is also what we need for forks and diffs.
- Decision: **Loro** ([ADR-0001](../adr/0001-loro-crdt.md)).

## Structured workloads (phase 1, 2026-12-23, 10k ops)

Source: [`bench/structured-baseline.mjs`](../../bench/structured-baseline.mjs).
- **Map:** set random keys in a 1,000-key space, with ~10% deletes.
- **Rich text:** 70% typing, 10% deletes, 20% bold marks over random ranges.
- In both, two replicas then make 500 offline edits each, and convergence is asserted.

| Workload | Metric | Yjs | Automerge | Loro |
|---|---|---:|---:|---:|
| Map | Edits/sec | **153,949** | 2,242 | 123,279 |
| Map | Snapshot bytes | **54,465** | 59,340 | 86,291 |
| Map | Load (ms) | 22.2 | 73.2 | **7.8** |
| Map | Reconnect delta bytes | 10,054 | 107,916 | **8,922** |
| Rich text | Edits/sec | 26,550 | 6,614 | **137,646** |
| Rich text | Snapshot bytes | 63,052 | 56,091 | **49,078** |
| Rich text | Load (ms) | 9.3 | 46.9 | **0.3** |
| Rich text | Reconnect delta bytes | 11,151 | 104,594 | **3,814** |

- **Rich text:** Loro leads every metric. Yjs slows to 27k edits/s once formatting is mixed in.
- **Map:** Loro's snapshot is the **largest**, 58% bigger than Yjs's. That is the cost of keeping history for overwritten keys, which Yjs discards. Fleet-aware compaction answers it: a shallow snapshot of the map is 2.5 KB (see Compaction below).
- Loro still sends the smallest reconnect deltas and loads fastest on both workloads.
- ADR-0001 stands.

## Compaction (phase 4)

`npm run bench:compaction` in `bench/` (`node compaction.mjs --ops N`). It measures what a new device downloads and how long it takes to open it (median of 5 runs of import plus `toJSON`). Same workloads and seed as above, one update per commit:

- **log:** every update. This is what the relay stores without compaction.
- **snapshot:** a full Loro snapshot, history kept.
- **shallow:** a shallow snapshot at the latest version: every replica is caught up.
- **lagging:** a shallow snapshot rooted where one replica stopped, halfway through. That replica holds history back.

| Workload | Form | 10k edits: bytes | ms | 100k edits: bytes | ms |
|---|---|---:|---:|---:|---:|
| Rich text | log | 935,807 | 107.3 | 9,523,387 | 1,192.2 |
| Rich text | snapshot | 102,771 | 0.9 | 1,154,490 | 6.0 |
| Rich text | shallow | **45,245** | 1.0 | **470,056** | 3.8 |
| Rich text | lagging | 97,479 | 1.0 | 1,056,112 | 6.7 |
| Map | log | 904,096 | 69.8 | 9,211,013 | 1,179.0 |
| Map | snapshot | 62,941 | 0.2 | 604,711 | 1.4 |
| Map | shallow | **2,503** | 0.1 | **2,716** | 0.2 |
| Map | lagging | 35,667 | 0.2 | 306,683 | 1.0 |

- **At 100k edits, compaction cuts what a new device downloads by 20× for text and 3,400× for the map.** Opening it goes from about 1.2 s to under 4 ms.
- **Map:** the shallow snapshot stays near 2.7 KB however long the history grows: it holds only the 1,000 live keys. This answers the phase 0 finding that Loro's map snapshot was the largest of the three libraries.
- **Text:** the shallow snapshot still grows with the document, because deleted characters stay in the live text sequence.
- **A lagging replica costs about half the savings**, because the snapshot must keep everything after its base. This is the trade-off `-max-offline` controls (ADR-0004).
- These are plaintext Loro bytes. The relay's log also stores an envelope per entry (about 200 bytes: signature, nonce, version vector, hashes), so the uncompacted log is larger than shown.
- Results: `bench/results/compaction-10000-2026-12-22.json` and `compaction-100000-2026-12-22.json`.

## Limits of this benchmark

- One machine, one run per workload.
- Memory use was not measured. Heap deltas in Node are too noisy without isolation.
- Re-run after any library upgrade.
