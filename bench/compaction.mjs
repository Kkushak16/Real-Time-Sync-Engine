// Phase 4 benchmark: what fleet-aware compaction saves (Loro shallow snapshots).
// Usage: node compaction.mjs [--ops 10000] [--seed 7]
// For each workload it compares what a new device must download and import:
//   log       every update, one per commit (what the relay stores without compaction)
//   snapshot  full snapshot (history kept)
//   shallow   shallow snapshot at the latest version (every replica caught up)
//   lagging   shallow snapshot rooted where one replica stopped at 50% (it holds history back)
// Writes results/compaction-<ops>-<date>.json and prints a table.
import { LoroDoc } from "loro-crdt";
import { writeFileSync, mkdirSync } from "node:fs";
import { performance } from "node:perf_hooks";
import assert from "node:assert/strict";

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? Number(process.argv[i + 1]) : dflt;
};
const OPS = arg("ops", 10000);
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

const workloads = {
  // Typing with corrections: 65% insert a word, 35% delete a few characters (tombstones pile up).
  text: (doc, r) => {
    const t = doc.getText("t");
    if (r() < 0.65 || t.length < 10) t.insert(Math.floor(r() * (t.length + 1)), "word ");
    else t.delete(Math.floor(r() * (t.length - 5)), 1 + Math.floor(r() * 4));
  },
  // Key-value churn: 200 keys overwritten again and again (old values are history).
  map: (doc, r) => doc.getMap("m").set(`k${Math.floor(r() * 200)}`, Math.floor(r() * 1e6)),
};

// Import and read the whole state: Loro loads snapshots lazily, so import alone would flatter them.
const open = (load) => {
  const d = new LoroDoc();
  load(d);
  return d.toJSON();
};

function time(fn, runs = 5) {
  const ts = [];
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    fn();
    ts.push(performance.now() - t0);
  }
  return ts.sort((a, b) => a - b)[Math.floor(runs / 2)]; // median
}

const results = { date: new Date().toISOString(), ops: OPS, seed: SEED, loro: "loro-crdt", workloads: {} };
for (const [name, step] of Object.entries(workloads)) {
  const r = rng(SEED);
  const doc = new LoroDoc();
  doc.setPeerId(1n);
  const log = [];
  doc.subscribeLocalUpdates((u) => log.push(u));
  let half;
  for (let i = 0; i < OPS; i++) {
    step(doc, r);
    doc.commit();
    if (i === OPS / 2) half = doc.oplogVersion();
  }
  const want = JSON.stringify(doc.toJSON());
  const full = doc.export({ mode: "snapshot" });
  const shallow = doc.export({ mode: "shallow-snapshot", frontiers: doc.oplogFrontiers() });
  const lagging = doc.export({ mode: "shallow-snapshot", frontiers: doc.vvToFrontiers(half) });

  // Every form must rebuild the same state on a new device.
  for (const load of [(d) => d.importBatch(log), (d) => d.import(full), (d) => d.import(shallow), (d) => d.import(lagging)]) {
    const d = new LoroDoc();
    load(d);
    assert.equal(JSON.stringify(d.toJSON()), want);
  }

  const bytes = (xs) => xs.reduce((n, x) => n + x.length, 0);
  results.workloads[name] = {
    log: { bytes: bytes(log), entries: log.length, importMs: time(() => open((d) => d.importBatch(log))) },
    snapshot: { bytes: full.length, importMs: time(() => open((d) => d.import(full))) },
    shallow: { bytes: shallow.length, importMs: time(() => open((d) => d.import(shallow))) },
    lagging: { bytes: lagging.length, importMs: time(() => open((d) => d.import(lagging))) },
  };
}

mkdirSync(new URL("./results/", import.meta.url), { recursive: true });
const out = new URL(`./results/compaction-${OPS}-${results.date.slice(0, 10)}.json`, import.meta.url);
writeFileSync(out, JSON.stringify(results, null, 2) + "\n");

console.log(`ops=${OPS} seed=${SEED} (median of 5 runs of import + toJSON; log = one update per commit)\n`);
console.log("workload  form       bytes       import ms");
for (const [name, w] of Object.entries(results.workloads)) {
  for (const [form, m] of Object.entries(w)) {
    console.log(`${name.padEnd(9)} ${form.padEnd(9)} ${String(m.bytes).padStart(9)}   ${m.importMs.toFixed(1).padStart(9)}`);
  }
}
console.log(`\nwrote ${out.pathname}`);
