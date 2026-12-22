# @rtse/sdk

Local-first client SDK for the Real-Time Sync Engine:
- a CRDT document (Loro);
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

doc.doc.loro.getText("body").insert(0, "Hello");
doc.doc.loro.getMap("meta").set("title", "My note");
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
  token,                                         // minted by your backend with the root key
  deviceKey: key.privateKey,
  devicePublicKey: await publicKeyBytes(key.publicKey),
  onStatus: (s) => console.log(s),               // waiting-for-leader | connecting | online | offline | unauthorized
  onError: (e) => console.error(e),              // RelayError kind: rollback | chain | fork | signature | crypto | key | snapshot | evicted | auth | forbidden | relay
});
const keys = Keyring.create(doc.docId);          // the document key: share it with members, never with the relay
await relay.attach(doc, keys);
relay.start();
```

Updates and presence are encrypted end to end (XChaCha20-Poly1305) and every envelope is signed (Ed25519). For each entry the relay sends, the client checks the hash chain, the author's signature, that the author's `prev_pos`/`prev_hash` is part of its own history (fork detection), and the decryption. A relay that tampers with, skips, rewinds or forks history stops syncing for that doc, and your local data stays untouched. Only one tab per device connects (Web Locks); the others get updates through that tab.

### Compaction

Nothing to call: the connection reports the oldest version this device still needs, and builds a signed, encrypted shallow snapshot when the relay asks. A new device starts from that snapshot instead of the whole history. Two error kinds come from it:

- `snapshot`: the relay served a snapshot that drops edits this device already saw. Syncing stops for the doc.
- `evicted`: this device was offline longer than the relay's `-max-offline`, and its queued edits depend on history that was compacted away. Syncing stops; the local edits stay in the replica. Copy them out (for example `doc.loro.toJSON()`) and re-apply them to a fresh replica.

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

## Parts

| Export | What |
|---|---|
| `CrdtDoc` | Thin wrapper over Loro: `version`, `exportSince`, `import`, `snapshot`, `fork`, `onLocalUpdate` |
| `Replica` | One open document: loads from storage, persists each commit, queues it, syncs tabs |
| `MemoryStorage` | Tests, throwaway docs |
| `IndexedDbStorage` | Browser |
| `SqliteStorage` | Node (`@rtse/sdk/sqlite`, built-in `node:sqlite`) |
| `RelayConnection` | Relay client: handshake, catch-up, live updates, outbox flush, presence |
| `generateDeviceKey`, `mintToken`, `keyFromSeed` | Ed25519 keys and tokens on WebCrypto |

Design notes: [ADR-0006](../../docs/adr/0006-local-storage-and-tabs.md).

## Develop

```bash
npm test            # vitest: convergence, storage contract x3, replica, vectors, relay (needs Go)
npm run typecheck
npm run build
```
