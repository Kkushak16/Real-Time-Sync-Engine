import { describe, expect, it } from "vitest";
import { forkId, mainDoc, openFork, previewMerge } from "../src/agents.js";
import { Keyring, keyringFor, openProposal, sealProposal } from "../src/crypto.js";
import { CrdtDoc } from "../src/doc.js";
import { Replica } from "../src/replica.js";
import { MemoryStorage } from "../src/storage/memory.js";

const open = (docId: string, storage = new MemoryStorage()) => Replica.open({ docId, storage, channel: false });
const text = (r: Replica | CrdtDoc) => ("doc" in r ? r.doc : r).loro.getText("body").toString();
const write = (r: Replica, s: string) => {
  r.doc.loro.getText("body").update(s);
  r.commit();
};

describe("forks (spec §12)", () => {
  it("fork ids", () => {
    expect(forkId("notes", "claude-1")).toBe("notes~claude-1");
    expect(mainDoc("notes~claude-1")).toBe("notes");
    expect(mainDoc("notes")).toBe("notes");
    for (const [d, n] of [["", "a"], ["a~b", "c"], ["a", ""], ["a", "b~c"]]) expect(() => forkId(d, n)).toThrow();
  });

  it("a fork starts from main's state, and only its own edits are queued", async () => {
    const main = await open("d");
    write(main, "hello world");
    const fork = await openFork(main, "agent", new MemoryStorage());
    expect(text(fork)).toBe("hello world");
    expect(await fork.pending()).toHaveLength(0); // main's state is not sent to the fork's log
    write(fork, "hello brave world");
    await fork.flush();
    expect(await fork.pending()).toHaveLength(1);
  });

  it("preview shows the merge; accepting queues it as the reviewer's own update", async () => {
    const main = await open("d");
    write(main, "one two three");
    await main.flush();
    const fork = await openFork(main, "agent", new MemoryStorage());
    write(fork, "one TWO three");
    write(main, "zero one two three"); // main moves on while the fork is open

    const p = previewMerge(main.doc, fork.doc);
    expect(p.before).toEqual({ body: "zero one two three" });
    expect(p.after).toEqual({ body: "zero one TWO three" }); // three-way: both changes kept
    expect(p.diff.some(([id, d]) => id.includes("body") && d.type === "text")).toBe(true);
    expect(text(main)).toBe("zero one two three"); // preview changes nothing

    await main.flush();
    const queued = (await main.pending()).length;
    await main.merge(p.update);
    expect(text(main)).toBe("zero one TWO three");
    const pending = await main.pending();
    expect(pending).toHaveLength(queued + 1);

    // Another replica of main that receives only the queued update ends up the same.
    const other = await open("d");
    other.doc.importBatch(pending.map((x) => x.update));
    expect(text(other)).toBe("zero one TWO three");

    await main.merge(p.update); // merging again changes nothing and queues nothing
    expect(await main.pending()).toHaveLength(queued + 1);
  });

  it("a shallow main (compacted at the fork's base) can still preview and merge", async () => {
    const full = await open("d");
    write(full, "base text");
    const base = full.doc.version();
    const fork = await openFork(full, "agent", new MemoryStorage());
    write(fork, "base text, improved");
    const main = await open("d");
    main.doc.import(full.doc.shallowSnapshot(base)!); // what a new device gets after compaction pinned at base
    expect(main.doc.loro.isShallow()).toBe(true);
    const p = previewMerge(main.doc, fork.doc);
    await main.merge(p.update);
    expect(text(main)).toBe("base text, improved");
  });
});

describe("proposal encryption", () => {
  const ring = Keyring.create("d");
  const from = new Uint8Array(32).fill(1);
  const info = { title: "Fix typo", summary: "two -> TWO", base: new Uint8Array([1, 2, 3]) };

  it("round-trips, and binds the fork and the sender", () => {
    const sealed = sealProposal(ring, from, "d~a", info);
    expect(openProposal(ring, from, "d~a", sealed)).toEqual(info);
    expect(() => openProposal(ring, from, "d~b", sealed)).toThrow();
    expect(() => openProposal(ring, new Uint8Array(32).fill(2), "d~a", sealed)).toThrow();
    expect(() => openProposal(Keyring.create("d"), from, "d~a", sealed)).toThrow();
  });

  it("a fork uses its document's keys under its own id", () => {
    const f = keyringFor(ring, "d~a");
    expect(f.doc).toBe("d~a");
    expect(f.key(f.current)).toEqual(ring.key(ring.current));
  });
});
