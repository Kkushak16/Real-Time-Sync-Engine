# ADR-0009: Partial sync with an encrypted index and MAC-tagged document ids

- Status: Accepted
- Date: 2026-12-24

## Context

A workspace can hold thousands of documents. Syncing all of them costs bandwidth, memory and storage on every device. A device usually needs the few documents a person is working on. The relay must still not learn titles, names, or how documents relate.

## Decision

1. **Workspace ids.** Every document of workspace `w` has the relay id `w/<tag>`. The tag is the first 128 bits of `BLAKE2b-keyed(tagKey, CBOR{w, n})`, where `n` is the document's name and `tagKey = BLAKE2b-keyed(K₀, "rtse/doctag/v1")`. `K₀` is the workspace key ring's oldest epoch. Every member derives the same id without a lookup, and ids stay stable across key rotation.
2. **Encrypted index.** The index is itself a document of the workspace (the name `"\0index"`). It maps each name to `{title, updated}`. It is encrypted and signed like every other document, so the relay cannot tell it apart from the others by its id.
3. **Recency window.** A device syncs the index, the `N` most recently updated documents (default 50) and any document it opened explicitly. Any other document is fetched on demand when opened. When the index changes, the window is recomputed: documents that enter it are subscribed, and those that leave it are unsubscribed.
4. **Workspace grant.** A token entry `w/*` covers every `w/<tag>` document and its forks. One token serves a 10k-document workspace.
5. **No new frames.** The window is a set of ordinary `SUBSCRIBE`s and `UNSUBSCRIBE`s, and the relay's subscription cap (500) bounds it. This answers the v0.5 open question: collections and windows need no new `SUBSCRIBE` shape.

## Consequences

- The relay learns that documents belong to the same workspace (the shared prefix), and how many there are. It also sees which documents a device subscribes to and when. It does not learn names, titles, or the index's contents.
- A removed member keeps `K₀`, so it can still compute the tags of names it guesses. It cannot read content written after rotation.
- The order of the window comes from `updated` timestamps written by members. A member can push a document into everyone's window by writing a future timestamp. That costs bandwidth only, never correctness.
- Documents stay independent CRDTs, so convergence per document is unchanged. Cross-document transactions are out of scope.
- One shared key ring encrypts the whole workspace. Per-document keys inside a workspace (finer sharing) are deferred.
