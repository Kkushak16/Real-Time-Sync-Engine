import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { CrdtDoc } from "../src/doc.js";

// One random edit on a text, a map or a list. Positions are fractions so they stay valid.
const edit = fc.oneof(
  fc.record({ k: fc.constant("ins" as const), at: fc.double({ min: 0, max: 1, noNaN: true }), s: fc.string({ minLength: 1, maxLength: 4 }) }),
  fc.record({ k: fc.constant("del" as const), at: fc.double({ min: 0, max: 1, noNaN: true }), n: fc.integer({ min: 1, max: 3 }) }),
  fc.record({ k: fc.constant("set" as const), key: fc.constantFrom("a", "b", "c"), v: fc.integer() }),
  fc.record({ k: fc.constant("push" as const), v: fc.integer() }),
  fc.record({ k: fc.constant("pop" as const), at: fc.double({ min: 0, max: 1, noNaN: true }) }),
);
type Edit = typeof edit extends fc.Arbitrary<infer T> ? T : never;

function apply(d: CrdtDoc, e: Edit) {
  const text = d.loro.getText("t");
  const list = d.loro.getList("l");
  const pos = (len: number, at: number) => Math.min(len, Math.floor(at * (len + 1)));
  switch (e.k) {
    case "ins": text.insert(pos(text.length, e.at), e.s); break;
    case "del": if (text.length) { const p = Math.min(text.length - 1, pos(text.length, e.at)); text.delete(p, Math.min(e.n, text.length - p)); } break;
    case "set": d.loro.getMap("m").set(e.key, e.v); break;
    case "push": list.push(e.v); break;
    case "pop": if (list.length) list.delete(Math.min(list.length - 1, pos(list.length, e.at)), 1); break;
  }
  d.commit();
}

// Touching a root container (getText etc.) shows it as empty in toJSON on that copy only;
// it carries no ops, so empty roots are ignored when comparing state.
const state = (d: CrdtDoc) =>
  JSON.stringify(
    Object.fromEntries(
      Object.entries(d.toJSON() as Record<string, unknown>)
        .filter(([, v]) => !(v === "" || (Array.isArray(v) && !v.length) || (typeof v === "object" && v && !Object.keys(v).length)))
        .sort(([a], [b]) => a.localeCompare(b)),
    ),
  );

function replicas(n: number) {
  return Array.from({ length: n }, (_, i) => {
    const d = new CrdtDoc();
    d.loro.setPeerId(BigInt(i + 1)); // deterministic, so fast-check can replay and shrink
    return d;
  });
}

const cmd = (n: number) =>
  fc.oneof(
    { weight: 3, arbitrary: fc.record({ c: fc.constant("edit" as const), r: fc.nat(n - 1), e: edit }) },
    { weight: 1, arbitrary: fc.record({ c: fc.constant("sync" as const), from: fc.nat(n - 1), to: fc.nat(n - 1) }) },
  );

describe("convergence (property)", () => {
  it("partial syncs followed by a full exchange: every replica ends identical", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 2, max: 5 }).chain((n) => fc.tuple(fc.constant(n), fc.array(cmd(n), { maxLength: 60 }))),
        ([n, cmds]) => {
          const docs = replicas(n);
          for (const c of cmds) {
            if (c.c === "edit") apply(docs[c.r], c.e);
            else docs[c.to].import(docs[c.from].exportSince(docs[c.to].version()));
          }
          for (const a of docs) for (const b of docs) if (a !== b) b.import(a.exportSince(b.version()));
          const first = state(docs[0]);
          for (const d of docs) expect(state(d)).toBe(first);
        },
      ),
      { numRuns: 200 },
    );
  });

  it("all updates delivered in any order, with duplicates: a fresh replica matches the authors", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 2, max: 4 }).chain((n) =>
          fc.tuple(fc.constant(n), fc.array(fc.record({ r: fc.nat(n - 1), e: edit }), { minLength: 1, maxLength: 40 })),
        ),
        fc.infiniteStream(fc.nat()),
        ([n, edits], rand) => {
          const docs = replicas(n);
          const log: Uint8Array[] = [];
          docs.forEach((d) => d.onLocalUpdate((u) => log.push(u)));
          // Authors sync as they go, so later edits causally depend on earlier ones.
          for (const { r, e } of edits) {
            for (const o of docs) if (o !== docs[r]) docs[r].import(o.exportSince(docs[r].version()));
            apply(docs[r], e);
          }
          for (const a of docs) for (const b of docs) if (a !== b) b.import(a.exportSince(b.version()));

          const it = rand[Symbol.iterator]();
          const next = () => it.next().value as number;
          const shuffled = [...log, ...log.filter(() => next() % 3 === 0)]; // some duplicates
          for (let i = shuffled.length - 1; i > 0; i--) {
            const j = next() % (i + 1);
            [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
          }
          const fresh = new CrdtDoc();
          for (const u of shuffled) fresh.import(u);
          expect(state(fresh)).toBe(state(docs[0]));
        },
      ),
      { numRuns: 200 },
    );
  });
});

describe("CrdtDoc", () => {
  it("fork is independent until merged", () => {
    const main = new CrdtDoc();
    main.loro.getText("t").insert(0, "hello");
    main.commit();
    const base = main.version();
    const fork = main.fork();
    fork.loro.getText("t").insert(5, " world");
    fork.commit();
    expect(main.loro.getText("t").toString()).toBe("hello");
    main.import(fork.exportSince(base));
    expect(main.loro.getText("t").toString()).toBe("hello world");
  });

  it("exportSince sends only what is missing", () => {
    const a = new CrdtDoc();
    a.loro.getText("t").insert(0, "x".repeat(2000));
    a.commit();
    const b = new CrdtDoc();
    b.import(a.exportSince());
    a.loro.getText("t").insert(0, "y");
    a.commit();
    expect(a.exportSince(b.version()).byteLength).toBeLessThan(a.exportSince().byteLength / 10);
  });
});
