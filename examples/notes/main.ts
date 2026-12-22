import {
  IndexedDbStorage, Keyring, RelayConnection, Replica, generateDeviceKey, keyFromSeed, mintToken, publicKeyBytes,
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
  onPresence: (_doc, from, data) => {
    const p = JSON.parse(new TextDecoder().decode(data)) as { name: string; caret: number };
    peers.set(hex(from), { ...p, seen: Date.now() });
    renderPeers();
  },
});
await relay.attach(replica, new Keyring(docId, [[1, fromHexStr(docKey)]], 1));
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
const peers = new Map<string, { name: string; caret: number; seen: number }>();
const sendPresence = () => relay.sendPresence(docId, new TextEncoder().encode(JSON.stringify({ name, caret: ta.selectionStart })));
document.addEventListener("selectionchange", sendPresence);
setInterval(() => { sendPresence(); renderPeers(); }, 2000);
function renderPeers() {
  for (const [k, p] of peers) if (Date.now() - p.seen > 6000) peers.delete(k);
  $("peers").textContent = peers.size ? `Also here: ${[...peers.values()].map((p) => `${p.name} (at ${p.caret})`).join(", ")}` : "Nobody else here yet.";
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
