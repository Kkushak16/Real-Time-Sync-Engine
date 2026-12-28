// Phase 0 baseline benchmark: Yjs vs Automerge vs Loro on the same text workload.
// Usage: node crdt-baseline.mjs [--ops 20000] [--offline 1000] [--seed 42]
// Writes results/baseline-<date>.json and prints a table.
import * as Y from "yjs";
import * as A from "@automerge/automerge";
import { LoroDoc } from "loro-crdt";
import { Doc as RtseDoc } from "../packages/sdk/dist/crdt.js"; // run `npm run build` in packages/sdk first
import { writeFileSync, mkdirSync } from "node:fs";
import { performance } from "node:perf_hooks";
import assert from "node:assert/strict";

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? Number(process.argv[i + 1]) : dflt;
};
const OPS = arg("ops", 20000);
const OFFLINE = arg("offline", 1000);
const SEED = arg("seed", 42);

// Deterministic PRNG (mulberry32) so every library gets the identical edit trace.
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Trace: ~80% single-char inserts, ~20% single-char deletes, random positions (keystroke-like).
function makeTrace(n, seed, startLen = 0) {
  const r = rng(seed);
  const trace = [];
  let len = startLen;
  for (let i = 0; i < n; i++) {
    if (len > 0 && r() < 0.2) {
      trace.push({ del: Math.floor(r() * len) });
      len--;
    } else {
      trace.push({ ins: Math.floor(r() * (len + 1)), ch: String.fromCharCode(97 + Math.floor(r() * 26)) });
      len++;
    }
  }
  return trace;
}

// Each adapter: new doc, apply one op (one commit per op), text, snapshot, load, version, delta since version, merge.
const adapters = {
  yjs: {
    create(id) { const d = new Y.Doc(); d.clientID = id; return d; },
    apply(d, op) { const t = d.getText("t"); op.ch ? t.insert(op.ins, op.ch) : t.delete(op.del, 1); return d; },
    text: (d) => d.getText("t").toString(),
    snapshot: (d) => Y.encodeStateAsUpdate(d),
    load(bytes, id = 9) { const d = new Y.Doc(); d.clientID = id; Y.applyUpdate(d, bytes); return d; },
    version: (d) => Y.encodeStateVector(d),
    deltaSince: (d, v) => Y.encodeStateAsUpdate(d, v),
    merge(d, bytes) { Y.applyUpdate(d, bytes); return d; },
  },
  automerge: {
    create(id) { return A.from({ t: "" }, { actor: id.toString(16).padStart(8, "0") }); },
    apply(d, op) { return A.change(d, (x) => op.ch ? A.splice(x, ["t"], op.ins, 0, op.ch) : A.splice(x, ["t"], op.del, 1)); },
    text: (d) => d.t.toString(),
    snapshot: (d) => A.save(d),
    load: (bytes, id = 9) => A.load(bytes, { actor: id.toString(16).padStart(8, "0") }),
    version: (d) => A.getHeads(d),
    deltaSince: (d, v) => A.saveSince(d, v),
    merge: (d, bytes) => A.loadIncremental(d, bytes),
  },
  loro: {
    create(id) { const d = new LoroDoc(); d.setPeerId(BigInt(id)); return d; },
    apply(d, op) { const t = d.getText("t"); op.ch ? t.insert(op.ins, op.ch) : t.delete(op.del, 1); d.commit(); return d; },
    text: (d) => d.getText("t").toString(),
    snapshot: (d) => d.export({ mode: "snapshot" }),
    load(bytes, id = 9) { const d = new LoroDoc(); d.setPeerId(BigInt(id)); d.import(bytes); return d; },
    version: (d) => d.oplogVersion(),
    deltaSince: (d, v) => d.export({ mode: "update", from: v }),
    merge(d, bytes) { d.import(bytes); return d; },
    // GC baseline for phase 4: history trimmed to current frontier.
    shallow: (d) => d.export({ mode: "shallow-snapshot", frontiers: d.oplogFrontiers() }),
  },
  // Our own CRDT (crdt/, ADR-0010), through the SDK's JS wrapper.
  rtse: {
    create(id) { const d = new RtseDoc(); d.setPeerId(BigInt(id)); return d; },
    apply(d, op) { const t = d.getText("t"); op.ch ? t.insert(op.ins, op.ch) : t.delete(op.del, 1); d.commit(); return d; },
    text: (d) => d.getText("t").toString(),
    snapshot: (d) => d.snapshot(),
    load(bytes, id = 9) { const d = new RtseDoc(); d.setPeerId(BigInt(id)); d.import(bytes); return d; },
    version: (d) => d.version(),
    deltaSince: (d, v) => d.exportFrom(v),
    merge(d, bytes) { d.import(bytes); return d; },
    shallow: (d) => d.shallowSnapshot(d.version()),
  },
};

function run(name, ad) {
  const trace = makeTrace(OPS, SEED);
  const out = { library: name };

  // 1. Local edit throughput.
  let d = ad.create(1);
  let t0 = performance.now();
  for (const op of trace) d = ad.apply(d, op);
  out.editMs = +(performance.now() - t0).toFixed(1);
  out.opsPerSec = Math.round(OPS / (out.editMs / 1000));
  const text = ad.text(d);

  // 2. Snapshot size + cold load.
  const snap = ad.snapshot(d);
  out.snapshotBytes = snap.byteLength;
  out.textBytes = Buffer.byteLength(text);
  out.overheadX = +(snap.byteLength / Math.max(1, out.textBytes)).toFixed(2);
  t0 = performance.now();
  const loaded = ad.load(snap);
  out.loadMs = +(performance.now() - t0).toFixed(1);
  assert.equal(ad.text(loaded), text, `${name}: load roundtrip mismatch`);

  // 3. Reconnect: two replicas go offline, each makes OFFLINE edits, then swap deltas.
  // Both replicas start from the snapshot with distinct actor ids.
  let a = ad.load(snap, 3), b = ad.load(snap, 4);
  const va = ad.version(a), vb = ad.version(b);
  // Offline traces start from the shared text length so every position is valid.
  for (const op of makeTrace(OFFLINE, SEED + 1, text.length)) a = ad.apply(a, op);
  for (const op of makeTrace(OFFLINE, SEED + 2, text.length)) b = ad.apply(b, op);
  const da = ad.deltaSince(a, va), db = ad.deltaSince(b, vb);
  out.reconnectDeltaBytes = da.byteLength + db.byteLength;
  out.fullStateBytes = ad.snapshot(a).byteLength + ad.snapshot(b).byteLength;
  a = ad.merge(a, db);
  b = ad.merge(b, da);
  assert.equal(ad.text(a), ad.text(b), `${name}: replicas did not converge`);
  out.converged = true;

  if (ad.shallow) out.shallowSnapshotBytes = ad.shallow(d).byteLength;
  return out;
}

const results = [];
for (const [name, ad] of Object.entries(adapters)) {
  process.stdout.write(`running ${name}... `);
  results.push(run(name, ad));
  console.log("done");
}
console.table(results);

mkdirSync(new URL("./results/", import.meta.url), { recursive: true });
const file = new URL(`./results/baseline-${new Date().toISOString().slice(0, 10)}.json`, import.meta.url);
writeFileSync(file, JSON.stringify({ ops: OPS, offline: OFFLINE, seed: SEED, node: process.version, results }, null, 2));
console.log(`saved ${file.pathname}`);
