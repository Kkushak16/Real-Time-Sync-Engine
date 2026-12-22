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

## Limits of this benchmark

- One machine, one run, text only. There are no maps, lists, or rich text yet.
- Memory use was not measured. Heap deltas in Node are too noisy without isolation.
- Re-run after any library upgrade, and add a rich-text and map workload in phase 1.
