import { toHex } from "../protocol.js";
import type { Cursor, PendingUpdate, Storage, StoredDoc } from "./types.js";

const req = <T>(r: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });

const done = (tx: IDBTransaction) =>
  new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error("transaction aborted"));
  });

const bytes = (v: unknown) => (v instanceof Uint8Array ? v : new Uint8Array(v as ArrayBuffer));

/**
 * Browser Storage on IndexedDB. Tabs of one origin share it; every multi-step write
 * runs in one readwrite transaction, which IndexedDB serializes across tabs.
 */
export class IndexedDbStorage implements Storage {
  private constructor(private db: IDBDatabase) {}

  static async open(name = "rtse", factory: IDBFactory = globalThis.indexedDB): Promise<IndexedDbStorage> {
    const open = factory.open(name, 3);
    open.onupgradeneeded = (e) => {
      const db = open.result;
      if (e.oldVersion < 1) {
        db.createObjectStore("updates", { keyPath: "id", autoIncrement: true }).createIndex("doc_id", ["doc", "id"]);
        db.createObjectStore("snapshots", { keyPath: "doc" });
        db.createObjectStore("outbox", { keyPath: ["doc", "seq"] });
        db.createObjectStore("seqs", { keyPath: "doc" });
      }
      if (e.oldVersion < 2) db.createObjectStore("cursors", { keyPath: "doc" }); // phase 2
      if (e.oldVersion < 3) db.createObjectStore("chain", { keyPath: ["doc", "pos"] }).createIndex("hash", ["doc", "hex"]); // phase 3
    };
    return new IndexedDbStorage(await req(open));
  }

  async load(docId: string): Promise<StoredDoc> {
    const tx = this.db.transaction(["snapshots", "updates"], "readonly");
    const range = IDBKeyRange.bound([docId, 0], [docId, Infinity]);
    const [snap, rows] = await Promise.all([
      req(tx.objectStore("snapshots").get(docId)),
      req(tx.objectStore("updates").index("doc_id").getAll(range)),
    ]);
    return {
      snapshot: snap ? bytes(snap.data) : null,
      updates: rows.map((r: { data: unknown }) => bytes(r.data)),
      lastId: rows.at(-1)?.id ?? 0,
    };
  }

  async appendRemote(docId: string, update: Uint8Array): Promise<number> {
    const tx = this.db.transaction("updates", "readwrite");
    const id = req(tx.objectStore("updates").add({ doc: docId, data: update }));
    await done(tx);
    return Number(await id);
  }

  async appendLocal(docId: string, update: Uint8Array) {
    const tx = this.db.transaction(["updates", "seqs", "outbox"], "readwrite");
    let id = 0;
    let seq = 0;
    // Callback style keeps every request inside the live transaction.
    tx.objectStore("updates").add({ doc: docId, data: update }).onsuccess = (e) => {
      id = Number((e.target as IDBRequest).result);
    };
    const seqs = tx.objectStore("seqs");
    seqs.get(docId).onsuccess = (e) => {
      seq = ((e.target as IDBRequest).result?.last ?? 0) + 1;
      seqs.put({ doc: docId, last: seq });
      tx.objectStore("outbox").put({ doc: docId, seq, data: update });
    };
    await done(tx);
    return { id, seq };
  }

  async compact(docId: string, snapshot: Uint8Array, upToId: number): Promise<void> {
    const tx = this.db.transaction(["snapshots", "updates"], "readwrite");
    tx.objectStore("snapshots").put({ doc: docId, data: snapshot });
    const cursor = tx.objectStore("updates").index("doc_id").openCursor(IDBKeyRange.bound([docId, 0], [docId, upToId]));
    cursor.onsuccess = () => {
      const c = cursor.result;
      if (c) {
        c.delete();
        c.continue();
      }
    };
    await done(tx);
  }

  async pending(docId: string): Promise<PendingUpdate[]> {
    const tx = this.db.transaction("outbox", "readonly");
    const rows = await req(tx.objectStore("outbox").getAll(IDBKeyRange.bound([docId, 0], [docId, Infinity])));
    return rows.map((r: { seq: number; data: unknown }) => ({ seq: r.seq, update: bytes(r.data) }));
  }

  async ack(docId: string, seq: number): Promise<void> {
    const tx = this.db.transaction("outbox", "readwrite");
    tx.objectStore("outbox").delete(IDBKeyRange.bound([docId, 0], [docId, seq]));
    await done(tx);
  }

  async getCursor(docId: string): Promise<Cursor | null> {
    const r = await req(this.db.transaction("cursors", "readonly").objectStore("cursors").get(docId));
    return r ? { pos: r.pos, hash: bytes(r.hash) } : null;
  }

  async setCursor(docId: string, c: Cursor, links: Cursor[] = []): Promise<void> {
    const tx = this.db.transaction(["cursors", "chain"], "readwrite");
    const chain = tx.objectStore("chain");
    for (const l of links) chain.put({ doc: docId, pos: l.pos, hex: toHex(l.hash) });
    tx.objectStore("cursors").put({ doc: docId, pos: c.pos, hash: c.hash });
    await done(tx);
  }

  async chainPos(docId: string, hash: Uint8Array): Promise<number | null> {
    const r = await req(this.db.transaction("chain", "readonly").objectStore("chain").index("hash").get([docId, toHex(hash)]));
    return r ? r.pos : null;
  }

  async close(): Promise<void> {
    this.db.close();
  }
}
