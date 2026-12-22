import { DatabaseSync } from "node:sqlite";
import type { Cursor, PendingUpdate, Storage, StoredDoc } from "./types.js";

/** Node Storage on the built-in `node:sqlite` (Node >= 22.5). No native dependency. */
export class SqliteStorage implements Storage {
  private db: DatabaseSync;

  constructor(path = ":memory:") {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS updates (id INTEGER PRIMARY KEY AUTOINCREMENT, doc TEXT NOT NULL, data BLOB NOT NULL);
      CREATE INDEX IF NOT EXISTS updates_doc ON updates (doc, id);
      CREATE TABLE IF NOT EXISTS snapshots (doc TEXT PRIMARY KEY, data BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS outbox (doc TEXT NOT NULL, seq INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (doc, seq));
      CREATE TABLE IF NOT EXISTS seqs (doc TEXT PRIMARY KEY, last INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS cursors (doc TEXT PRIMARY KEY, pos INTEGER NOT NULL, hash BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS chain (doc TEXT NOT NULL, pos INTEGER NOT NULL, hash BLOB NOT NULL, PRIMARY KEY (doc, pos));
      CREATE INDEX IF NOT EXISTS chain_hash ON chain (doc, hash);
    `);
  }

  private tx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  async load(docId: string): Promise<StoredDoc> {
    return this.tx(() => {
      const snap = this.db.prepare("SELECT data FROM snapshots WHERE doc = ?").get(docId) as { data: Uint8Array } | undefined;
      const rows = this.db.prepare("SELECT id, data FROM updates WHERE doc = ? ORDER BY id").all(docId) as { id: number; data: Uint8Array }[];
      return { snapshot: snap?.data ?? null, updates: rows.map((r) => r.data), lastId: rows.at(-1)?.id ?? 0 };
    });
  }

  private insertUpdate(docId: string, update: Uint8Array): number {
    return Number(this.db.prepare("INSERT INTO updates (doc, data) VALUES (?, ?)").run(docId, update).lastInsertRowid);
  }

  async appendRemote(docId: string, update: Uint8Array): Promise<number> {
    return this.insertUpdate(docId, update);
  }

  async appendLocal(docId: string, update: Uint8Array) {
    return this.tx(() => {
      const id = this.insertUpdate(docId, update);
      const { last } = this.db
        .prepare("INSERT INTO seqs (doc, last) VALUES (?, 1) ON CONFLICT (doc) DO UPDATE SET last = last + 1 RETURNING last")
        .get(docId) as { last: number };
      this.db.prepare("INSERT INTO outbox (doc, seq, data) VALUES (?, ?, ?)").run(docId, last, update);
      return { id, seq: last };
    });
  }

  async compact(docId: string, snapshot: Uint8Array, upToId: number): Promise<void> {
    this.tx(() => {
      this.db.prepare("INSERT INTO snapshots (doc, data) VALUES (?, ?) ON CONFLICT (doc) DO UPDATE SET data = excluded.data").run(docId, snapshot);
      this.db.prepare("DELETE FROM updates WHERE doc = ? AND id <= ?").run(docId, upToId);
    });
  }

  async pending(docId: string): Promise<PendingUpdate[]> {
    const rows = this.db.prepare("SELECT seq, data FROM outbox WHERE doc = ? ORDER BY seq").all(docId) as { seq: number; data: Uint8Array }[];
    return rows.map((r) => ({ seq: r.seq, update: r.data }));
  }

  async ack(docId: string, seq: number): Promise<void> {
    this.db.prepare("DELETE FROM outbox WHERE doc = ? AND seq <= ?").run(docId, seq);
  }

  async getCursor(docId: string): Promise<Cursor | null> {
    const r = this.db.prepare("SELECT pos, hash FROM cursors WHERE doc = ?").get(docId) as { pos: number; hash: Uint8Array } | undefined;
    return r ? { pos: r.pos, hash: r.hash } : null;
  }

  async setCursor(docId: string, c: Cursor, links: Cursor[] = []): Promise<void> {
    this.tx(() => {
      const link = this.db.prepare("INSERT OR REPLACE INTO chain (doc, pos, hash) VALUES (?, ?, ?)");
      for (const l of links) link.run(docId, l.pos, l.hash);
      this.db.prepare("INSERT INTO cursors (doc, pos, hash) VALUES (?, ?, ?) ON CONFLICT (doc) DO UPDATE SET pos = excluded.pos, hash = excluded.hash").run(docId, c.pos, c.hash);
    });
  }

  async chainPos(docId: string, hash: Uint8Array): Promise<number | null> {
    const r = this.db.prepare("SELECT pos FROM chain WHERE doc = ? AND hash = ?").get(docId, hash) as { pos: number } | undefined;
    return r?.pos ?? null;
  }

  async close(): Promise<void> {
    this.db.close();
  }
}
