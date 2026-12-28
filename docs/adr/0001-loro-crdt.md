# ADR-0001: Use Loro as the CRDT core

- Status: Superseded by [ADR-0010](0010-own-rust-crdt.md) (2026-12-29): the WASM size dominated the demo's first load
- Date: 2026-12-23

## Context

We do not build our own CRDT. The candidates were Yjs, Automerge and Loro. Our differentiators need three things from the core:
- forks and diffs, for agents (ADR-0005);
- history trimming, for compaction (ADR-0004);
- cheap delta exchange on reconnect.

## Decision

Use **Loro** (`loro-crdt`) through its JS/WASM bindings.

## Evidence

From the [baseline benchmark](../research/benchmarks.md), at 20k keystroke edits:
- Loro matches Yjs on edit throughput: 123k vs 127k ops/s.
- Loro's reconnect deltas are 3× smaller than Yjs's and 21× smaller than Automerge's.
- Loro loads from a snapshot 6× faster than Yjs.
- Loro supports native shallow snapshots, which trim history at a frontier. Yjs has no history, so it cannot support review or diff workflows.
- Loro provides native `fork`, `checkout`, version vectors and frontiers.

## Consequences

- (+) Forks, diffs and history trimming come built in. We build policy on top of them, not mechanisms.
- (−) Loro's API is younger than Yjs's, and its ecosystem is smaller. There are fewer editor bindings.
- (−) The WASM bundle adds size in the browser.
- Mitigation: the SDK hides Loro behind a thin internal interface (`Doc`: apply, export delta, import, fork, diff). If Loro proves unstable, the fallback is Yjs, with forks built on top of it.
