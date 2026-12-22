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
import { RelayConnection, generateDeviceKey, publicKeyBytes } from "@rtse/sdk";

const key = await generateDeviceKey();           // persist it (IndexedDB holds CryptoKeys)
const relay = new RelayConnection({
  url: "wss://relay.example.com",
  token,                                         // minted by your backend with the root key
  deviceKey: key.privateKey,
  devicePublicKey: await publicKeyBytes(key.publicKey),
  onStatus: (s) => console.log(s),               // waiting-for-leader | connecting | online | offline | unauthorized
  onError: (e) => console.error(e),              // RelayError kind: rollback | chain | auth | forbidden | relay
});
await relay.attach(doc);
relay.start();
```

Every entry from the relay is checked against the hash chain. A relay that tampers with, skips or rewinds history stops syncing for that doc, and your local data stays untouched. Only one tab per device connects (Web Locks); the others get updates through that tab.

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
