// An agent's view of one document: read main, propose edits on a fork, learn the verdict (ADR-0005).
import {
  keyringFor, MemoryStorage, openFork, RelayConnection, Replica, type Keyring, type Proposal,
} from "@rtse/sdk";

export interface AgentConfig {
  url: string;
  /** A capability token with kind "agent" and `read` + `fork` (the relay refuses agents on main). */
  token: Uint8Array;
  deviceKey: CryptoKey;
  devicePublicKey: Uint8Array;
  doc: string;
  keys: Keyring;
  /** The LoroText container holding the document's text. Default "body" (the notes demo). */
  text?: string;
  /** Shown to humans in presence and fork names. Default "Claude". */
  name?: string;
}

export interface Edit {
  find: string;
  replace: string;
}

export interface ProposalSummary {
  fork: string;
  title: string;
  summary: string;
  state: string;
  by_agent: boolean;
}

export class AgentSession {
  readonly errors: unknown[] = [];
  private proposals = new Map<string, Proposal>();
  private open = new Map<string, { unpin: () => void; fork: Replica }>();

  private constructor(readonly cfg: AgentConfig, readonly relay: RelayConnection, readonly main: Replica) {}

  static async open(cfg: AgentConfig): Promise<AgentSession> {
    const main = await Replica.open({ docId: cfg.doc, storage: new MemoryStorage(), channel: false });
    let self: AgentSession | undefined;
    const relay = new RelayConnection({
      url: cfg.url, token: cfg.token, deviceKey: cfg.deviceKey, devicePublicKey: cfg.devicePublicKey, lock: false,
      onError: (e) => {
        self?.errors.push(e);
        console.error("[rtse-mcp]", e); // stderr: stdout carries the MCP protocol
      },
      onProposal: (p) => self?.onProposal(p),
    });
    self = new AgentSession(cfg, relay, main);
    await relay.attach(main, cfg.keys);
    relay.start();
    return self;
  }

  get name(): string {
    return this.cfg.name ?? "Claude";
  }

  /** The document's current text. */
  text(): string {
    return this.main.doc.loro.getText(this.cfg.text ?? "body").toString();
  }

  async ready(ms = 10_000): Promise<void> {
    await until(() => this.relay.isReady(this.cfg.doc), ms, () => {
      const last = this.errors.at(-1);
      return `not synced with the relay (status: ${this.relay.status})${last ? `; last error: ${last}` : ""}`;
    });
  }

  async read(): Promise<{ doc: string; text: string; proposals: ProposalSummary[] }> {
    await this.ready();
    return { doc: this.cfg.doc, text: this.text(), proposals: this.list() };
  }

  list(): ProposalSummary[] {
    return [...this.proposals.values()].map((p) => ({
      fork: p.fork, title: p.title, summary: p.summary, state: p.state, by_agent: p.kind === "agent",
    }));
  }

  /**
   * Apply `edits` to a new fork and ask the humans to review it. Main is never touched: a human
   * merges the fork (or not). Each `find` must occur exactly once in the current text.
   */
  async proposeEdit(title: string, summary: string, edits: Edit[]): Promise<{ fork: string; text: string }> {
    await this.ready();
    const before = this.text();
    let next = before;
    for (const e of edits) {
      const n = next.split(e.find).length - 1;
      if (n !== 1) throw new Error(`"${e.find}" occurs ${n} times; it must occur exactly once (include more surrounding text)`);
      next = next.replace(e.find, () => e.replace); // a function, so "$" in the replacement is literal
    }
    if (next === before) throw new Error("these edits change nothing");

    this.presence("editing", before.indexOf(edits[0].find));
    const base = this.main.doc.version();
    const fork = await openFork(this.main, `${slug(this.name)}-${randomHex(4)}`, new MemoryStorage());
    await this.relay.attach(fork, keyringFor(this.cfg.keys, fork.docId));
    fork.doc.loro.getText(this.cfg.text ?? "body").update(next);
    fork.commit();
    await until(async () => {
      await fork.flush();
      return (await fork.pending()).length === 0 && this.relay.isReady(fork.docId);
    }, 10_000, () => "the fork's edits did not reach the relay");

    // Keep the base from being compacted away until a human decides (spec §12).
    this.open.set(fork.docId, { unpin: this.relay.pin(this.cfg.doc, base), fork });
    this.relay.propose(this.cfg.doc, fork.docId, { title, summary, base });
    this.presence("waiting for review", -1);
    return { fork: fork.docId, text: next };
  }

  /** Wait until a human accepts or rejects `fork`. Returns the state ("open" on timeout). */
  async waitForReview(fork: string, ms: number): Promise<string> {
    await until(() => (this.proposals.get(fork)?.state ?? "open") !== "open", ms, () => "").catch(() => {});
    return this.proposals.get(fork)?.state ?? "open";
  }

  presence(status: string, caret: number): void {
    const data = new TextEncoder().encode(JSON.stringify({ name: this.name, caret, status }));
    this.relay.sendPresence(this.cfg.doc, data);
  }

  async close(): Promise<void> {
    for (const { fork } of this.open.values()) await fork.close();
    await this.relay.close();
    await this.main.close();
  }

  private onProposal(p: Proposal): void {
    this.proposals.set(p.fork, p);
    const mine = this.open.get(p.fork);
    if (mine && p.state !== "open") {
      mine.unpin();
      this.open.delete(p.fork);
      this.relay.detach(p.fork);
      void mine.fork.close();
    }
  }
}

async function until(check: () => boolean | Promise<boolean>, ms: number, why: () => string): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(why());
    await new Promise((r) => setTimeout(r, 25));
  }
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "agent";
const randomHex = (n: number) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => b.toString(16).padStart(2, "0")).join("");
