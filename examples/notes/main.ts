import {
  IndexedDbStorage, Keyring, MemoryStorage, RelayConnection, Replica, generateDeviceKey, keyFromSeed, keyringFor, mintToken,
  openFork, previewMerge, publicKeyBytes, type Proposal,
} from "@rtse/sdk";

// Everything comes from the URL hash printed by start.mjs: #relay=...&root=...&key=...&name=alice
// (A real app would deliver the document key with sealKeyring, not in a link.)
const params = new URLSearchParams(location.hash.slice(1));
const relayUrl = params.get("relay") ?? "ws://127.0.0.1:8787";
const rootSeed = params.get("root");
const name = params.get("name") ?? "anon";
const docId = params.get("doc") ?? "demo-notes";
const $ = <E extends HTMLElement>(id: string) => document.getElementById(id) as E;
$("who").textContent = `as ${name}`;
const docKey = params.get("key");
if (!rootSeed || !docKey) throw new Error("open the URL printed by `npm run demo`");
const fromHexStr = (h: string) => Uint8Array.from(h.match(/../g)!, (x) => parseInt(x, 16));

// Each name is its own "device": its own storage, key and leader lock. Tabs with the same name share them.
const storage = await IndexedDbStorage.open(`rtse-demo-${name}`);
const replica = await Replica.open({ docId, storage });
const device = await loadDeviceKey(name);
const pub = await publicKeyBytes(device.publicKey);
const root = await keyFromSeed(fromHexStr(rootSeed));
const token = await mintToken(root, { sub: pub, kind: "human", docs: ["*"], can: ["read", "write:main"], exp: Math.floor(Date.now() / 1000) + 3600 });

const relay = new RelayConnection({
  url: relayUrl, token, deviceKey: device.privateKey, devicePublicKey: pub, lock: `rtse:relay:${name}`,
  onStatus: (s) => { $("status").textContent = s; $("status").dataset.s = s; },
  onError: (e) => console.error(e),
  onPresence: (_doc, from, data, kind) => {
    const p = JSON.parse(new TextDecoder().decode(data)) as { name: string; caret: number; status?: string };
    peers.set(hex(from), { ...p, agent: kind === "agent", seen: Date.now() });
    renderPeers();
  },
  onProposal: (p) => void onProposal(p),
});
const keys = new Keyring(docId, [[1, fromHexStr(docKey)]], 1);
await relay.attach(replica, keys);
relay.start();

// Textarea <-> Loro text. LoroText.update diffs the new value against the current text.
const ta = $<HTMLTextAreaElement>("body");
const text = replica.doc.loro.getText("body");
const render = () => {
  if (ta.value === text.toString()) return;
  const caret = ta.selectionStart;
  ta.value = text.toString();
  ta.selectionStart = ta.selectionEnd = Math.min(caret, ta.value.length);
};
render();
replica.doc.loro.subscribe((e) => { if (e.by !== "local") render(); });
ta.addEventListener("input", () => {
  text.update(ta.value);
  replica.commit();
});

// Presence: name + caret, every 2 s and on caret moves. Peers disappear after 6 s of silence.
const peers = new Map<string, { name: string; caret: number; status?: string; agent: boolean; seen: number }>();
const sendPresence = () => relay.sendPresence(docId, new TextEncoder().encode(JSON.stringify({ name, caret: ta.selectionStart })));
document.addEventListener("selectionchange", sendPresence);
setInterval(() => { sendPresence(); renderPeers(); }, 2000);
function renderPeers() {
  for (const [k, p] of peers) if (Date.now() - p.seen > 6000) peers.delete(k);
  const label = (p: { name: string; caret: number; status?: string; agent: boolean }) =>
    p.agent ? `${p.name} (AI agent${p.status ? `, ${p.status}` : ""})` : `${p.name} (at ${p.caret})`;
  $("peers").textContent = peers.size ? `Also here: ${[...peers.values()].map(label).join(", ")}` : "Nobody else here yet.";
}

// Proposals (spec §12): an agent's edits arrive on a fork. Reviewing opens the fork through the relay,
// so the diff updates live while the agent works; Accept merges it as this device's own signed update.
const reviews = new Map<string, { fork: Replica; el: HTMLElement; p: Proposal }>();
async function onProposal(p: Proposal) {
  const existing = reviews.get(p.fork);
  if (p.state !== "open") {
    if (existing) {
      relay.detach(p.fork);
      await existing.fork.close();
      existing.el.querySelector(".actions")!.textContent = `${p.state === "accepted" ? "Accepted" : "Rejected"}.`;
      reviews.delete(p.fork);
    }
    return;
  }
  if (existing) return;
  const el = document.createElement("article");
  el.className = "proposal";
  const h3 = document.createElement("h3");
  h3.textContent = p.title;
  const meta = document.createElement("p");
  meta.className = "meta";
  meta.textContent = `${p.kind === "agent" ? "AI agent" : "Member"} ${hex(p.from).slice(0, 8)} on fork ${p.fork.split("~")[1]}${p.summary ? `: ${p.summary}` : ""}`;
  const pre = document.createElement("pre");
  pre.setAttribute("aria-label", "Changes: insertions highlighted green, deletions red");
  const actions = document.createElement("div");
  actions.className = "actions";
  const accept = document.createElement("button");
  accept.textContent = "Accept";
  const reject = document.createElement("button");
  reject.textContent = "Reject";
  actions.append(accept, reject);
  el.append(h3, meta, pre, actions);
  $("proposal-list").append(el);
  $("no-proposals").hidden = true;

  const fork = await openFork(replica, p.fork.split("~")[1], new MemoryStorage());
  reviews.set(p.fork, { fork, el, p });
  const show = () => renderDiff(pre, previewMerge(replica.doc, fork.doc));
  fork.doc.loro.subscribe(show);
  replica.doc.loro.subscribe(show);
  await relay.attach(fork, keyringFor(keys, fork.docId));
  show();
  accept.onclick = async () => {
    await replica.merge(previewMerge(replica.doc, fork.doc).update);
    relay.resolve(docId, p.fork, "accepted");
  };
  reject.onclick = () => relay.resolve(docId, p.fork, "rejected");
}

// The note's text after the merge, with Loro's text delta shown as <ins>/<del>.
function renderDiff(pre: HTMLElement, preview: ReturnType<typeof previewMerge>) {
  const before = Array.from(text.toString());
  const change = preview.diff.find(([, d]) => d.type === "text")?.[1];
  pre.replaceChildren();
  if (!change || change.type !== "text") return void (pre.textContent = "(no changes yet)");
  let i = 0;
  const add = (tag: string | null, s: string) => {
    if (!s) return;
    const n = tag ? document.createElement(tag) : document.createTextNode(s);
    if (tag) n.textContent = s;
    pre.append(n);
  };
  for (const op of change.diff) {
    if (op.retain !== undefined) { add(null, before.slice(i, i + op.retain).join("")); i += op.retain; }
    else if (op.delete !== undefined) { add("del", before.slice(i, i + op.delete).join("")); i += op.delete; }
    else if (op.insert !== undefined) add("ins", String(op.insert));
  }
  add(null, before.slice(i).join(""));
}

function hex(b: Uint8Array) {
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

// The device key lives in IndexedDB as a non-extractable CryptoKey, shared by this name's tabs.
async function loadDeviceKey(n: string): Promise<CryptoKeyPair> {
  const db = await new Promise<IDBDatabase>((ok, fail) => {
    const r = indexedDB.open(`rtse-demo-key-${n}`, 1);
    r.onupgradeneeded = () => r.result.createObjectStore("k");
    r.onsuccess = () => ok(r.result);
    r.onerror = () => fail(r.error);
  });
  const get = () => new Promise<CryptoKeyPair | undefined>((ok) => {
    const q = db.transaction("k").objectStore("k").get("device");
    q.onsuccess = () => ok(q.result);
  });
  const existing = await get();
  if (existing) return existing;
  const fresh = await generateDeviceKey();
  await new Promise<void>((ok) => {
    const tx = db.transaction("k", "readwrite");
    tx.objectStore("k").add(fresh, "device");
    tx.oncomplete = () => ok();
    tx.onerror = () => ok(); // another tab won the race: use its key
  });
  return (await get())!;
}
