# Prior art and positioning

The claims check (2026-12-23) found real projects close to ours. We state them plainly, and we do not claim to be first where we are not.

## Closest projects

| Project | What it does | Overlap with us | Where we differ |
|---|---|---|---|
| **secsync** (Nik Graf) | Relays E2E-encrypted CRDTs (Yjs, Automerge) through a central service. Uses encrypted snapshots plus updates and ephemeral messages; the relay cannot inject data. Beta; last push Sep 2024. | Zero-knowledge relay; encrypted snapshots | It compacts when keys rotate. We compact at the **stable frontier** computed from every replica's version vector, under a configurable policy. We add a hash-chained audit log, capability tokens, agent principals, partial sync and Loro. |
| **Zed DeltaDB / Delta** | Operation-level version control for code. Every edit has a stable identity; agent conversations are linked to the edits they produced; built on CRDT worktrees. Public beta (2026). | Agents as collaborators on a CRDT; edit-level history | It is a product for code inside Zed, not an embeddable engine. Its relay is not zero-knowledge. Our agents are **restricted by capability to forks** and need human merge approval. |
| **any-sync** (Anytype) | P2P sync protocol: a CRDT-based DAG of signed changes, with sync and consensus nodes. | Signed changes; E2E | A different architecture (consensus nodes, its own data model). Worth studying for its key management. |
| **Linear sync engine** | Object graph plus IndexedDB, with background sync and on-demand loading. | Local-first feel; partial loading | Server-authoritative; the server reads all data. |
| **tldraw sync** | Server-authoritative optimistic rebase, closer to git than to a CRDT mesh. | Real-time collaboration | Server-authoritative; not E2E. |

## Our honest claim

> No single feature here is new. The contribution is making **all of them work together**:
> - the relay never sees plaintext;
> - history still gets compacted automatically and safely;
> - AI agents work under scoped capabilities, only on forks;
> - every change is signed and chain-verifiable;
> - clients sync only the documents they need.

## Follow-ups

- ~~Read secsync's architecture doc before phase 3.~~ Done: see ADR-0008 (secsync leaves key exchange and rotation out of scope; its server can cut a user out undetected).
- ~~Read the any-sync key management design before phase 3.~~ Done: read key wrapped per member, rotated by a "Change Read Key" ACL record (ADR-0008).
- Watch Zed Delta's public beta. Note how it shows agent edits for review (phase 5 UI ideas).

Sources: [secsync docs](https://deploy-preview-115--secsync.netlify.app/docs/architecture-design), [secsync talk](https://speakerdeck.com/nikgraf/secsync-utility-to-persit-and-relay-end-to-end-encrypted-crdts), [NLnet Naisho](https://nlnet.nl/project/Naisho/), [Zed DeltaDB](https://zed.dev/blog/introducing-deltadb), [Zed Delta](https://zed.dev/blog/introducing-delta), [any-sync](https://pkg.go.dev/github.com/anyproto/any-sync@v0.9.4), [Linear](https://linear.app/blog/scaling-the-linear-sync-engine), [tldraw sync analysis](https://grida.co/docs/wg/research/crdt/tldraw), [secsync specification](https://deploy-preview-44--secsync.netlify.app/docs/specification), [any-sync access control](https://sync.any.org/access-control/).
