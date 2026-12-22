// Phase 1 benchmark: map and rich-text workloads for Yjs vs Automerge vs Loro.
// Usage: node structured-baseline.mjs [--ops 10000] [--offline 500] [--seed 7]
// Writes results/structured-<date>.json and prints one table per workload.
import * as Y from "yjs";
import * as A from "@automerge/automerge";
import { LoroDoc } from "loro-crdt";
import { writeFileSync, mkdirSync } from "node:fs";
import { performance } from "node:perf_hooks";
import assert from "node:assert/strict";

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? Number(process.argv[i + 1]) : dflt;
};
const OPS = arg("ops", 10000);
const OFFLINE = arg("offline", 500);
const SEED = arg("seed", 7);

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

// Map workload: set random keys (1,000 key space) to random ints; ~10% deletes. Overwrites leave history.
function mapTrace(n, seed) {
  const r = rng(seed);
  return Array.from({ length: n }, () => {
    const k = `k${Math.floor(r() * 1000)}`;
    return r() < 0.1 ? { del: k } : { set: k, v: Math.floor(r() * 1e6) };
  });
}

// Rich-text workload: 70% typing, 10% deletes, 20% bold marks over a random range (like formatting while writing).
function richTrace(n, seed, startLen = 0) {
  const r = rng(seed);
  let len = startLen;
  const out = [];
  for (let i = 0; i < n; i++) {
    const x = r();
    if (len > 10 && x < 0.2) {
      const start = Math.floor(r() * (len - 1));
      out.push({ mark: start, end: Math.min(len, start + 1 + Math.floor(r() * 10)) });
    } else if (len > 0 && x < 0.3) {
      out.push({ del: Math.floor(r() * len) });
      len--;
    } else {
      out.push({ ins: Math.floor(r() * (len + 1)), ch: String.fromCharCode(97 + Math.floor(r() * 26)) });
      len++;
    }
  }
  return out;
}

// Map key order is insertion order and differs between replicas; sort before comparing.
const sorted = (m) => Object.fromEntries(Object.entries(m).sort(([a], [b]) => a.localeCompare(b)));

const libs = {
  yjs: {
    create(id) { const d = new Y.Doc(); d.clientID = id; return d; },
    load(bytes, id) { const d = new Y.Doc(); d.clientID = id; Y.applyUpdate(d, bytes); return d; },
    map(d, op) { const m = d.getMap("m"); op.del ? m.delete(op.del) : m.set(op.set, op.v); return d; },
    rich(d, op) {
      const t = d.getText("t");
      if (op.ch) t.insert(op.ins, op.ch); else if (op.del !== undefined) t.delete(op.del, 1); else t.format(op.mark, op.end - op.mark, { bold: true });
      return d;
    },
    state: (d) => JSON.stringify({ m: sorted(d.getMap("m").toJSON()), t: d.getText("t").toDelta() }),
    snapshot: (d) => Y.encodeStateAsUpdate(d),
    version: (d) => Y.encodeStateVector(d),
    deltaSince: (d, v) => Y.encodeStateAsUpdate(d, v),
    merge(d, b) { Y.applyUpdate(d, b); return d; },
  },
  automerge: {
    create(id) { return A.from({ m: {}, t: "" }, { actor: id.toString(16).padStart(8, "0") }); },
    load: (bytes, id) => A.load(bytes, { actor: id.toString(16).padStart(8, "0") }),
    map: (d, op) => A.change(d, (x) => { op.del ? delete x.m[op.del] : (x.m[op.set] = op.v); }),
    rich: (d, op) =>
      A.change(d, (x) => {
        if (op.ch) A.splice(x, ["t"], op.ins, 0, op.ch);
        else if (op.del !== undefined) A.splice(x, ["t"], op.del, 1);
        else A.mark(x, ["t"], { start: op.mark, end: op.end, expand: "after" }, "bold", true);
      }),
    state: (d) => JSON.stringify({ m: sorted(d.m), t: d.t.toString(), marks: A.marks(d, ["t"]) }),
    snapshot: (d) => A.save(d),
    version: (d) => A.getHeads(d),
    deltaSince: (d, v) => A.saveSince(d, v),
    merge: (d, b) => A.loadIncremental(d, b),
  },
  loro: {
    create(id) { const d = new LoroDoc(); d.setPeerId(BigInt(id)); d.configTextStyle({ bold: { expand: "after" } }); return d; },
    load(bytes, id) { const d = libs.loro.create(id); d.import(bytes); return d; },
    map(d, op) { const m = d.getMap("m"); op.del ? m.delete(op.del) : m.set(op.set, op.v); d.commit(); return d; },
    rich(d, op) {
      const t = d.getText("t");
      if (op.ch) t.insert(op.ins, op.ch); else if (op.del !== undefined) t.delete(op.del, 1); else t.mark({ start: op.mark, end: op.end }, "bold", true);
      d.commit();
      return d;
    },
    state: (d) => JSON.stringify({ m: sorted(d.getMap("m").toJSON()), t: d.getText("t").toDelta() }),
    snapshot: (d) => d.export({ mode: "snapshot" }),
    version: (d) => d.oplogVersion(),
    deltaSince: (d, v) => d.export({ mode: "update", from: v }),
    merge(d, b) { d.import(b); return d; },
  },
};

function run(lib, workload) {
  const apply = lib[workload];
  const trace = workload === "map" ? mapTrace(OPS, SEED) : richTrace(OPS, SEED);
  let d = lib.create(1);
  let t0 = performance.now();
  for (const op of trace) d = apply(d, op);
  const editMs = performance.now() - t0;
  const snap = lib.snapshot(d);
  t0 = performance.now();
  const loaded = lib.load(snap, 2);
  const loadMs = performance.now() - t0;
  assert.equal(lib.state(loaded), lib.state(d), "load roundtrip mismatch");

  let a = lib.load(snap, 3), b = lib.load(snap, 4);
  const va = lib.version(a), vb = lib.version(b);
  const len = workload === "rich" ? (lib === libs.automerge ? d.t.length : d.getText("t").length) : 0;
  const ta = workload === "map" ? mapTrace(OFFLINE, SEED + 1) : richTrace(OFFLINE, SEED + 1, len);
  const tb = workload === "map" ? mapTrace(OFFLINE, SEED + 2) : richTrace(OFFLINE, SEED + 2, len);
  for (const op of ta) a = apply(a, op);
  for (const op of tb) b = apply(b, op);
  const da = lib.deltaSince(a, va), db = lib.deltaSince(b, vb);
  a = lib.merge(a, db);
  b = lib.merge(b, da);
  assert.equal(lib.state(a), lib.state(b), "replicas did not converge");

  return {
    opsPerSec: Math.round(OPS / (editMs / 1000)),
    snapshotBytes: snap.byteLength,
    loadMs: +loadMs.toFixed(1),
    reconnectDeltaBytes: da.byteLength + db.byteLength,
    converged: true,
  };
}

const results = {};
for (const workload of ["map", "rich"]) {
  results[workload] = {};
  for (const [name, lib] of Object.entries(libs)) {
    process.stdout.write(`${workload}/${name}... `);
    results[workload][name] = run(lib, workload);
    console.log("done");
  }
  console.log(`\n${workload} workload (${OPS} ops, ${OFFLINE} offline edits per replica)`);
  console.table(results[workload]);
}

mkdirSync(new URL("./results/", import.meta.url), { recursive: true });
const file = new URL(`./results/structured-${new Date().toISOString().slice(0, 10)}.json`, import.meta.url);
writeFileSync(file, JSON.stringify({ ops: OPS, offline: OFFLINE, seed: SEED, node: process.version, results }, null, 2));
console.log(`saved ${file.pathname}`);
