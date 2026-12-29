# @rtse/sdk

Local-first client SDK for the Real-Time Sync Engine:
- a CRDT document (our Rust CRDT, compiled to WASM; ADR-0010);
- local persistence and an outbox;
- sync between browser tabs;
- a verified connection to the Go relay.

## Use

```ts
import { Replica, IndexedDbStorage } from "@rtse/sdk";

const storage = await IndexedDbStorage.open();           // browser
// import { SqliteStorage } from "@rtse/sdk/sqlite";     // Node >= 22.5
// const storage = new SqliteStorage("data.db");

const doc = await Replica.open({ docId: "notes-1", storage });

doc.doc.crdt.getText("body").insert(0, "Hello");
doc.doc.crdt.getMap("meta").set("title", "My note");
doc.commit();             // persisted, queued for the relay, sent to other tabs

await doc.flush();        // wait until it is durable
await doc.pending();      // [{ seq: 1, update: Uint8Array }]: what the relay has not acked yet
await doc.close();
```

Open the same `docId` in another tab and its edits appear live. A tab that opens later catches up automatically.

### Connect to the relay

```ts
import { Keyring, RelayConnection, generateDeviceKey, publicKeyBytes } from "@rtse/sdk";

const key = await generateDeviceKey();           // persist it (IndexedDB holds CryptoKeys)
const relay = new RelayConnection({
  url: "wss://relay.example.com",
  token,                                         // minted by your backend with the root key; a promise also works
  socket: takePreconnected("wss://relay.example.com"), // optional, see below
  deviceKey: key.privateKey,
  devicePublicKey: await publicKeyBytes(key.publicKey),
  onStatus: (s) => console.log(s),               // waiting-for-leader | connecting | online | offline | unauthorized
  onProposal: (p) => console.log(p.title, p.state), // agents' merge proposals (below)
  onError: (e) => console.error(e),              // RelayError kind: rollback | chain | fork | signature | crypto | key | snapshot | evicted | auth | forbidden | relay
});
const keys = Keyring.create(doc.docId);          // the document key: share it with members, never with the relay
await relay.attach(doc, keys);
relay.start();
```

Updates and presence are encrypted end to end (XChaCha20-Poly1305) and every envelope is signed (Ed25519). For each entry the relay sends, the client checks the hash chain, the author's signature, that the author's `prev_pos`/`prev_hash` is part of its own history (fork detection), and the decryption. A relay that tampers with, skips, rewinds or forks history stops syncing for that doc, and your local data stays untouched. Only one tab per device connects (Web Locks); the others get updates through that tab.

To open the socket while the page and the CRDT WASM still load, call `preconnect(url)` from `@rtse/sdk/preconnect` in a script that runs first. That module imports nothing else. Then pass `takePreconnected(url)` as `socket`. On the public demo this cut time to online by about 290 ms (benchmark report §9).

### Compaction

Nothing to call: the connection reports the oldest version this device still needs, and builds a signed, encrypted shallow snapshot when the relay asks. A new device starts from that snapshot instead of the whole history. Two error kinds come from it:

- `snapshot`: the relay served a snapshot that drops edits this device already saw. Syncing stops for the doc.
- `evicted`: this device could not be rebuilt on a compacted snapshot, because its own history is cut at a point the snapshot lacks. This is rare: a device that was offline longer than the relay's `-max-offline` normally rejoins, and its queued edits merge. Syncing stops; the local edits stay in the replica. Copy them out (for example `doc.crdt.toJSON()`) and re-apply them to a fresh replica.

### Agents and proposals

An agent (kind `agent` token: `read` + `fork`) never writes the document itself. It edits a fork and proposes it; a human previews and merges.

```ts
import { openFork, previewMerge, keyringFor } from "@rtse/sdk";

// Agent
const fork = await openFork(doc, "claude-1", new MemoryStorage());   // starts from doc's current state
await relay.attach(fork, keyringFor(keys, fork.docId));              // same keys, fork's own id
fork.doc.crdt.getText("body").update("improved text"); fork.commit();
const unpin = relay.pin(doc.docId, doc.doc.version());               // keep the base through compaction
relay.propose(doc.docId, fork.docId, { title: "Tighten intro", summary: "...", base: doc.doc.version() });

// Reviewer (onProposal fired): open the same fork, preview, decide
const f = await openFork(doc, "claude-1", new MemoryStorage());
await relay.attach(f, keyringFor(keys, f.docId));                    // follows the agent's edits live
const preview = previewMerge(doc.doc, f.doc);                        // { before, after, diff, update }
await doc.merge(preview.update);                                      // your own signed update
relay.resolve(doc.docId, f.docId, "accepted");                       // or "rejected", without merging
```

The MCP server in [`packages/mcp`](../mcp) wraps the agent side for Claude and other MCP clients.

### Share and rotate keys

```ts
import { generateBoxKey, sealKeyring, openKeyring, boxKeyFromSeed } from "@rtse/sdk";

const bobBox = await generateBoxKey();                          // on Bob's device; send bobBox.publicKey to Alice
const sealed = await sealKeyring(keys, bobBox.publicKey);       // on Alice's device; any channel will do
const bobKeys = await openKeyring(sealed, bobBox);              // on Bob's device

keys.rotate();                                                  // after removing a member: new epoch for new updates
// re-seal for the remaining members. A device missing the epoch gets RelayError kind "key";
// add the key (bobKeys.add(epoch, key)), then relay.detach(docId) and relay.attach(doc, bobKeys) to resume.

const recovery = await boxKeyFromSeed(secret32);                // a 32-byte secret the user writes down
const backup = await sealKeyring(keys, recovery.publicKey);     // store anywhere, even on the relay
```

### Partial sync

```ts
// Token grant: docs: ["team/*"]. One key ring encrypts the whole workspace.
const ws = await Workspace.open({ id: "team", keys, storage, relay, window: 50 });
ws.list();                          // every document, newest first: { name, title, updated }
const plan = await ws.open("Q3 plan"); // fetched on demand if outside the window
plan.doc.crdt.getText("t").insert(0, "Goals");
plan.commit();
ws.touch("Q3 plan", "Q3 plan");     // bump it in the index; other devices' windows follow
ws.close("Q3 plan");                // stays synced only while in the window
```

## Parts

| Export | What |
|---|---|
| `CrdtDoc` | Thin wrapper over the CRDT: `version`, `exportSince`, `import`, `snapshot`, `fork`, `onLocalUpdate` |
| `Replica` | One open document: loads from storage, persists each commit, queues it, syncs tabs |
| `MemoryStorage` | Tests, throwaway docs |
| `IndexedDbStorage` | Browser |
| `SqliteStorage` | Node (`@rtse/sdk/sqlite`, built-in `node:sqlite`) |
| `RelayConnection` | Relay client: handshake, catch-up, live updates, outbox flush, presence, proposals, compaction |
| `openFork`, `previewMerge`, `forkId` | Agent forks and merge review |
| `Workspace`, `docTag` | Partial sync: an encrypted index plus a window of recent documents (spec §13) |
| `generateDeviceKey`, `mintToken`, `keyFromSeed` | Ed25519 keys and tokens on WebCrypto |

Design notes: [ADR-0006](../../docs/adr/0006-local-storage-and-tabs.md).

## Develop

```bash
npm test            # vitest: convergence, storage contract x3, replica, vectors, relay (needs Go)
npm run typecheck
npm run build
```
