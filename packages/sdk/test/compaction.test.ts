// Fleet-aware compaction on the CRDT side (spec §11, ADR-0004), without a relay.
import { describe, expect, it } from "vitest";
import { CrdtDoc } from "../src/doc.js";

const text = (d: CrdtDoc) => d.crdt.getText("t").toString();
const edit = (d: CrdtDoc, s: string, del = 0) => {
  const t = d.crdt.getText("t");
  if (del) t.delete(0, Math.min(del, t.length));
  t.insert(t.length, s);
  d.commit();
};
/** Capture local updates the way Replica queues them (one per commit). */
const recorder = (d: CrdtDoc) => {
  const out: Uint8Array[] = [];
  d.onLocalUpdate((u) => out.push(u));
  return out;
};
const sync = (from: CrdtDoc, to: CrdtDoc) => to.import(from.exportSince(to.version()));

describe("safe version", () => {
  it("is the current version with nothing queued, and drops to a queued update's dependencies", () => {
    const a = new CrdtDoc();
    edit(a, "one");
    expect(a.safeVersion([])).toEqual(a.version());
    const before = a.version();
    const queued = recorder(a);
    edit(a, " two");
    expect(a.safeVersion(queued)).toEqual(before); // the queued edit was made on top of `before`
    expect(CrdtDoc.covers(a.version(), a.safeVersion(queued))).toBe(true);
  });

  it("min and covers", () => {
    const a = new CrdtDoc(), b = new CrdtDoc();
    edit(a, "a");
    sync(a, b);
    edit(b, "b");
    const min = CrdtDoc.minVersion([a.version(), b.version()]);
    expect(min).toEqual(a.version());
    expect(CrdtDoc.covers(b.version(), min)).toBe(true);
    expect(CrdtDoc.covers(a.version(), b.version())).toBe(false);
  });
});

describe("shallow snapshots at the fleet's frontier", () => {
  function fleet() {
    const a = new CrdtDoc(), b = new CrdtDoc();
    edit(a, "shared start ");
    sync(a, b);
    const bQueue = recorder(b);
    edit(b, "[offline edit by b] "); // b goes offline with this queued
    for (let i = 0; i < 300; i++) edit(a, `line ${i} `, i % 3 === 0 ? 5 : 0); // a keeps editing, with deletes
    return { a, b, bQueue };
  }

  it("respecting a lagging replica: its queued edit still merges after compaction", () => {
    const { a, b, bQueue } = fleet();
    const root = CrdtDoc.minVersion([a.safeVersion([]), b.safeVersion(bQueue)]);
    const snap = a.shallowSnapshot(root)!;

    const c = new CrdtDoc(); // a new device starts from the snapshot
    c.import(c.updateFromSnapshot(snap)!);
    expect(text(c)).toBe(text(a));
    for (const u of bQueue) c.import(u); // b's edit arrives later through the log
    expect(text(c)).toContain("[offline edit by b]");

    const update = b.updateFromSnapshot(snap); // b catches up without the pruned entries
    expect(update).not.toBeNull();
    b.import(update!);
    a.import(b.exportSince(a.version()));
    expect(text(b)).toBe(text(c));
    expect(text(a)).toBe(text(c));
  });

  it("ignoring it (evicted) would break the merge, so the replica is told instead", () => {
    const { a, b, bQueue } = fleet();
    const snap = a.shallowSnapshot(a.safeVersion([]))!; // b left out of the frontier
    // The trade-off: b's old version held history back; without it the snapshot is smaller
    // (the base keeps every item, tombstones included, with its origins).
    const held = a.shallowSnapshot(CrdtDoc.minVersion([a.safeVersion([]), b.safeVersion(bQueue)]))!;
    expect(snap.length).toBeLessThan(held.length);
    const c = new CrdtDoc();
    c.import(c.updateFromSnapshot(snap)!);
    expect(b.updateFromSnapshot(snap)).toBeNull(); // b learns it was evicted
    // The base keeps every item with its origins, so even edits made before the root still merge
    // identically on a shallow replica (Loro could not place them; the protocol stays conservative).
    for (const u of bQueue) { c.import(u); a.import(u); }
    expect(text(c)).toBe(text(a));
  });

  it("a replica ahead of the snapshot in its own unsent edits still catches up", () => {
    const a = new CrdtDoc(), b = new CrdtDoc();
    edit(a, "x");
    sync(a, b);
    edit(a, "y");
    const snap = a.shallowSnapshot(b.version())!;
    edit(b, "z"); // not in the snapshot
    b.import(b.updateFromSnapshot(snap)!);
    expect(text(b)).toContain("y");
    expect(text(b)).toContain("z");
  });

  it("nothing to cut gives no snapshot", () => {
    const a = new CrdtDoc();
    edit(a, "x");
    expect(a.shallowSnapshot(new CrdtDoc().version())).toBeNull();
  });
});
