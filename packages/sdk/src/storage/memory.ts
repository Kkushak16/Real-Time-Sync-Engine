import { toHex } from "../protocol.js";
import type { Cursor, PendingUpdate, Storage, StoredDoc } from "./types.js";

/** In-memory Storage for tests and ephemeral docs. Nothing survives the process. */
export class MemoryStorage implements Storage {
  private nextId = 1;
  private updates = new Map<string, { id: number; data: Uint8Array }[]>();
  private snapshots = new Map<string, Uint8Array>();
  private outbox = new Map<string, PendingUpdate[]>();
  private seqs = new Map<string, number>();
  private cursors = new Map<string, Cursor>();
  private chain = new Map<string, Map<string, number>>(); // doc -> hash hex -> pos

  async load(docId: string): Promise<StoredDoc> {
    const list = this.updates.get(docId) ?? [];
    return {
      snapshot: this.snapshots.get(docId) ?? null,
      updates: list.map((u) => u.data),
      lastId: list.at(-1)?.id ?? 0,
    };
  }

  async appendRemote(docId: string, update: Uint8Array): Promise<number> {
    const id = this.nextId++;
    const list = this.updates.get(docId) ?? [];
    list.push({ id, data: update });
    this.updates.set(docId, list);
    return id;
  }

  async appendLocal(docId: string, update: Uint8Array) {
    const id = await this.appendRemote(docId, update);
    const seq = (this.seqs.get(docId) ?? 0) + 1;
    this.seqs.set(docId, seq);
    const q = this.outbox.get(docId) ?? [];
    q.push({ seq, update });
    this.outbox.set(docId, q);
    return { id, seq };
  }

  async compact(docId: string, snapshot: Uint8Array, upToId: number): Promise<void> {
    this.snapshots.set(docId, snapshot);
    this.updates.set(docId, (this.updates.get(docId) ?? []).filter((u) => u.id > upToId));
  }

  async pending(docId: string): Promise<PendingUpdate[]> {
    return [...(this.outbox.get(docId) ?? [])];
  }

  async ack(docId: string, seq: number): Promise<void> {
    this.outbox.set(docId, (this.outbox.get(docId) ?? []).filter((p) => p.seq > seq));
  }

  async getCursor(docId: string): Promise<Cursor | null> {
    return this.cursors.get(docId) ?? null;
  }

  async setCursor(docId: string, cursor: Cursor, links: Cursor[] = []): Promise<void> {
    let m = this.chain.get(docId);
    if (!m) this.chain.set(docId, (m = new Map()));
    for (const l of links) m.set(toHex(l.hash), l.pos);
    this.cursors.set(docId, cursor);
  }

  async chainPos(docId: string, hash: Uint8Array): Promise<number | null> {
    return this.chain.get(docId)?.get(toHex(hash)) ?? null;
  }

  async close(): Promise<void> {}
}
