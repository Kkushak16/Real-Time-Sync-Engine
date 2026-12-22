// Exit test for phase 5: an MCP client (standing in for Claude) edits through the MCP tools;
// a human previews the live fork and accepts or rejects it.
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  Keyring, keyFromSeed, keyringFor, MemoryStorage, mintToken, openFork, previewMerge, publicKeyBytes, generateDeviceKey,
  RelayConnection, Replica, type Proposal,
} from "@rtse/sdk";
import { AgentSession } from "../src/agent.js";
import { createServer } from "../src/server.js";

const relayDir = resolve(fileURLToPath(new URL("../../../relay", import.meta.url)));
const goBin = process.env.GO ?? (existsSync("D:/go/bin/go.exe") ? "D:/go/bin/go.exe" : "go");
const dir = mkdtempSync(join(tmpdir(), "rtse-mcp-"));
const relayBin = join(dir, process.platform === "win32" ? "relay.exe" : "relay");
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
let root: Awaited<ReturnType<typeof keyFromSeed>>;
let relay: ChildProcess;
let url = "";
const cleanups: (() => Promise<unknown>)[] = [];

beforeAll(async () => {
  execFileSync(goBin, ["build", "-o", relayBin, "./cmd/relay"], { cwd: relayDir, stdio: "inherit" });
  root = await keyFromSeed(randomBytes(32));
  relay = spawn(relayBin, ["serve", "-addr", "127.0.0.1:0", "-db", join(dir, "r.db"), "-root-pub", hex(root.publicKey)]);
  url = await new Promise<string>((ok, fail) => {
    createInterface({ input: relay.stdout! }).on("line", (l) => l.startsWith("READY ") && ok(`ws://${l.slice(6)}`));
    relay.on("exit", (c) => fail(new Error(`relay exited ${c}`)));
  });
});
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});
afterAll(() => {
  relay?.kill();
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
  } catch {
    // shortcut: Windows can keep relay.exe locked after exit; harmless temp dir
  }
});

async function token(kind: "human" | "agent", can: string[]) {
  const key = await generateDeviceKey();
  const pub = await publicKeyBytes(key.publicKey);
  return { key, pub, token: await mintToken(root, { sub: pub, kind, docs: ["*"], can, exp: Math.floor(Date.now() / 1000) + 600 }) };
}

async function waitFor(check: () => boolean | Promise<boolean>, what: string, ms = 8000) {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** A human with the notes app open, plus an agent connected over MCP. */
async function setup(initial: string) {
  const doc = randomUUID();
  const keys = Keyring.create(doc);
  const h = await token("human", ["read", "write:main"]);
  const proposals: Proposal[] = [];
  const presence: { status?: string; kind?: string }[] = [];
  const main = await Replica.open({ docId: doc, storage: new MemoryStorage(), channel: false });
  const conn = new RelayConnection({
    url, token: h.token, deviceKey: h.key.privateKey, devicePublicKey: h.pub, lock: false,
    onProposal: (p) => proposals.push(p),
    onPresence: (_d, _f, data, kind) => presence.push({ ...JSON.parse(new TextDecoder().decode(data)), kind }),
  });
  await conn.attach(main, keys);
  conn.start();
  main.doc.loro.getText("body").insert(0, initial);
  main.commit();
  await waitFor(async () => { await main.flush(); return (await main.pending()).length === 0; }, "human's text on the relay");

  const a = await token("agent", ["read", "fork"]);
  const session = await AgentSession.open({
    url, token: a.token, deviceKey: a.key.privateKey, devicePublicKey: a.pub, doc,
    keys: new Keyring(doc, keys.entries(), keys.current), name: "Claude",
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createServer(session).connect(serverSide);
  const mcp = new Client({ name: "test-claude", version: "1.0.0" });
  await mcp.connect(clientSide);
  cleanups.push(() => conn.close(), () => main.close(), () => session.close(), () => mcp.close());

  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await mcp.callTool({ name, arguments: args });
    const body = (r.content as { text: string }[])[0].text;
    return { isError: !!r.isError, body, json: () => JSON.parse(body) };
  };

  /** The human's side of review: open the fork through the relay, preview, decide. */
  const review = async (fork: string, accept: boolean) => {
    await waitFor(() => proposals.some((p) => p.fork === fork && p.state === "open"), "proposal reaches the human");
    const f = await openFork(main, fork.split("~")[1], new MemoryStorage());
    await conn.attach(f, keyringFor(keys, f.docId));
    await waitFor(async () => ((await f.getCursor())?.pos ?? 0) >= 1, "the fork's edits reach the human");
    const preview = previewMerge(main.doc, f.doc);
    if (accept) await main.merge(preview.update);
    conn.resolve(doc, fork, accept ? "accepted" : "rejected");
    conn.detach(f.docId);
    await f.close();
    return preview;
  };
  return { doc, main, proposals, presence, call, review, mcp };
}

describe("MCP server: an agent edits through MCP, a human reviews (phase 5 exit test)", () => {
  it("lists its tools", async () => {
    const { mcp } = await setup("x");
    const names = (await mcp.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual(["list_proposals", "propose_edit", "read_document", "wait_for_review"]);
  });

  it("propose -> human previews the live fork -> accepts -> the agent sees the merged text", async () => {
    const { main, proposals, presence, call, review } = await setup("The quick brown fox jumps.");
    expect((await call("read_document")).json().text).toBe("The quick brown fox jumps.");

    const r = await call("propose_edit", { title: "Colour fix", summary: "brown -> red", edits: [{ find: "brown", replace: "red" }] });
    expect(r.isError).toBe(false);
    const { fork } = r.json();
    expect(main.doc.loro.getText("body").toString()).toBe("The quick brown fox jumps."); // main untouched until review
    await waitFor(() => presence.some((p) => p.kind === "agent" && p.status === "editing"), "agent presence");
    await waitFor(() => proposals.some((p) => p.fork === fork), "proposal reaches the human");
    expect(proposals.find((p) => p.fork === fork)).toMatchObject({ kind: "agent", title: "Colour fix", summary: "brown -> red" });

    const preview = await review(fork, true);
    expect(preview.before).toEqual({ body: "The quick brown fox jumps." });
    expect(preview.after).toEqual({ body: "The quick red fox jumps." });

    const verdict = (await call("wait_for_review", { fork, timeout_seconds: 10 })).json();
    expect(verdict).toMatchObject({ state: "accepted", text: "The quick red fox jumps." });
    expect(main.doc.loro.getText("body").toString()).toBe("The quick red fox jumps.");
    expect((await call("list_proposals")).json()).toEqual([expect.objectContaining({ fork, state: "accepted", by_agent: true })]);
  });

  it("a rejected proposal leaves the document as it was", async () => {
    const { main, call, review } = await setup("Keep this sentence.");
    const { fork } = (await call("propose_edit", { title: "Rewrite", edits: [{ find: "Keep", replace: "Delete" }] })).json();
    await review(fork, false);
    expect((await call("wait_for_review", { fork, timeout_seconds: 10 })).json().state).toBe("rejected");
    expect(main.doc.loro.getText("body").toString()).toBe("Keep this sentence.");
    expect((await call("read_document")).json().text).toBe("Keep this sentence.");
  });

  it("explains edits it cannot apply, and changes nothing", async () => {
    const { proposals, call } = await setup("a b a");
    const missing = await call("propose_edit", { title: "x", edits: [{ find: "zzz", replace: "y" }] });
    expect(missing).toMatchObject({ isError: true });
    expect(missing.body).toContain("occurs 0 times");
    const twice = await call("propose_edit", { title: "x", edits: [{ find: "a", replace: "y" }] });
    expect(twice.body).toContain("occurs 2 times");
    expect(proposals).toEqual([]);
  });
});
