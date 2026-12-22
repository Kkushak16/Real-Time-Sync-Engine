# ADR 0008: End-to-end encryption, envelope signatures and key management

Status: accepted, 2026-12-23 (phase 3). Implements ADR 0003 (zero-knowledge relay). Protocol v0.3.

## Context

Up to phase 2, the relay stored CRDT updates in plaintext and only the hash chain protected integrity. Phase 3 has to make the relay unable to read or forge content, keep the phase 2 properties (idempotent retransmits, rollback detection), and let members join, leave and recover keys.

## Decision

1. **Cipher: XChaCha20-Poly1305** (`@noble/ciphers`, audited, same author as `@noble/hashes`, which we already use). WebCrypto has no XChaCha, and AES-GCM's 96-bit random nonces are uncomfortable at scale. Associated data is canonical CBOR `{doc, device, seq, key}`, so the relay cannot move a ciphertext to another doc, author, seq or epoch.
2. **Synthetic nonce.** `nonce = BLAKE2b-192(key = nonce_key, AD ‖ plaintext)`, where `nonce_key = BLAKE2b-256(key = doc_key, "rtse/nonce/v1")`.
   - A retransmit encrypts to the *same* bytes, so the relay's dedup on `(doc, device, seq, ct)` (protocol v0.2) keeps working without the client storing ciphertexts.
   - Two different plaintexts never share a nonce, even if a bug ever reuses a `seq`. A random nonce would break dedup; a counter nonce would make seq reuse catastrophic.
   - Cost: identical (AD, plaintext) pairs produce identical ciphertexts. AD contains a unique seq, so this only happens for real retransmits.
3. **Signatures: Ed25519 over `"rtse/env/v1" ‖ canonical CBOR of every envelope field except sig`.** It uses the device key that already authenticates the connection, through WebCrypto with a non-extractable private key. The relay verifies too, so its log holds only signed entries, and **anyone can audit the log without keys** (`relay audit`).
4. **Fork detection on the client.** Each client stores the chain hashes it verified. An envelope's `prev_hash` must be genesis or one of those hashes, at an earlier position. If the relay shows two members different histories, the first entry that crosses from one branch to the other is detected (kind `fork`).
5. **Key epochs.** A `Keyring` holds 256-bit document keys by epoch (u32 ≥ 1). New updates use the current epoch, and old entries stay readable. **Removing a member = rotate** (new random key), share the new ring with the remaining members, and let the removed member's token expire. Entries under an epoch a device lacks stop that doc with kind `key` until the key arrives.
6. **Sharing keys: anonymous sealed box over X25519** (WebCrypto `X25519` + BLAKE2b KDF + XChaCha20-Poly1305), in the shape of libsodium's `crypto_box_seal`. Each device has a separate X25519 box key, because WebCrypto cannot convert a non-extractable Ed25519 key.
7. **Recovery (threat model T12): a recovery key.** It is a 32-byte secret the user writes down. `boxKeyFromSeed` turns it into an X25519 key pair; the keyring is sealed to its public key, and the sealed blob can be stored anywhere, relay included. Other members can also re-seal the ring for a user's new device.
8. **Presence** is encrypted under the current epoch with a random nonce (it is never retransmitted). The AD includes the `from` the relay sets, so a relay that changes the sender makes decryption fail.

## Retention (design only; needs phase 4)

A retention policy ("delete history older than N days") cannot just delete log entries: a new device needs the full state. So retention = a **compaction snapshot** (phase 4) that replaces entries up to the stable frontier, after which the relay deletes those entries. The snapshot is encrypted and signed like an update. The chain continues from the snapshot's hash, so the keyless audit still verifies from the snapshot on. This lands with phase 4, because it depends on the stable frontier.

## Alternatives rejected

- **Plaintext mode / optional encryption.** `attach` requires a Keyring: secure by default, with no flag to forget.
- **MLS / Double Ratchet.** Strong post-compromise security, but heavy and built for messaging. Epoch keys are the same level as secsync and any-sync. MLS stays out of scope (threat model).
- **Sign the hash of (nonce, ct, public data), as secsync does.** It is equivalent in strength. Signing the canonical CBOR directly avoids a second encoding scheme, and both languages already produce byte-identical CBOR (shared vectors).
- **Relay-side key directory.** Deferred. The relay could store sealed keyrings (they are opaque), but phase 3 keeps delivery in the app (invite links, recovery blobs).

## Prior art

- **secsync** encrypts with XChaCha20-Poly1305 and signs a hash of ciphertext, nonce and public data. It leaves key exchange and rotation out of scope, and its README notes that the server can cut a user out undetected.
- **any-sync** wraps a read key per member, and a "Change Read Key" ACL record rotates it.
- **Our additions:** synthetic nonces that keep relay dedup, a hash chain with rollback and fork detection, epoch rotation with sealed-box sharing, a recovery key, and a keyless audit.
- **Shared limit:** a relay that partitions members *forever* is still undetectable without out-of-band head comparison.

## Consequences

- Envelope gains `key`; `nonce`, `ct` and `sig` are now mandatory. This is protocol v0.3, and v0.2 envelopes are rejected (4422).
- New SDK dependency: `@noble/ciphers`.
- Storage gains chain links (`setCursor(..., links)`, `chainPos`); IndexedDB schema v3.
- The relay does one Ed25519 verification per update (not benchmarked yet).
