import {
  IndexedDbStorage, Keyring, MemoryStorage, RelayConnection, Replica, Workspace, generateDeviceKey, keyFromSeed, keyringFor,
  mintToken, openFork, previewMerge, publicKeyBytes, takePreconnected, type Proposal,
} from "@rtse/sdk";

// Two modes, both configured by the URL fragment (browsers never send it to a server):
// - Public demo (no "root"): the page makes a random workspace and document key on first visit and puts
//   them in the fragment, so the link is the invitation. The server issues a token for that workspace only.
// - Dev (`npm run demo`, `docker compose up`): #relay=...&root=...&key=...&name=alice, and the page mints
//   its own token from the root key. Never do that in production.
// (A real app would deliver the document key with sealKeyring, not in a link.)
const params = new URLSearchParams(location.hash.slice(1));
const rootSeed = params.get("root");
const randomHex = (n: number) => hex(crypto.getRandomValues(new Uint8Array(n)));
if (!rootSeed && (!params.get("ws") || !params.get("key"))) {
  params.set("ws", randomHex(16));
  params.set("key", randomHex(32));
  history.replaceState(null, "", `#${params}`);
}
const relayUrl = params.get("relay") ?? `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}`;
const wsId = params.get("ws") ?? "notes";
const docKey = params.get("key")!;
const name = params.get("name") ?? localStorage.getItem("rtse-name") ?? `guest-${randomHex(2)}`;
localStorage.setItem("rtse-name", name);
const $ = <E extends HTMLElement>(id: string) => document.getElementById(id) as E;
$("who").textContent = `as ${name}`;
if (!docKey) throw new Error("open the URL printed by `npm run demo`");
const fromHexStr = (h: string) => Uint8Array.from(h.match(/../g)!, (x) => parseInt(x, 16));

// Each name is its own "device": its own storage, key and leader lock. Tabs with the same name share them.
// v2: rtse-crdt data (ADR-0010). v1 stores hold Loro bytes this build cannot read.
const storage = await IndexedDbStorage.open(`rtse-demo-v2-${name}`);
const device = await loadDeviceKey(name);
const pub = await publicKeyBytes(device.publicKey);
// Not awaited: the relay connection opens its socket meanwhile and sends HELLO once the token is here.
const token = rootSeed
  ? mintToken(await keyFromSeed(fromHexStr(rootSeed)), { sub: pub, kind: "human", docs: [`${wsId}/*`], can: ["read", "write:main"], exp: Math.floor(Date.now() / 1000) + 3600 })
  : fetchToken();
token.catch(() => {}); // fetchToken shows the failure; the relay connection reports it too

async function fetchToken(): Promise<Uint8Array> {
  const res = await fetch("/demo/token", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sub: hex(pub), ws: wsId }) });
  if (!res.ok) {
    $("status").textContent = res.status === 429 ? "busy: try again in a minute" : "could not join";
    throw new Error(`token request failed: ${res.status} ${await res.text()}`);
  }
  const { token } = (await res.json()) as { token: string };
  return Uint8Array.from(atob(token), (c) => c.charCodeAt(0));
}

// The link is the invitation: it carries the workspace id and its document key.
$("share").onclick = async () => {
  await navigator.clipboard.writeText(location.href.replace(/&name=[^&]*/, ""));
  $("share").textContent = "Link copied";
  setTimeout(() => ($("share").textContent = "Copy invite link"), 2000);
};

const relay = new RelayConnection({
  url: relayUrl, token, socket: takePreconnected(relayUrl), deviceKey: device.privateKey, devicePublicKey: pub, lock: `rtse:relay:${name}`,
  onStatus: (s) => { $("status").textContent = s; $("status").dataset.s = s; },
  onError: (e) => console.error(e),
  onPresence: (doc, from, data, kind) => {
    if (doc !== cur?.replica.docId) return;
    const p = JSON.parse(new TextDecoder().decode(data)) as { name: string; caret: number; status?: string };
    peers.set(hex(from), { ...p, agent: kind === "agent", seen: Date.now() });
    renderPeers();
  },
  onProposal: (p) => void onProposal(p),
});
relay.start();
// Partial sync (spec §13): the workspace index plus the 50 most recently edited notes stay synced;
// any other note is fetched when opened. The relay sees "notes/<tag>" ids, never titles.
const keys = new Keyring(wsId, [[1, fromHexStr(docKey)]], 1);
const ws = await Workspace.open({ id: wsId, keys, storage, relay, tabs: true });
if (!ws.list().length) ws.touch("Welcome", "Welcome", 0);

let cur: { name: string; replica: Replica; unsub: () => void } | undefined; // the open note

// The note list comes from the encrypted index; it updates live when anyone adds or edits a note.
const list = $<HTMLUListElement>("notes");
function renderList() {
  list.replaceChildren(...ws.list().map((e) => {
    const li = document.createElement("li");
    const b = document.createElement("button");
    b.textContent = e.title;
    if (e.name === cur?.name) b.setAttribute("aria-current", "true");
    b.onclick = () => void select(e.name);
    li.append(b);
    return li;
  }));
}
ws.index.doc.crdt.subscribe(renderList);
$("new").onclick = () => {
  const title = prompt("Title of the new note")?.trim();
  if (!title) return;
  const noteName = crypto.randomUUID().slice(0, 8);
  ws.touch(noteName, title);
  void select(noteName);
};

// Textarea <-> Loro text. LoroText.update diffs the new value against the current text.
const ta = $<HTMLTextAreaElement>("body");
const text = () => cur!.replica.doc.crdt.getText("body");
const render = () => {
  if (!cur || ta.value === text().toString()) return;
  const caret = ta.selectionStart;
  ta.value = text().toString();
  ta.selectionStart = ta.selectionEnd = Math.min(caret, ta.value.length);
};
let touched = 0;
ta.addEventListener("input", () => {
  if (!cur) return;
  text().update(ta.value);
  cur.replica.commit();
  if (Date.now() - touched > 5000) { touched = Date.now(); ws.touch(cur.name); } // move it up the list, at most every 5 s
});

async function select(noteName: string) {
  if (cur?.name === noteName) return;
  if (cur) { cur.unsub(); ws.close(cur.name); }
  for (const [fork, r] of reviews) { relay.detach(fork); await r.fork.close(); }
  reviews.clear();
  $("proposal-list").replaceChildren();
  $("no-proposals").hidden = false;
  peers.clear();
  const replica = await ws.open(noteName);
  cur = { name: noteName, replica, unsub: replica.doc.crdt.subscribe((e) => { if (e.by !== "local") render(); }) };
  $("title").textContent = ws.list().find((e) => e.name === noteName)?.title ?? noteName;
  ta.value = "";
  render();
  renderList();
  renderPeers();
  for (const p of proposals.values()) if (p.doc === replica.docId) void showProposal(p);
}

// Presence: name + caret, every 2 s and on caret moves. Peers disappear after 6 s of silence.
const peers = new Map<string, { name: string; caret: number; status?: string; agent: boolean; seen: number }>();
const sendPresence = () => cur && relay.sendPresence(cur.replica.docId, new TextEncoder().encode(JSON.stringify({ name, caret: ta.selectionStart })));
document.addEventListener("selectionchange", sendPresence);
setInterval(() => { sendPresence(); renderPeers(); }, 2000);
function renderPeers() {
  for (const [k, p] of peers) if (Date.now() - p.seen > 6000) peers.delete(k);
  const label = (p: { name: string; caret: number; status?: string; agent: boolean }) =>
    p.agent ? `${p.name} (AI agent${p.status ? `, ${p.status}` : ""})` : `${p.name} (at ${p.caret})`;
  const el = $("peers");
  if (!peers.size) { el.innerHTML = '<span class="alone">Only you here. Share the link to invite someone.</span>'; return; }
  el.replaceChildren(...[...peers.values()].map((p) => {
    const pill = document.createElement("span");
    pill.className = p.agent ? "peer agent" : "peer";
    pill.textContent = p.agent ? `AI · ${p.name}` : p.name;
    pill.title = label(p);
    return pill;
  }));
}

// Proposals (spec §12): an agent's edits arrive on a fork. Reviewing opens the fork through the relay,
// so the diff updates live while the agent works; Accept merges it as this device's own signed update.
// Proposals for every synced note are kept; the panel shows the open note's.
const proposals = new Map<string, Proposal>(); // by fork id
const reviews = new Map<string, { fork: Replica; el: HTMLElement; p: Proposal }>();
async function onProposal(p: Proposal) {
  proposals.set(p.fork, p);
  if (p.doc === cur?.replica.docId) await showProposal(p);
}
async function showProposal(p: Proposal) {
  const replica = cur!.replica;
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
  accept.className = "primary";
  const reject = document.createElement("button");
  reject.textContent = "Reject";
  actions.append(accept, reject);
  el.append(h3, meta, pre, actions);
  $("proposal-list").append(el);
  $("no-proposals").hidden = true;

  const fork = await openFork(replica, p.fork.split("~")[1], new MemoryStorage());
  reviews.set(p.fork, { fork, el, p });
  const show = () => renderDiff(pre, previewMerge(replica.doc, fork.doc));
  fork.doc.crdt.subscribe(show);
  replica.doc.crdt.subscribe(show);
  await relay.attach(fork, keyringFor(keys, fork.docId));
  show();
  accept.onclick = async () => {
    await replica.merge(previewMerge(replica.doc, fork.doc).update);
    relay.resolve(replica.docId, p.fork, "accepted");
  };
  reject.onclick = () => relay.resolve(replica.docId, p.fork, "rejected");
}

// The note's text after the merge, with Loro's text delta shown as <ins>/<del>.
function renderDiff(pre: HTMLElement, preview: ReturnType<typeof previewMerge>) {
  const before = Array.from(text().toString());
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

await select(ws.list()[0].name);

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
