# Sync Protocol v0.1

Status: **frozen 2026-12-23.** Changes need a new version and a changelog entry. The client SDK (TypeScript) and the relay (Go) both implement this.

## 1. Transport

- WebSocket, binary frames only. One connection per client; documents are multiplexed by `doc_id`.
- Each frame is one message: `u8 type ‖ u32 length (big-endian) ‖ body`. The body is CBOR (RFC 8949).
- The relay sets a maximum frame size (default 1 MiB). It closes the connection with code `4413` if a frame exceeds it.

## 2. Identifiers

| Name | Format |
|---|---|
| `doc_id` | 16 random bytes |
| `device_id` | Ed25519 public key, 32 bytes |
| `replica_id` | Loro peer id, u64 |
| `seq` | u64, per (`doc_id`, `device_id`), strictly increasing |
| `vv` | version vector: map `replica_id → counter` (Loro encoding) |

## 3. Authentication

The client sends `HELLO` with a capability token: a CBOR payload signed with Ed25519 by the workspace owner or by a delegating member.

```
token = {
  iss: device_id,          # who signed this token
  sub: device_id,          # who holds it
  kind: "human" | "agent",
  docs: [doc_id] | "*",
  can: ["read", "write:main", "fork", "admin"],
  exp: unix_seconds,
  prf: [token_hash]        # delegation chain (UCAN-style)
}
```

The relay verifies the signature chain up to the workspace root key, checks `exp`, and binds the connection to `sub`. To prove the client holds the `sub` key, the relay sends a nonce in `CHALLENGE`, and the client signs it in `HELLO_ACK`.

## 4. Messages

| Type | Name | Direction | Body |
|---|---|---|---|
| 0x01 | `HELLO` | C→R | `{token}` |
| 0x02 | `CHALLENGE` | R→C | `{nonce}` |
| 0x03 | `HELLO_ACK` | C→R | `{sig(nonce)}` |
| 0x10 | `SUBSCRIBE` | C→R | `{doc_id, vv, last_hash}` |
| 0x11 | `SYNC` | R→C | `{doc_id, head_pos, snapshot?, envelopes[]}`: whatever the client is missing |
| 0x12 | `UPDATE` | C→R | `{envelope}` |
| 0x13 | `BROADCAST` | R→C | `{envelope, pos, hash}` |
| 0x14 | `ACK` | R→C | `{doc_id, seq, pos, hash}` |
| 0x15 | `UNSUBSCRIBE` | C→R | `{doc_id}` |
| 0x20 | `PRESENCE` | both | `{doc_id, sealed}`: ephemeral, never stored |
| 0x30 | `COMPACT_REQ` | R→C | `{doc_id, frontier_vv}` |
| 0x31 | `COMPACT_PUT` | C→R | `{doc_id, frontier_vv, sealed_snapshot, sig}` |
| 0x40 | `PROPOSE` | C→R | `{fork_id, base_doc_id, base_frontier, sealed_summary}` |
| 0x41 | `PROPOSAL` | R→C | relays `PROPOSE` to subscribers of the base document |
| 0x7F | `ERROR` | R→C | `{code, msg, doc_id?}` |

## 5. Envelope

```
envelope = {
  doc_id, device_id, seq,
  vv,                 # author's version vector after this update (readable; used for compaction)
  prev_hash,          # hash of the previous envelope in this document's chain, as the author saw it
  nonce,              # 24 bytes
  ct,                 # XChaCha20-Poly1305(doc_key, nonce, loro_update, ad = doc_id‖device_id‖seq)
  sig                 # Ed25519 over CBOR(all fields above)
}
```

The relay assigns a log position `pos` (u64, per document, strictly increasing, never reused, even after compaction) and computes `hash = BLAKE2b-256(prev_log_hash ‖ CBOR(envelope))`, then returns it in `ACK`. If two authors send with the same `prev_hash`, both are accepted. The relay's log order is the chain. `prev_hash` records what the author saw, which is useful for audits.

## 6. Sync flow

```
C → SUBSCRIBE {doc_id, vv, last_hash}
R:  if last_hash is in the log after the latest snapshot:
        send envelopes after last_hash
    else:
        send latest snapshot + envelopes after it
R → SYNC
C:  reject if head_pos < highest pos this client has seen (rollback, see §6.1)
    verify signatures + chain, decrypt, import into Loro
C → UPDATE for each queued offline edit (in seq order)
R → ACK each; BROADCAST to other subscribers
```

Reconnect never sends full state unless the client fell behind the latest compaction (ADR-0004).

### 6.1 Rollback protection

A malicious relay could serve an old snapshot or leave out recent envelopes. Each client stores, per document, the highest `pos` it has seen and its hash. A `SYNC` whose `head_pos` is lower, or whose chain does not contain the stored hash at that `pos`, is rejected. The client reports a `rollback` error to the app. The check is only as strong as the client's memory: a brand-new device cannot detect rollback until it compares heads with another member (threat model T3).

## 7. Presence

- `sealed` = the presence payload, encrypted under the document key. Contents: cursor, selection, display name, `kind`.
- The relay fans it out to current subscribers and never stores it. Rate limit: 20 messages/s per connection per document.

## 8. Limits (relay defaults)

| Limit | Default |
|---|---|
| Frame size | 1 MiB |
| Updates/s per connection | 50 |
| Subscribed docs per connection | 500 |
| Snapshot size | 64 MiB |

## 9. Error codes

`4401` bad or expired token · `4403` capability missing · `4409` seq not increasing · `4413` frame too large · `4429` rate limited · `4422` bad signature or malformed envelope.

## Changelog

- **v0.1 (2026-12-23):** first frozen version. Review added `pos` and `head_pos` for rollback protection (§6.1).

## Open questions

- CBOR vs a hand-rolled binary format: measure the encoding overhead in phase 2.
- Partial sync (phase 6): what is the `SUBSCRIBE` shape for collections and windows with HMAC tags?
- Should `vv` in the envelope be optional, sent only every N updates, to reduce metadata leakage?
