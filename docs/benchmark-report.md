# Benchmark report

Every measured number in this project, in one place. The details and the method for each table are in [research/benchmarks.md](research/benchmarks.md). The raw output is in [`bench/results/`](../bench/results/).

All runs: one Windows 11 laptop, Node v24.15.0, Go 1.27.5, one run per workload unless noted. Treat them as orders of magnitude, not as guarantees.

## 1. Choosing the CRDT (phase 0–1)

20,000 keystroke-sized edits on one text field (seed 42), then 1,000 offline edits on each of two replicas.

| Metric | Yjs | Automerge | Loro |
|---|---:|---:|---:|
| Local edits/sec | 127,065 | 11,083 | 123,001 |
| Cold load from snapshot (ms) | 29.0 | 106.6 | **4.8** |
| Reconnect delta (bytes) | 29,377 | 207,468 | **9,907** |

Loro is as fast as Yjs, sends reconnect deltas 3× smaller and loads 6× faster. It also leads on rich text, and it sends the smallest deltas on maps too ([research/benchmarks.md](research/benchmarks.md#structured-workloads-phase-1-2026-12-23-10k-ops)). That is why we chose it ([ADR-0001](adr/0001-loro-crdt.md)).

## 2. Fleet-aware compaction (phase 4)

What a new device downloads and how long it takes to open (median of 5), after 100,000 edits:

| Workload | Whole log | Shallow snapshot | Smaller by |
|---|---:|---:|---:|
| Rich text | 9.5 MB, 1,192 ms | 470 KB, 3.8 ms | 20× |
| Map (1,000 keys) | 9.2 MB, 1,179 ms | 2.7 KB, 0.2 ms | 3,400× |

If one replica stops halfway, the snapshot must keep everything after that point, which costs about half the savings. `-max-offline` limits how long a silent replica can hold compaction back.

## 3. End to end through the relay (phase 7)

`npm run bench:relay` (`bench/relay.mjs`): the SDK against the real Go relay over loopback, with encryption, signatures and hash-chain checks on. Results: `bench/results/relay-2026-12-24.json`.

| Measure | Result |
|---|---:|
| Keystroke on device A to text on device B, p50 / p95 / p99 (500 edits) | 15 / 49 / 94 ms |
| New device opens a document with 1,000 updates: no compaction | 1,908 ms |
| The same with compaction (every 200 entries) | **34 ms** (56× faster) |
| New device opens a 10,000-document workspace: index + 50-document window, all synced | 547 ms |

- **Latency** includes encryption, signing, the relay's signature and chain checks, and a SQLite write, all on one machine. The bench polls every 1 ms, and Windows timers are coarse (often 15 ms). So these numbers are an upper bound, not the protocol's own cost. Over a real network, add the round trip.
- **Catch-up** is where compaction pays: the new device downloads one snapshot instead of verifying and decrypting 1,000 entries.
- **Partial sync:** a new device is usable in about half a second, however many documents the workspace holds beyond its window. The 10,000-entry index is the largest single download.
- The relay limits each connection to 50 updates/s, with bursts of up to 1,000. The latency test pauses to stay under that, so throughput is not measured here.

## 4. Correctness under failure (phase 7)

These are not speed numbers, but they matter more:

- **Chaos test** (`relay.test.ts`, "chaos"):
  - Setup: three devices plus one that keeps leaving and coming back. The relay crashes and restarts at random, and compaction runs every 20 entries.
  - It checks that every replica converges and that the relay's log passes `relay audit`.
  - Before protocol v0.7, about 1 run in 15–40 ended with an honest device wrongly evicted. After the three fixes, it passed 150 runs in a row.
- **Phase 6 exit test:** a 10,000-document workspace syncs only its 50-document window, converges, and leaves no names or titles in the relay's database.

## 5. Public demo connect time (protocol v0.8)

The live demo (https://rtse-demo.fly.dev, Fly region `sin`), measured from India in a fresh browser context each run. The clock starts when the token request finishes; that removes the noise of the 815 KB WASM download.

| Measure | v0.7 | v0.8 |
|---|---:|---:|
| Invitee sees the shared note's text (3 runs) | 594 / 514 / 714 ms | **404 / 401 / 449 ms** |
| Status turns online | 422 / 420 / 444 ms | 350–370 ms |

- **What changed:** the relay sends its challenge on connect, and the client subscribes right after `HELLO_ACK`. That is two fewer round trips of ~80 ms each, so the median falls by about 190 ms.
- **Tried, and gave no gain:** preloading the WASM in parallel with the JS. The link is bandwidth-bound, so the JS just finishes later (1530 / 1457 ms against a 1465 ms median to online). Reverted.
- **Cold first visit, whole page:** about 1.45 s to online, of which ~450 ms is the WASM download.

## 6. Public demo cold load: asynchronous WASM

Same setup as §5, timed from navigation start in a fresh browser context. Probe: `bench/demo-load.js`. The first run after a deploy or an idle period is dropped, because it includes the Fly machine starting.

| Measure | Before (sync XHR) | After (async) |
|---|---:|---:|
| Longest main-thread task | 534 / 535 ms | **0** (no task over 50 ms) |
| WASM downloaded until the token request starts | 61 / 70 ms | 42 / 40 ms |
| Status turns online | 1448 / 1497 ms | 1380 / 1424 ms |

- **What changed:** Vite resolved `loro-crdt` to its `browser` build, which downloads and compiles the 2.5 MB WASM with a synchronous XHR and freezes the page for half a second. The demo now aliases it to the `bundler` build, which `vite-plugin-wasm` loads with `instantiateStreaming`.
- **Gain:** the page no longer freezes while loading. Time to online improves by about 70 ms, which is within the noise of 2 runs each. The download is still bandwidth-bound.
- **Tried, and gave no gain:** `wasm-opt -Oz` on the Loro WASM. Raw size fell by 0.25 % and the brotli size grew by 372 bytes, because Loro already ships it optimized.

## 7. Our own Rust CRDT replaces Loro (protocol v0.9)

The Loro WASM was about 95% of the demo's first-visit bytes, so we replaced it with our own CRDT in Rust (ADR-0010).

| Demo production build (brotli) | Loro | rtse-crdt |
|---|---:|---:|
| CRDT WASM | 815 KB | 40.5 KB |
| WASM + JS bundle | about 870 KB | 68 KB |

Live on https://rtse-demo.fly.dev (2026-12-29, brotli bytes on the wire for a first visit: HTML, JS and WASM): **860,886 B before, 70,506 B after**, 12.2× less. Measured with curl, before and after the deploy.

**CRDT benchmark** (`node bench/crdt-baseline.mjs`, 20,000 single-character edits at random positions, results in `bench/results/baseline-2026-12-28.json`):

| | Loro | rtse-crdt |
|---|---:|---:|
| Edits | 107 ms | 148 ms |
| Load from snapshot | 4.7 ms | 28 ms |
| Snapshot | 122,701 B | 204,190 B |
| Reconnect delta | 9,907 B | 21,191 B |
| Shallow snapshot | 40,490 B | 236,139 B |

- **How we got there:** the first version stored each text in one flat array and replayed buffered changes in O(n²). It took 2,051 ms for the edits and 3,992 ms to load. Storing items in chunks of at most 128, and replaying in one sorted pass, brought these to 148 ms and 28 ms. The `rc2` encoding (peer and name tables, merged change chains) cut the snapshot from 487 KB to 204 KB.
- **Cost:** updates and snapshots are about 2× Loro's size, and shallow snapshots about 6×. The shallow base keeps every item's origins, so an edit made before the root still merges exactly. Columnar encoding is the next lever.
- **Correctness:** 111/111 SDK tests and 4/4 MCP tests pass, including the convergence property tests and the relay chaos test. A two-browser production build test against a local relay converged, and reloading restored the text from IndexedDB.

## 8. Live connect time with rtse-crdt: socket in parallel with the token

The live demo after the rtse-crdt deploy, 3 cold runs each in a fresh browser context, probe in `bench/demo-load.js` plus a WebSocket timer. "Connect phase" runs from the token request starting to the status turning online, which removes the page-load noise.

| Measure | Before (`d77cf87`..`1d04aed`) | After (`44827fb`) |
|---|---:|---:|
| Connect phase | 657 / 478 / 521 ms (median 521) | 381 / 376 / 457 ms (**median 381**) |
| Status turns online | 1408 / 1278 / 1250 ms | 1312 / 1187 / 1376 ms |
| WebSocket open after creation | 268–280 ms | 260–305 ms |

- **Found:** the CRDT WASM now loads in about 134 ms (it was about 450 ms with Loro), yet time to online stayed near 1.3 s. The WebSocket handshake (TCP, TLS and upgrade, about 270 ms) waited for the token request (about 100 ms), which only HELLO needs.
- **What changed:** `RelayOptions.token` may be a promise. The socket opens at once, and HELLO waits for the token in the frame queue, so it still goes before the answer to the CHALLENGE.
- **Gain:** the connect phase is 140 ms faster at the median. Time to online did not change measurably, because the page load before it varies by about 170 ms (the WASM finished between 685 and 852 ms).
- **Tried, and kept out:** the `cbor-x/index-no-eval` build, to silence the console's CSP issue about `eval`. cbor-x only probes `new Function`, the CSP blocks the probe, and it falls back to its plain decoder, so the issue is harmless. That build is CommonJS and can't be tree-shaken: +3.4 KB gzip of JS (32.06 → 35.49 KB). Reverted.

## 9. Live: the relay socket opens before the CRDT WASM loads

Same probe and conditions as §8, 3 cold runs.

| Measure | Socket after the token (`44827fb`) | Socket before the WASM (`66a4374`) |
|---|---:|---:|
| Status turns online | 1312 / 1187 / 1376 ms (median 1312) | **1019 / 1039 / 964 ms (median 1019)** |
| WebSocket created | 840–959 ms | 559–579 ms (with the WASM request) |
| WebSocket open | 1101–1259 ms | 836–924 ms |
| Sockets per page | 1 | 1 |

- **What changed:** the SDK loads its WASM with a top-level await, so no demo code ran before it finished. A new import-free module, `preconnect.ts`, runs first in the bundle and opens the socket. It buffers early frames, and `RelayOptions.socket` adopts the socket, replaying the buffered CHALLENGE behind HELLO.
- **Gain:** median time to online fell by 293 ms (22%). The slowest new run is faster than the fastest old one. The socket is now open before the token arrives, so the token request (about 100 ms, then one round trip for HELLO) is the critical path.
- **Cost:** 0.3 KB gzip of JS. A tab that does not win the leader lock holds an idle socket until the relay's 10 s handshake timeout closes it.

## 10. Live: the token request starts before the CRDT WASM loads

Same probe and conditions as §8 and §9, 3 cold runs.

| Measure | Socket first (`66a4374`) | Socket and token first (`0f3fede`) |
|---|---:|---:|
| Status turns online | 1019 / 1039 / 964 ms (median 1019) | **945 / 951 / 879 ms (median 945)** |
| Token request | 777–1047 ms, after the WASM | 553–742 ms, alongside the WASM (527–741 ms) |
| WebSocket open | 836–924 ms | 794–857 ms |

- **What changed:** `examples/notes/boot.ts`, imported first by `main.ts`, reads the URL fragment, loads the device key from IndexedDB, opens the socket and starts the token request. It imports nothing that waits on the WASM, so all of this runs before the SDK's top-level await.
- **Gain:** median time to online fell by 74 ms. The two ranges don't overlap. Since v0.7's first live measurement (1.45 s), first-visit time to online has fallen by about 0.5 s.
- **Now the critical path:** the WebSocket handshake (about 270 ms from the first line of JS), then one round trip for HELLO. The token now returns before the socket opens.
- **Cost:** 0.1 KB gzip of JS.

## What is not measured

- Memory use. Heap figures in Node are too noisy without isolation.
- Many devices on one document (fan-out), and many documents on one relay.
- Real networks: packet loss, high latency, mobile devices.
