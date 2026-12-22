# @rtse/sdk

Local-first client SDK for the Real-Time Sync Engine. Phase 1 covers:
- a CRDT document (Loro);
- local persistence;
- an outbox for the relay;
- sync between browser tabs.

The relay connection is added in phase 2.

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

## Parts

| Export | What |
|---|---|
| `CrdtDoc` | Thin wrapper over Loro: `version`, `exportSince`, `import`, `snapshot`, `fork`, `onLocalUpdate` |
| `Replica` | One open document: loads from storage, persists each commit, queues it, syncs tabs |
| `MemoryStorage` | Tests, throwaway docs |
| `IndexedDbStorage` | Browser |
| `SqliteStorage` | Node (`@rtse/sdk/sqlite`, built-in `node:sqlite`) |

Design notes: [ADR-0006](../../docs/adr/0006-local-storage-and-tabs.md).

## Develop

```bash
npm test            # vitest: convergence properties, storage contract x3, replica
npm run typecheck
npm run build
```
