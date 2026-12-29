// Imported first by main.ts, so it runs before the SDK's CRDT WASM has loaded: it reads the URL, loads the
// device key, opens the relay socket and starts the token request. It must import nothing that waits on the WASM.
import { preconnect } from "@rtse/sdk/preconnect";

// Two modes, both configured by the URL fragment (browsers never send it to a server):
// - Public demo (no "root"): the page makes a random workspace and document key on first visit and puts
//   them in the fragment, so the link is the invitation. The server issues a token for that workspace only.
// - Dev (`npm run demo`, `docker compose up`): #relay=...&root=...&key=...&name=alice, and the page mints
//   its own token from the root key. Never do that in production.
// (A real app would deliver the document key with sealKeyring, not in a link.)
export function hex(b: Uint8Array) {
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}
const randomHex = (n: number) => hex(crypto.getRandomValues(new Uint8Array(n)));

const params = new URLSearchParams(location.hash.slice(1));
export const rootSeed = params.get("root");
if (!rootSeed && (!params.get("ws") || !params.get("key"))) {
  params.set("ws", randomHex(16));
  params.set("key", randomHex(32));
  history.replaceState(null, "", `#${params}`);
}
export const relayUrl = params.get("relay") ?? `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}`;
export const wsId = params.get("ws") ?? "notes";
export const docKey = params.get("key")!;
export const name = params.get("name") ?? localStorage.getItem("rtse-name") ?? `guest-${randomHex(2)}`;
localStorage.setItem("rtse-name", name);

preconnect(relayUrl);

export const device = loadDeviceKey(name);
export const pub = device.then(async (d) => new Uint8Array(await crypto.subtle.exportKey("raw", d.publicKey)));
/** The public demo's token, already on its way; null in dev mode, where main.ts mints one. */
export const demoToken = rootSeed ? null : pub.then(fetchToken);
demoToken?.catch(() => {}); // fetchToken shows the failure; the relay connection reports it too

async function fetchToken(sub: Uint8Array): Promise<Uint8Array> {
  const res = await fetch("/demo/token", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sub: hex(sub), ws: wsId }) });
  if (!res.ok) {
    document.getElementById("status")!.textContent = res.status === 429 ? "busy: try again in a minute" : "could not join";
    throw new Error(`token request failed: ${res.status} ${await res.text()}`);
  }
  const { token } = (await res.json()) as { token: string };
  return Uint8Array.from(atob(token), (c) => c.charCodeAt(0));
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
  // Same as the SDK's generateDeviceKey, which this module can't import without waiting on the WASM.
  const fresh = (await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"])) as CryptoKeyPair;
  await new Promise<void>((ok) => {
    const tx = db.transaction("k", "readwrite");
    tx.objectStore("k").add(fresh, "device");
    tx.oncomplete = () => ok();
    tx.onerror = () => ok(); // another tab won the race: use its key
  });
  return (await get())!;
}
