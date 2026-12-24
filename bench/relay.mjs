// Phase 7 benchmark: the SDK against the real Go relay on this machine (loopback, so network time is ~0).
// Usage: node relay.mjs [--edits 500] [--updates 1000]   (run `npm run build` at the repo root first)
//   latency   one keystroke on device A until device B shows it: p50 / p95 / p99
//   catch-up  a new device opens a document with N updates of history, with and without compaction
//   window    a new device opens a 10,000-document workspace (index + 50-document window)
// Writes results/relay-<date>.json and prints a table.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { randomBytes, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import {
  Keyring, MemoryStorage, RelayConnection, Replica, Workspace, generateDeviceKey, keyFromSeed, mintToken, publicKeyBytes,
} from "../packages/sdk/dist/index.js";

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? Number(process.argv[i + 1]) : dflt;
};
const EDITS = arg("edits", 500);
const UPDATES = arg("updates", 1000); // stays under the relay's default burst of 1,000 updates per connection

const dir = mkdtempSync(join(tmpdir(), "rtse-bench-"));
const bin = join(dir, process.platform === "win32" ? "relay.exe" : "relay");
const go = process.env.GO ?? (existsSync("D:/go/bin/go.exe") ? "D:/go/bin/go.exe" : "go");
execFileSync(go, ["build", "-o", bin, "./cmd/relay"], { cwd: fileURLToPath(new URL("../relay", import.meta.url)), stdio: "inherit" });
const root = await keyFromSeed(randomBytes(32));
const hex = (b) => Buffer.from(b).toString("hex");
const procs = [];

async function relay(args = []) {
  const p = spawn(bin, ["serve", "-addr", "127.0.0.1:0", "-db", join(dir, `${randomUUID()}.db`), "-root-pub", hex(root.publicKey), ...args]);
  procs.push(p);
  const addr = await new Promise((ok) => createInterface({ input: p.stdout }).on("line", (l) => l.startsWith("READY ") && ok(l.slice(6))));
  return `ws://${addr}`;
}
async function connect(url, docs = ["*"]) {
  const key = await generateDeviceKey();
  const pub = await publicKeyBytes(key.publicKey);
  const token = await mintToken(root, { sub: pub, kind: "human", docs, can: ["read", "write:main"], exp: Math.floor(Date.now() / 1000) + 3600 });
  return new RelayConnection({ url, token, deviceKey: key.privateKey, devicePublicKey: pub, lock: false, onError: (e) => console.error(e) }).start();
}
const rings = new Map();
const ring = (doc) => {
  if (!rings.has(doc)) rings.set(doc, Keyring.create(doc));
  const r = rings.get(doc);
  return new Keyring(doc, r.entries(), r.current);
};
async function open(url, doc) {
  const replica = await Replica.open({ docId: doc, storage: new MemoryStorage(), channel: false });
  const conn = await connect(url);
  await conn.attach(replica, ring(doc));
  return { replica, conn };
}
const until = async (check, what = "condition", ms = 120_000) => {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 1));
  }
};
const step = (s) => console.error(`[${new Date().toISOString().slice(11, 19)}] ${s}`);
const text = (r) => r.doc.loro.getText("t");
const pct = (xs, p) => xs.slice().sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))];
const ms = (x) => Math.round(x * 100) / 100;
const results = { date: new Date().toISOString(), node: process.version, edits: EDITS, updates: UPDATES };

// 1. Latency: one character at a time, each waited for on the other device.
{
  step("latency");
  const url = await relay();
  const doc = randomUUID();
  const a = await open(url, doc);
  const b = await open(url, doc);
  await until(() => a.conn.isReady(doc) && b.conn.isReady(doc));
  const lat = [];
  for (let i = 0; i < EDITS; i++) {
    const t0 = performance.now();
    text(a.replica).insert(i, "x");
    a.replica.commit();
    await until(() => text(b.replica).length === i + 1);
    lat.push(performance.now() - t0);
    if (i % 40 === 39) await new Promise((r) => setTimeout(r, 1000)); // stay under the 50 updates/s rate limit
  }
  results.latency = { p50: ms(pct(lat, 50)), p95: ms(pct(lat, 95)), p99: ms(pct(lat, 99)) };
  await a.conn.close(); await b.conn.close();
}

// 2. Catch-up: a writer leaves UPDATES updates of 10 characters each; then a new device opens the document.
for (const [name, args] of [["no compaction", ["-compact-every", "-1"]], ["compaction", ["-compact-every", "200"]]]) {
  step(`catch-up, ${name}`);
  const url = await relay(args);
  const doc = randomUUID();
  const w = await open(url, doc);
  await until(() => w.conn.isReady(doc));
  for (let i = 0; i < UPDATES; i++) {
    text(w.replica).insert(text(w.replica).length, "0123456789");
    w.replica.commit();
  }
  await w.replica.flush();
  await until(async () => (await w.replica.pending()).length === 0, "writer drained");
  step("writer drained");
  await new Promise((r) => setTimeout(r, 1500)); // let compaction settle
  const t0 = performance.now();
  const n = await open(url, doc);
  await until(() => text(n.replica).length === UPDATES * 10, "new device caught up");
  results[`catchup ${name}`] = { ms: ms(performance.now() - t0) };
  await w.conn.close(); await n.conn.close();
}

// 3. Window: a 10,000-document workspace; a new device opens it (index + the 50 newest documents).
{
  step("window");
  const url = await relay();
  const keys = Keyring.create("bench-ws");
  const wConn = await connect(url, ["bench/*"]);
  const w = await Workspace.open({ id: "bench", keys, storage: new MemoryStorage(), relay: wConn, window: 50 });
  for (let i = 0; i < 50; i++) {
    const d = await w.open(`doc-${i}`);
    text(d).insert(0, `note ${i}`);
    d.commit();
    w.touch(`doc-${i}`, `Note ${i}`, 1_000_000 + i);
  }
  const old = Array.from({ length: 10_000 - 50 }, (_, i) => ({ name: `old-${i}`, updated: i }));
  for (let i = 0; i < old.length; i += 2500) w.touchAll(old.slice(i, i + 2500)); // each batch is one update under 1 MiB
  for (const name of w.synced()) {
    const d = await w.open(name);
    while ((await d.pending()).length) await new Promise((r) => setTimeout(r, 20));
  }
  while ((await w.index.pending()).length) await new Promise((r) => setTimeout(r, 20));
  const t0 = performance.now();
  const nConn = await connect(url, ["bench/*"]);
  const n = await Workspace.open({ id: "bench", keys: new Keyring(keys.doc, keys.entries(), keys.current), storage: new MemoryStorage(), relay: nConn, window: 50 });
  await until(() => n.list().length === 10_000, "index");
  await n.refresh();
  const docs = await Promise.all(n.synced().map((name) => n.open(name)));
  await until(() => docs.every((d) => text(d).length > 0), "window docs");
  results["window 50 of 10,000"] = { ms: ms(performance.now() - t0), synced: n.synced().length };
  await wConn.close(); await nConn.close();
}

for (const p of procs) p.kill();
mkdirSync(new URL("results/", import.meta.url), { recursive: true });
writeFileSync(new URL(`results/relay-${results.date.slice(0, 10)}.json`, import.meta.url), JSON.stringify(results, null, 2));
console.table(Object.fromEntries(Object.entries(results).filter(([, v]) => typeof v === "object")));
process.exit(0);
