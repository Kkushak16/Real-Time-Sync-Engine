// Partial sync (spec §13, ADR-0009). A workspace is many documents plus one encrypted index of
// them. A device syncs the index and a window of the most recently updated documents; any other
// document is fetched when opened. The relay sees "<workspace>/<tag>" ids, never names or titles.
import { docTag, keyringFor, type Keyring } from "./crypto.js";
import type { RelayConnection, RelayError } from "./relay.js";
import { Replica } from "./replica.js";
import type { Storage } from "./storage/types.js";

/** One document as the index lists it. */
export interface WorkspaceEntry {
  name: string;
  title: string;
  updated: number; // ms since epoch, set by the writer; orders the window
}

export interface WorkspaceOptions {
  /** Workspace id: the relay-visible prefix of every document id. No "/" or "~". */
  id: string;
  /** The workspace's key ring (any document id); every document in it uses these keys. */
  keys: Keyring;
  storage: Storage;
  relay: RelayConnection;
  /** How many of the most recently updated documents stay synced. Default 50. */
  window?: number;
  onError?: (name: string, err: RelayError) => void;
  /** Share documents with this device's other tabs (BroadcastChannel). Default false. */
  tabs?: boolean;
}

const INDEX = "\u0000index"; // the index's own name; no user name can start with NUL

export class Workspace {
  private docs = new Map<string, Replica>(); // attached: window + opened
  private opened = new Set<string>(); // kept attached outside the window
  private pending = new Map<string, Promise<Replica>>();
  private size: number;
  private refreshing: Promise<void> = Promise.resolve();

  private constructor(readonly index: Replica, private opts: WorkspaceOptions) {
    this.size = opts.window ?? 50;
  }

  static async open(opts: WorkspaceOptions): Promise<Workspace> {
    if (!opts.id || /[/~]/.test(opts.id)) throw new Error('workspace ids are non-empty, without "/" or "~"');
    const id = docTag(opts.keys, opts.id, INDEX);
    const index = await Replica.open({ docId: id, storage: opts.storage, channel: opts.tabs ? undefined : false });
    const ws = new Workspace(index, opts);
    await opts.relay.attach(index, keyringFor(opts.keys, id), (e) => opts.onError?.(INDEX, e));
    index.doc.loro.subscribe(() => void ws.refresh()); // a new or updated entry can move the window
    await ws.refresh();
    return ws;
  }

  /** The relay-visible id of document `name`. */
  docId(name: string): string {
    return docTag(this.opts.keys, this.opts.id, name);
  }

  /** Every document in the workspace, most recently updated first. */
  list(): WorkspaceEntry[] {
    const docs = this.index.doc.loro.getMap("docs").toJSON() as Record<string, { title: string; updated: number }>;
    return Object.entries(docs)
      .map(([name, e]) => ({ name, title: e.title, updated: e.updated }))
      .sort((a, b) => b.updated - a.updated || (a.name < b.name ? -1 : 1));
  }

  /** The names currently synced: the window plus documents opened with `open`. */
  synced(): string[] {
    return [...this.docs.keys()];
  }

  /** Add or bump document `name` in the index (call after editing it). */
  touch(name: string, title?: string, updated = Date.now()): void {
    this.touchAll([{ name, title, updated }]);
  }

  /** Add or update many index entries as one update (an import). Keep one batch under ~1 MiB. */
  touchAll(entries: { name: string; title?: string; updated?: number }[]): void {
    const docs = this.index.doc.loro.getMap("docs");
    for (const e of entries) {
      if (!e.name || e.name.startsWith("\u0000")) throw new Error("document names are non-empty and do not start with NUL");
      const prev = docs.get(e.name) as { title: string } | undefined;
      docs.set(e.name, { title: e.title ?? prev?.title ?? e.name, updated: e.updated ?? Date.now() });
    }
    this.index.commit();
  }

  /** Sync document `name` (fetched on demand if outside the window) until `close(name)`. */
  async open(name: string): Promise<Replica> {
    this.opened.add(name);
    return this.attach(name);
  }

  /** Stop keeping `name` synced; it stays synced while it is in the window. */
  close(name: string): void {
    this.opened.delete(name);
    void this.refresh();
  }

  /** Change the window size. */
  setWindow(size: number): Promise<void> {
    this.size = size;
    return this.refresh();
  }

  /** Attach the window and opened documents, detach the rest. Serialized. */
  refresh(): Promise<void> {
    this.refreshing = this.refreshing.then(async () => {
      const want = new Set([...this.list().slice(0, this.size).map((e) => e.name), ...this.opened]);
      for (const [name, r] of this.docs) {
        if (want.has(name)) continue;
        this.docs.delete(name);
        this.opts.relay.detach(r.docId);
        await r.close();
      }
      await Promise.all([...want].map((n) => this.attach(n)));
    });
    return this.refreshing;
  }

  private attach(name: string): Promise<Replica> {
    const have = this.docs.get(name);
    if (have) return Promise.resolve(have);
    let p = this.pending.get(name);
    if (!p) {
      p = (async () => {
        const id = this.docId(name);
        const r = await Replica.open({ docId: id, storage: this.opts.storage, channel: this.opts.tabs ? undefined : false });
        await this.opts.relay.attach(r, keyringFor(this.opts.keys, id), (e) => this.opts.onError?.(name, e));
        this.docs.set(name, r);
        return r;
      })().finally(() => this.pending.delete(name));
      this.pending.set(name, p);
    }
    return p;
  }
}
