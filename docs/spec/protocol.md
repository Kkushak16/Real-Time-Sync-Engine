# Sync Protocol v0.9

Status: **frozen 2026-12-25 (v0.7).** Changes need a new version and a changelog entry. Implemented by `relay/` (Go) and `packages/sdk` (TypeScript). The two implementations are checked against shared test vectors in [`vectors.json`](vectors.json).

## 1. Transport

- WebSocket, binary messages only. One connection per device; documents are multiplexed.
- Each message is one frame: `u8 type ‖ u32 length (big-endian) ‖ body`. The body is CBOR (RFC 8949).
- Both sides encode canonically: shortest lengths, map keys sorted shorter-first, then bytewise. Go and TS produce identical bytes. Decoders reject duplicate map keys.
- A frame larger than the relay's limit (default 1 MiB) closes the connection with `4413`.

## 2. Identifiers

| Name | Format |
|---|---|
| `doc` | UTF-8 string, 1–128 bytes. **The relay sees it.** Apps should use random ids, not titles (threat model). A main document id contains no `~`; `<doc>~<name>` is fork `name` of `doc` (§12). `<w>/<tag>` is a workspace document (§13). |
| `device` | Ed25519 public key, 32 bytes. Equals the token's `sub`. |
| `seq` | u64 ≥ 1, unique per (`doc`, `device`). It is assigned in commit order, but may **arrive** out of order. |
| `pos` | u64 ≥ 1, the relay's log position per document. Strictly increasing and never reused. |
| `vv` | CRDT version vector, encoded bytes (peer → ops seen, as LEB128 pairs). Opaque to the relay; clients report it for compaction (§11). |
| `key` | u32 ≥ 1, the document key epoch that encrypted `ct` (§10). |

## 3. Authentication

A token is `CBOR {p: bstr, s: bstr}`:
- `p` is the encoded claims;
- `s` is the workspace root key's Ed25519 signature over `p`.

```
claims = {
  iss: bstr,        # root public key (must equal the relay's configured root)
  sub: bstr,        # device public key
  kind: "human" | "agent",   # an agent never gets write:main (§12)
  docs: [tstr],     # ["*"] or explicit doc ids
  can: [tstr],      # "read", "write:main", "fork", "admin" (admin implies all)
                    # a grant for doc also covers its forks
  exp: uint         # unix seconds
}
```

Delegation chains (`prf`) are **deferred**. v0.2 accepts only tokens signed directly by the root key.

Handshake (relay timeout 10 s):
1. As soon as the connection opens, the relay sends `CHALLENGE {nonce: 32 random bytes}`, and the client sends `HELLO {token}`. Neither waits for the other.
2. The relay verifies the token's signature, issuer, expiry and shape.
3. The client answers the challenge with `HELLO_ACK {sig}`, where `sig = Ed25519(device key, "rtse/auth/v1" ‖ nonce)`. The prefix keeps this signature from being reusable for anything else.
4. The relay checks `sig` against `sub` and replies `WELCOME {device}`.

A client may send `SUBSCRIBE` frames right after `HELLO_ACK`, without waiting for `WELCOME`. The relay reads frames in order, so it handles them only after the handshake succeeds. It sends `WELCOME` before any reply to them. If the handshake fails, the connection closes and the frames are dropped. Other frames (`UPDATE`, `PRESENCE`, …) still wait for `WELCOME`.

Any failure closes the connection with `4401`. Clients must not retry automatically after `4401`.

## 4. Messages

| Type | Name | Dir | Body |
|---|---|---|---|
| 0x01 | `HELLO` | C→R | `{token}` |
| 0x02 | `CHALLENGE` | R→C | `{nonce}` |
| 0x03 | `HELLO_ACK` | C→R | `{sig}` |
| 0x04 | `WELCOME` | R→C | `{device}` |
| 0x10 | `SUBSCRIBE` | C→R | `{doc, vv, pos, hash}`: the client's cursor (`pos` 0 and empty `hash` if new) |
| 0x11 | `SYNC` | R→C | `{doc, head_pos, entries: [{pos, hash, env}], done, snap?, root?}`: `snap` and `root` only in the first frame (§11) |
| 0x12 | `UPDATE` | C→R | `{doc, env}` |
| 0x13 | `BROADCAST` | R→C | `{doc, pos, hash, env}` |
| 0x14 | `ACK` | R→C | `{doc, seq, pos, hash}` |
| 0x15 | `UNSUBSCRIBE` | C→R | `{doc}` |
| 0x16 | `REPORT` | C→R | `{doc, vv}`: the client's safe version (§11) |
| 0x20 | `PRESENCE` | both | `{doc, data, from?, kind?}`: the relay sets `from` and `kind` (the sender's token kind); never stored |
| 0x30 | `COMPACT_REQ` | R→C | `{doc, id, reports: [{device, vv}]}` (§11) |
| 0x31 | `COMPACT_PUT` | C→R | `{doc, id, snap}`: a snapshot record, or empty to decline (§11) |
| 0x40 | `PROPOSE` | C→R | `{doc, fork, data}`: ask to merge a fork (§12) |
| 0x41 | `PROPOSAL` | R→C | `{doc, fork, from, kind, data, state, by?}` (§12) |
| 0x42 | `RESOLVE` | C→R | `{doc, fork, state}`: `accepted` or `rejected` (§12) |
| 0x7F | `ERROR` | R→C | `{code, msg, doc?, seq?}` |


## 5. Envelope

```
env = CBOR {
  doc, device, seq,
  key,         # document key epoch (§10)
  vv,          # author's version vector at send time
  prev_pos,    # position of the last log entry the author had seen (0 if none)
  prev_hash,   # that entry's hash (genesis if prev_pos is 0)
  nonce,       # 24 bytes (§10)
  ct,          # XChaCha20-Poly1305 ciphertext of the CRDT update (§10)
  sig          # Ed25519, 64 bytes (below)
}
```

- **Signature:** `sig = Ed25519(device key, "rtse/env/v1" ‖ CBOR{doc, device, seq, key, vv, prev_pos, prev_hash, nonce, ct})`, canonically encoded. The prefix keeps it from being valid for anything else. Shared vector: `vectors.json` → `envelope`.

- **The envelope travels as its encoded bytes** (`env` is a CBOR byte string). The relay decodes it only to read `doc`, `device`, `seq` and `ct`, and it never re-encodes it.
- The relay checks that `env.doc` equals the message's `doc`, `env.device` equals the token's `sub`, `seq ≥ 1`, the sizes (`nonce` 24, `sig` 64), the signature, and that `prev_hash` is the log's hash at `prev_pos` (genesis for 0). Otherwise it sends `4422`. So the log holds only signed entries, and anyone can verify it without document keys (`relay audit`: chain, signatures, `prev_pos`/`prev_hash` match an earlier entry, seq uniqueness, the snapshot record).
- **Hash chain:** `hash_pos = BLAKE2b-256(hash_{pos-1} ‖ env)` over those exact bytes. `hash_0` is 32 zero bytes.

## 6. Sync flow

```
C → SUBSCRIBE {doc, vv, pos, hash}
R:  if 0 < pos ≤ head and the log's hash at pos equals hash: send entries after pos
    else: send all entries                    (the client decides what that means, §6.1)
R → SYNC ... SYNC{done: true}                  (split into ~512 KiB frames; each carries head_pos)
C:  verify every entry (§6.2), apply, store the cursor
C → UPDATE per queued local update (at most 64 in flight)
R → ACK to the sender; BROADCAST to other subscribers
```

- The relay serializes appends per document and queues every frame for that document under one lock. So **each connection receives SYNC, BROADCAST and ACK in log order**.
- Clients must subscribe before sending `UPDATE` or `PRESENCE` (`4403` otherwise). `UPDATE` to a main document needs `write:main`; to a fork, `fork` or `write:main` (§12).
- **Retransmits:** after a reconnect the client rebuilds the envelopes of unacknowledged updates. Their `prev_hash` and `vv` may differ from the first attempt. If `(doc, device, seq)` is already stored with the same `ct`, the relay re-sends the original `ACK` and does not broadcast again. The same `seq` with a different `ct` gets `4409`.
- A client that receives one of its own envelopes in `SYNC` (because the `ACK` was lost) drops it from its outbox.

### 6.1 Rollback protection

Each client stores per document the highest `pos` it has seen and that entry's `hash`. Then:
- If the first `SYNC` after `SUBSCRIBE` has `head_pos` below that `pos`, the client reports **rollback** and stops syncing the document.
- If the relay resends history from position 1 while the client's cursor is above 0, the client's history doesn't match the relay's log. The client reports **chain** and stops.

A brand-new device has no cursor, so it cannot detect rollback until it compares chain heads with another member (threat model T3).

### 6.2 Client chain verification

For every `SYNC` entry, `BROADCAST` and `ACK`, the client checks that `pos` equals its cursor's `pos + 1`, and that `hash` equals `BLAKE2b-256(cursor.hash ‖ env)`. For an `ACK`, `env` is the bytes the client itself sent. On a mismatch, the client reports **chain**, stops syncing the document and keeps its outbox. A re-ACK of a position the client has already passed is accepted without a check.

Then, for entries from other devices, in this order:
1. **signature**: `sig` verifies for `env.device`.
2. **fork**: `prev_pos` is below the entry's `pos`, and `prev_hash` equals the hash this client verified at `prev_pos` (genesis for 0). The client stores every verified (pos, hash). A mismatch means the author saw a history this client was never shown: the relay forked the log. A position this client never verified (below the snapshot it started from, §11) cannot be checked and is accepted.
3. **key**: the client has the epoch `env.key`. If not, it stops the document until the key arrives (then the app re-attaches; progress before the entry is kept).
4. **crypto**: `ct` decrypts and authenticates.

Each failure stops syncing the document with that error kind. Entries verified before the failure are kept, and the cursor is saved up to the last good one.

## 7. Presence

- Payload up to 4 KiB. `data = CBOR{key, nonce, ct}`: XChaCha20-Poly1305 under the current epoch, random 24-byte nonce, `AD = CBOR{doc, from, key, t: "presence"}`. Because `from` is in the AD, a relay that changes the sender makes decryption fail. Receivers drop presence that does not decrypt.
- Not replay-protected: a relay can resend old presence. It is ephemeral, so this is accepted.
- The relay sets `from`, fans the message out to the document's other subscribers and never stores it.
- Rate: 20 messages/s per connection. Excess messages are **dropped silently**, because presence is best effort.

## 8. Limits (relay defaults)

| Limit | Default | When exceeded |
|---|---|---|
| Frame size | 1 MiB | close `4413` |
| `COMPACT_PUT` frame | 16 MiB | close `4413` |
| `REPORT` body | 4 KiB | `ERROR 4413` |
| `PROPOSE` data | 64 KiB | `ERROR 4413` |
| Updates per connection | 50/s sustained, burst 1,000 | `ERROR 4429 {seq}`; not stored; the client retries after ~1 s |
| Presence per connection | 20/s | dropped |
| Subscribed docs per connection | 500 | `ERROR 4429` |
| Send queue per connection | 1,024 frames | connection closed (the client resyncs on reconnect) |
| Handshake | 10 s | connection closed |

## 9. Error codes

| Code | Meaning | Effect |
|---|---|---|
| `4401` | bad, expired or foreign token, or bad challenge signature | close; no automatic retry |
| `4403` | capability missing, or not subscribed | `ERROR`; the client stops that doc |
| `4409` | seq already used for different content | `ERROR`; the client stops that doc |
| `4413` | frame too large | close |
| `4422` | malformed frame (closes), or malformed body, envelope or envelope signature (`ERROR`) | |
| `4429` | rate or subscription limit | `ERROR`; retry later |

## 10. Encryption and keys

- **Document keys:** 256-bit random, by epoch. New envelopes use the current epoch; old ones keep theirs. Removing a member means rotating to a new epoch, sharing it with the remaining members, and letting the removed member's token expire (threat model T9).
- **Update encryption:** XChaCha20-Poly1305 with `AD = CBOR{doc, device, seq, key}`.
- **Nonce (synthetic):** `nonce = BLAKE2b-192(key = nonce_key, AD ‖ plaintext)`, `nonce_key = BLAKE2b-256(key = doc_key, "rtse/nonce/v1")`. A retransmit yields identical `ct`, so §6's dedup holds. Different plaintexts never share a nonce.
- **Sharing a keyring:** sealed box to the recipient's X25519 key. `ephemeral_pub ‖ XChaCha20-Poly1305(k, n, "rtse/seal/v1", CBOR{doc, current, keys: [{e, k}]})`, with `shared = X25519(eph, recipient)`, `k = BLAKE2b-256(key = shared, "rtse/seal/v1" ‖ eph_pub ‖ recipient_pub)` and `n = BLAKE2b-192(eph_pub ‖ recipient_pub)`. All-zero shared secrets are rejected.
- **Recovery:** the same sealed box to an X25519 key derived from a 32-byte secret the user keeps (`boxKeyFromSeed`).
- Key delivery is the application's job in v0.3 (invite links, stored recovery blobs). A relay key directory is deferred.

## 11. Compaction

The relay cannot read documents, so a client builds the compacted state and the relay only stores it (ADR-0004).

- **Safe version.** A client's safe version is the oldest version it may still need to merge: the minimum of its document version and the start version of every queued, unacknowledged update. It only grows. A commit counts as queued from the moment it is made, even if writing it to local storage hasn't finished.
- **REPORT.** A client sends `REPORT {doc, vv}` with its safe version after **every** `SYNC` catch-up (before any `UPDATE`), including on reconnect, and whenever that version changes, at most once a second. A report sent just before the relay crashed may be lost, so a client never skips the report after a catch-up. The relay stores `(doc, device, vv, seen)`. On `SUBSCRIBE` it also stores an **empty report** for a device it has none for. An empty report means "may hold edits on any history". The relay sends no `COMPACT_REQ` while a report within `max-offline` is empty. A report needs a subscription (`4403`) and fits in 4 KiB (`4413`).
- **Trigger.** The relay asks for compaction when `head − upto ≥ compact-every` (default 1,000) or, when `compact-age` is set, when the oldest unpruned entry is older than that. Only one request per document is outstanding; it expires after 1 minute.
- **COMPACT_REQ.** The relay sends `{doc, id, reports}` to one subscribed `write:main` client. `reports` lists every device seen within `max-offline` (default 30 days). Devices silent for longer are left out of the root.
- **The compactor** takes the minimum of its own fresh safe version and the other reports: that is the root. It builds a shallow snapshot rooted there (the state at the root plus every later change), so every listed device can still merge its queue. It answers `COMPACT_PUT {doc, id, snap}` with `upto` = its cursor `pos`. If there is nothing to cut, or on any error, it **declines** with an empty `snap`.
- **Snapshot record:**
  ```
  snap = CBOR { doc, device, upto, hash, root, key, nonce, ct, sig }
  ```
  `hash` is the log's hash at `upto`; `root` is the encoded root version. `ct` is the snapshot under epoch `key` with a random 24-byte nonce and `AD = CBOR{doc, device, upto, key, t: "snapshot"}`. `sig = Ed25519(device key, "rtse/snap/v1" ‖ CBOR{every field but sig})`. Shared vector: `vectors.json` → `snapshot`.
- **The relay checks** `write:main` and a subscription (`4403`), the record's doc, `device` = token `sub` and signature (`4422`), `upto ≤ head` (`4409`), and `hash` = its hash at `upto` (`4422`). A PUT whose request expired or was voided is dropped without an error, because an honest client can lose that race. A PUT that does not advance `upto` counts as a decline.
- **Voiding.** A report or a `SUBSCRIBE` from a device not in the outstanding request voids it, and the relay asks again. A newer report from a listed device marks it for a recheck: if the compactor then declines, the relay asks again at once.
- **Pruning.** The relay stores the record and empties the envelope bytes of every entry at `pos ≤ upto`. It keeps each entry's `pos`, `hash`, `device`, `seq` and a hash of `ct`. So the chain still audits and retransmits are still recognised (§6).
- **Sync after compaction.** The first `SYNC` frame carries `root`. A client whose cursor is below `upto` (including a new one) also gets `snap`, and entries continue from `upto + 1`.
- **Client checks** on a snapshot: the signature and sizes (`signature`), a known epoch (`key`), decryption (`crypto`), `upto` above the cursor (`chain`). A client that has history also checks that the snapshot covers its safe version; otherwise the snapshot drops edits it saw (**snapshot**, threat model T10). A non-empty document imports only the updates the snapshot holds beyond its own version.
- **Rejoining past the root.** If a client's version does not cover `root` (it was left out, or it edited offline before its first sync), it rebuilds its document on the snapshot's base and replays its own changes. The base keeps every item with its origins, so its queued edits still merge everywhere (since v0.9). It halts with kind **evicted**, keeping its local data, only if that rebuild fails: its own shallow root is not inside `root`.

## 12. Agents, forks and proposals

AI agents are collaborators that never change a document directly (ADR-0005).

- **Agent tokens.** A token with `kind: "agent"` is never allowed `write:main`, even with `admin`. Typical grants are `read` and `fork`.
- **Forks.** `<doc>~<name>` is a fork of `doc`. It is an ordinary document with its own log, chain, compaction and audit. It is encrypted with `doc`'s keys under its own id (the AD names the fork). A grant for `doc` covers its forks. Writing to a fork needs `fork` or `write:main`. A new fork starts from the author's local copy of `doc`. That base state is not sent to the fork's log; only edits made on the fork are.
- **PROPOSE.** A client subscribed to `doc` that can write the fork sends `PROPOSE {doc, fork, data}`. `data = CBOR{key, nonce, ct}`: XChaCha20-Poly1305 under the current epoch with a random nonce and `AD = CBOR{doc, fork, from, key, t: "proposal"}`. The plaintext is `CBOR{title, summary, base}`, where `base` is the fork's base version. The relay stores `(doc, fork, device, kind, data, state, by)`. Only the original proposer can update an open proposal (`4403`). A resolved fork cannot be proposed again (`4409`): propose from a new fork.
- **PROPOSAL.** The relay sends it to every subscriber of `doc`, the proposer included, when a proposal opens or changes. After each `SUBSCRIBE` catch-up it also sends every open proposal. Clients drop proposals that do not decrypt.
- **Review.** A reviewer opens the fork the same way (its local copy of `doc`, plus the fork's log), so the preview follows the agent's edits live. The merged state is `doc` plus the fork's operations, a three-way CRDT merge if `doc` moved on.
- **Accept.** The reviewer imports the fork's operations and sends them as its own signed `UPDATE` to `doc`, then sends `RESOLVE {doc, fork, state: "accepted"}`. **Reject** sends `RESOLVE` with `rejected` and nothing else. `RESOLVE` needs `write:main` (`4403`). A `RESOLVE` for a proposal that is already resolved gets the current `PROPOSAL` back, not an error.
- **The verdict is advisory.** The relay asserts `state` and `by`. The document's content is decided only by the signed log: an accepted proposal that nobody merged changes nothing.
- **Pinning.** Until the verdict, the proposer includes the fork's `base` in its `REPORT` (the minimum of its safe version and its pins). Compaction then keeps the history the fork's operations depend on (§11).

## 13. Partial sync

A workspace is many documents that share one key ring, plus an encrypted index of them (ADR-0009).

- **Ids.** Document `n` of workspace `w` has the id `w/<tag>`, where `tag = hex(BLAKE2b-128(key = tagKey, CBOR{w, n}))` and `tagKey = BLAKE2b-256(key = K₀, "rtse/doctag/v1")`. `K₀` is the ring's oldest epoch key. `w` contains no `/` or `~`.
- **Index.** The document named `"\0index"` holds a map `docs: name → {title, updated}`. It is encrypted and signed like any document.
- **Window.** A client subscribes to the index, the `N` most recently updated entries and the documents it opened. It unsubscribes from documents that leave that set. Other documents are fetched on demand with a normal `SUBSCRIBE`. No frame is added.
- **Grants.** A token `docs` entry `w/*` covers every document whose main id starts with `w/`, and their forks.

## Changelog

- **v0.9 (2026-12-29):**
  1. Payloads are rtse-crdt updates and snapshots (format `rc2`, ADR-0010), not Loro. The relay does not change, because it never reads them. Documents written by v0.8 clients cannot be read.
  2. A `SUBSCRIBE` from a device that the outstanding `COMPACT_REQ` did not list voids that request, the same as such a device's `REPORT` does (§11). Before this, a device that subscribed while a request was pending could be compacted past and evicted. The chaos test found this under load.
  3. A client whose version does not cover a snapshot's root rebuilds on it instead of halting with `evicted` (§11). This covers a device that edited offline before its first sync and joins a compacted document, which the chaos test also found, and a device offline longer than `max-offline`.

- **v0.8 (2026-12-28):** two fewer round trips when connecting (§3).
  1. The relay sends `CHALLENGE` on connect instead of after `HELLO`. A v0.7 client still works: it sends `HELLO` on open and answers the challenge.
  2. Clients may send `SUBSCRIBE` right after `HELLO_ACK`.

- **v0.7 (2026-12-25):** fixes a compaction race found by the chaos test.
  1. On `SUBSCRIBE`, the relay stores an empty report for a device that has none. No compaction runs while one is empty (§11).
  2. Clients report after every `SYNC` catch-up, not only the first.
  3. A client's safe version includes commits whose outbox writes are still in flight (SDK fix; the definition is unchanged).
  Before this, a device that edited before its first report reached the relay (for example, because the relay crashed) could be compacted past and evicted.


- **v0.6 (2026-12-24):** partial sync (ADR-0009).
  1. Workspace document ids `w/<tag>` derived with a keyed MAC (`"rtse/doctag/v1"`).
  2. Token grant `w/*` for a whole workspace.
  3. §13: encrypted index and recency windows; no new frames.


- **v0.5 (2026-12-23):** agents on forks (ADR-0005).
  1. Fork ids `<doc>~<name>`; main ids may not contain `~`. A grant for a document covers its forks.
  2. Agent tokens never get `write:main`. Fork writes need `fork` or `write:main`.
  3. `PROPOSE` (0x40), `PROPOSAL` (0x41), `RESOLVE` (0x42); encrypted proposal data.
  4. `PRESENCE` carries the sender's `kind`, set by the relay.
  5. §12; fork bases are pinned through `REPORT`.


- **v0.4 (2026-12-23):** fleet-aware compaction (ADR-0004).
  1. Envelope gains `prev_pos`; the fork check compares the hash at that exact position. The relay checks it too (`4422`).
  2. `REPORT` (0x16), `COMPACT_REQ` (0x30) and `COMPACT_PUT` (0x31); signed snapshot records (`"rtse/snap/v1"`).
  3. `SYNC` gains `snap` and `root`. The relay prunes envelope bytes below a snapshot, and keeps hashes.
  4. Client halt kinds `evicted` and `snapshot` (§11).
  5. §11 compaction; shared vector for snapshot signing.


- **v0.3 (2026-12-23):** end-to-end encryption (ADR-0008).
  1. Envelope gains `key` (epoch); `nonce` (24 B), `ct` (ciphertext) and `sig` (64 B) are mandatory.
  2. Envelope signature defined (`"rtse/env/v1"` prefix). The relay verifies it (`4422`), and so do clients.
  3. Synthetic nonces keep retransmits idempotent.
  4. Client checks extended: signature, fork (`prev_hash`), key, decryption (§6.2).
  5. Presence is encrypted with the sender in the AD (§7).
  6. §10 encryption and keys; shared vector for envelope signing.

- **v0.2 (2026-12-23):** clarified and adjusted while implementing phase 2.
  1. The envelope travels as encoded bytes, and the chain hashes those bytes. No canonicalization is needed across languages.
  2. Added `WELCOME` (0x04) so the client knows authentication succeeded.
  3. The challenge signature is domain-separated (`"rtse/auth/v1" ‖ nonce`).
  4. Token wire format is `{p, s}`; root-signed only (delegation deferred).
  5. `doc` is a string of up to 128 bytes, not 16 random bytes. Leakage noted in the threat model.
  6. `SUBSCRIBE` carries `pos` and `hash`. `SYNC` carries `head_pos` and `done`, and may be split. Entries carry `pos`, `hash` and `env`.
  7. **`seq` only needs to be unique per (doc, device) and may arrive out of order.** With the v0.1 "strictly increasing" rule, a rate-limited update overtaken by a later one could never be stored. CRDT updates commute, so ordering buys no safety.
  8. Retransmits are idempotent on `(doc, device, seq, ct)`.
  9. `ERROR` carries `seq`. `4429` is non-fatal.
  10. Presence: the relay sets `from`; a 4 KiB cap; excess is dropped.
  11. Specified client chain verification (§6.2) and the halt behavior.
- **v0.1 (2026-12-23):** first frozen version. Review added `pos` and `head_pos` for rollback protection.

## Open questions

- Should `vv` in the envelope be sent only every N updates, to reduce metadata leakage? Kept in v0.4: `REPORT` already reveals versions to the relay.
- ~~Rebase evicted edits onto the snapshot instead of halting?~~ Done in v0.9 (§11).
- Should a merge envelope name the proposal it accepts, so the audit log links them?
- Partial merges (cherry-picking parts of a fork)?
- Should the relay store sealed keyrings (a key directory), so invites need no side channel?
- Per-document keys inside a workspace, for sharing one document without the rest?
- Pad or batch window subscriptions so the relay learns less about what a device reads?
