# ADR-0003: Zero-knowledge relay with signed, hash-chained updates

- Status: Accepted
- Date: 2026-12-23

## Context

Most sync servers can read every document they store. We want the relay operator to be unable to read content. We also want a tamper-evident history that anyone can verify.

Prior art: secsync relays E2E-encrypted Yjs and Automerge documents with encrypted snapshots and updates. We adopt its snapshot-plus-updates model. We add per-update signatures inside a hash chain and capability tokens. See [prior-art.md](../research/prior-art.md).

## Decision

1. **Content encryption.** Each document has a random 256-bit document key. Every CRDT update is sealed with XChaCha20-Poly1305 under that key, using a random 24-byte nonce. Associated data = `doc_id ‖ author_device_id ‖ seq`.
2. **Key distribution.** The document key is wrapped for each member's X25519 public key (libsodium `crypto_box_seal`). The relay stores the wrapped keys but cannot open them.
3. **Signing.** Every envelope is signed by the author device's Ed25519 key, covering the ciphertext, the header and `prev_hash`.
4. **Hash chain.** For each document, the relay's log is a chain: `hash_n = BLAKE2b(hash_{n-1} ‖ envelope_n)`. Clients verify the chain and the signatures without decrypting anything. The relay can verify them too.
5. **Readable metadata** (required for routing, compaction and limits): document id, device id, sequence number, version vector, byte size, timestamp. The threat model documents this leakage.

## Consequences

- (+) A relay database dump reveals no document content.
- (+) The audit log can be verified by third parties, which is useful for compliance.
- (−) No server-side search, indexing or rendering. These features must run on clients.
- (−) A lost key means lost data. Key backup and recovery must be designed (phase 3).
- (−) Removing a member requires rotating the document key: re-wrap the new key and seal future updates under it. Old ciphertext stays readable to the removed member if they kept it. The threat model documents this.
- (−) The relay cannot compact or filter by content. ADR-0004 and the partial-sync design work around this.
