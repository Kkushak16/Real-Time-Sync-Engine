# Sync Protocol v0.2

Status: **frozen 2026-12-23.** Changes need a new version and a changelog entry. Implemented by `relay/` (Go) and `packages/sdk` (TypeScript). The two implementations are checked against shared test vectors in [`vectors.json`](vectors.json).

## 1. Transport

- WebSocket, binary messages only. One connection per device; documents are multiplexed.
- Each message is one frame: `u8 type ‖ u32 length (big-endian) ‖ body`. The body is CBOR (RFC 8949).
- Both sides encode canonically: shortest lengths, map keys sorted shorter-first, then bytewise. Go and TS produce identical bytes. Decoders reject duplicate map keys.
- A frame larger than the relay's limit (default 1 MiB) closes the connection with `4413`.

## 2. Identifiers

| Name | Format |
|---|---|
| `doc` | UTF-8 string, 1–128 bytes. **The relay sees it.** Apps should use random ids, not titles (threat model). |
| `device` | Ed25519 public key, 32 bytes. Equals the token's `sub`. |
| `seq` | u64 ≥ 1, unique per (`doc`, `device`). It is assigned in commit order, but may **arrive** out of order. |
| `pos` | u64 ≥ 1, the relay's log position per document. Strictly increasing and never reused. |
| `vv` | Loro version vector, encoded bytes. Opaque to the relay in v0.2; used for compaction in phase 4. |

## 3. Authentication

A token is `CBOR {p: bstr, s: bstr}`:
- `p` is the encoded claims;
- `s` is the workspace root key's Ed25519 signature over `p`.

```
claims = {
  iss: bstr,        # root public key (must equal the relay's configured root)
  sub: bstr,        # device public key
  kind: "human" | "agent",
  docs: [tstr],     # ["*"] or explicit doc ids
  can: [tstr],      # "read", "write:main", "fork", "admin" (admin implies all)
  exp: uint         # unix seconds
}
```

Delegation chains (`prf`) are **deferred**. v0.2 accepts only tokens signed directly by the root key.

Handshake (relay timeout 10 s):
1. The client sends `HELLO {token}`.
2. The relay verifies the signature, issuer, expiry and shape, then sends `CHALLENGE {nonce: 32 random bytes}`.
3. The client sends `HELLO_ACK {sig}`, where `sig = Ed25519(device key, "rtse/auth/v1" ‖ nonce)`. The prefix keeps this signature from being reusable for anything else.
4. The relay checks `sig` against `sub` and replies `WELCOME {device}`.

Any failure closes the connection with `4401`. Clients must not retry automatically after `4401`.

## 4. Messages

| Type | Name | Dir | Body |
|---|---|---|---|
| 0x01 | `HELLO` | C→R | `{token}` |
| 0x02 | `CHALLENGE` | R→C | `{nonce}` |
| 0x03 | `HELLO_ACK` | C→R | `{sig}` |
| 0x04 | `WELCOME` | R→C | `{device}` |
| 0x10 | `SUBSCRIBE` | C→R | `{doc, vv, pos, hash}`: the client's cursor (`pos` 0 and empty `hash` if new) |
| 0x11 | `SYNC` | R→C | `{doc, head_pos, entries: [{pos, hash, env}], done}` |
| 0x12 | `UPDATE` | C→R | `{doc, env}` |
| 0x13 | `BROADCAST` | R→C | `{doc, pos, hash, env}` |
| 0x14 | `ACK` | R→C | `{doc, seq, pos, hash}` |
| 0x15 | `UNSUBSCRIBE` | C→R | `{doc}` |
| 0x20 | `PRESENCE` | both | `{doc, data, from?}`: the relay sets `from`; never stored |
| 0x7F | `ERROR` | R→C | `{code, msg, doc?, seq?}` |

Reserved for later phases: `COMPACT_REQ`/`COMPACT_PUT` (0x30/0x31, phase 4) and `PROPOSE`/`PROPOSAL` (0x40/0x41, phase 5).

## 5. Envelope

```
env = CBOR {
  doc, device, seq,
  vv,          # author's version vector at send time
  prev_hash,   # hash of the last log entry the author had seen
  nonce,       # phase 3: 24 bytes; v0.2: empty
  ct,          # phase 3: XChaCha20-Poly1305 ciphertext; v0.2: the plaintext Loro update
  sig          # phase 3: Ed25519 over the other fields; v0.2: empty
}
```

- **The envelope travels as its encoded bytes** (`env` is a CBOR byte string). The relay decodes it only to read `doc`, `device`, `seq` and `ct`, and it never re-encodes it.
- The relay checks that `env.doc` equals the message's `doc`, `env.device` equals the token's `sub`, and `seq ≥ 1`. Otherwise it sends `4422`.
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
- Clients must subscribe before sending `UPDATE` or `PRESENCE` (`4403` otherwise).
- **Retransmits:** after a reconnect the client rebuilds the envelopes of unacknowledged updates. Their `prev_hash` and `vv` may differ from the first attempt. If `(doc, device, seq)` is already stored with the same `ct`, the relay re-sends the original `ACK` and does not broadcast again. The same `seq` with a different `ct` gets `4409`.
- A client that receives one of its own envelopes in `SYNC` (because the `ACK` was lost) drops it from its outbox.

### 6.1 Rollback protection

Each client stores per document the highest `pos` it has seen and that entry's `hash`. Then:
- If the first `SYNC` after `SUBSCRIBE` has `head_pos` below that `pos`, the client reports **rollback** and stops syncing the document.
- If the relay resends history from position 1 while the client's cursor is above 0, the client's history doesn't match the relay's log. The client reports **chain** and stops.

A brand-new device has no cursor, so it cannot detect rollback until it compares chain heads with another member (threat model T3).

### 6.2 Client chain verification

For every `SYNC` entry, `BROADCAST` and `ACK`, the client checks that `pos` equals its cursor's `pos + 1`, and that `hash` equals `BLAKE2b-256(cursor.hash ‖ env)`. For an `ACK`, `env` is the bytes the client itself sent. On a mismatch, the client reports **chain**, stops syncing the document and keeps its outbox. A re-ACK of a position the client has already passed is accepted without a check.

## 7. Presence

- Payload up to 4 KiB. Phase 3 encrypts it under the document key.
- The relay sets `from`, fans the message out to the document's other subscribers and never stores it.
- Rate: 20 messages/s per connection. Excess messages are **dropped silently**, because presence is best effort.

## 8. Limits (relay defaults)

| Limit | Default | When exceeded |
|---|---|---|
| Frame size | 1 MiB | close `4413` |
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
| `4422` | malformed frame (closes) or malformed body or envelope (`ERROR`) | |
| `4429` | rate or subscription limit | `ERROR`; retry later |

## Changelog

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

- Should `vv` in the envelope be sent only every N updates, to reduce metadata leakage? Decide in phase 4.
- Partial sync (phase 6): what is the `SUBSCRIBE` shape for collections and windows?
