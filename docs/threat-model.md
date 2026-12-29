# Threat Model v0.5

Status: **frozen 2026-12-23.** v0.5 follows protocol v0.5 (see the changelog at the end).

## Assets

1. Document content (CRDT state and history)
2. Document keys
3. Device signing keys
4. Integrity of the history: who changed what, and in what order
5. Availability of the sync service

## Actors

| Actor | Trust |
|---|---|
| Member (human device) | Trusted for documents it holds keys to |
| Agent | Trusted to read; may only *propose* changes (ADR-0005) |
| Relay operator | **Honest-but-curious, possibly malicious.** Runs the relay, can read its database and traffic. Must not learn content. |
| Network attacker | Can observe and tamper with traffic |
| Removed member | Previously trusted; holds old keys and maybe old data |

## What the relay can and cannot learn

| The relay **can** see | The relay **cannot** see |
|---|---|
| Document ids (readable strings: apps must use random ids if names are sensitive), device ids, workspace membership | Document content, titles, structure |
| Who is online, when, and from which IP | Presence contents (cursors, names) |
| Update sizes, counts and timing (edit activity) | What changed |
| Version vectors (how many ops each replica made) | Any key material (keys are wrapped per member) |
| Who proposed what fork, and when | Proposal summaries and diffs |
| HMAC subscription tags (phase 6) | What the tags mean |

The left column is **metadata leakage**. It is the cost of routing, compaction and rate limiting, and it is accepted by design. A traffic-analysis attacker can infer activity patterns.

## Threats and mitigations

| # | Threat | Mitigation | Residual risk |
|---|---|---|---|
| T1 | Relay reads content | XChaCha20-Poly1305 for updates and presence (ADR-0008). Tested: the relay database holds no plaintext (`relay.test.ts`, and checked in the browser demo). | None for content; metadata leaks as listed above |
| T2 | Relay injects or modifies updates | Ed25519 signature on every envelope, checked by the relay and every client. AEAD with doc/device/seq/epoch in the AD. Without the document key the relay can't produce a valid ciphertext anyway. | A *member* can write anything they're allowed to; the signature names them |
| T3 | Relay drops, reorders, rolls back or forks history (old snapshot, missing updates, different logs for different clients) | Hash chain; monotonic `head_pos` per client (§6.1); **`prev_hash` checked against the client's stored chain hashes (§6.2, kind `fork`)** | Detection only, no prevention. A fork is caught when an entry crosses branches. A relay that partitions members **forever** stays undetected without out-of-band head comparison (same limit as secsync). A new device cannot detect rollback until it compares heads. |
| T4 | Relay withholds updates (censorship or denial of service) | Clients can notice a known device's `seq` gaps that never fill | Seqs may arrive out of order (protocol v0.2), so a gap is only suspicious if it persists. Cannot be prevented by a single relay. Multi-relay is out of scope. |
| T5 | Network attacker | TLS (`wss://`), plus E2E and signatures | — |
| T6 | Stolen capability token | Short expiry; tokens are bound to the holder key through the challenge | Valid until expiry if the device key is also stolen |
| T7 | Agent edits `main` directly | Agent tokens lack `write:main`; the relay enforces this | — |
| T8 | Agent host leaks the document | None technical: holding the key means it can read | Users must see a clear notice when granting an agent access |
| T9 | Removed member reads new content | `Keyring.rotate()`, re-seal for the remaining members, short-lived tokens | They can still read everything up to the removal. Until their token expires they can still fetch the (unreadable) new ciphertext. Token revocation lists are not built yet. |
| T10 | Malicious compaction snapshot (drops content) | **Implemented (v0.4).** The record is signed by a `write:main` device and binds `upto`, the log hash at `upto` and the root. The relay and `relay audit` check the signature and the hash. A client with history rejects a snapshot that does not cover its safe version (kind `snapshot`). | A new client has no history to check against, so it must trust the signer. A malicious *member* could compact maliciously; the record names them. |
| T11 | Resource abuse | Frame, rate and subscription limits (protocol §8) | — |
| T12 | Lost keys | Any member can re-seal the keyring for a new device. A **recovery key** (32-byte secret the user writes down) can open a sealed backup stored anywhere (ADR-0008). | **Data loss if every key holder and every recovery secret is lost** |
| T13 | Presence replay | None: presence is ephemeral and unsigned (authenticated by the AEAD only) | A relay can resend old cursors |
| T14 | Seq reused by a buggy client | Synthetic nonces: different plaintexts never share a nonce. The relay rejects a reused seq with different content (`4409`). | — |
| T15 | Relay forces eviction | A relay can leave a device's report out of `COMPACT_REQ`, or replace the snapshot with an older valid one. Since v0.9 the device rebuilds on the snapshot and its edits still merge; the older-snapshot case is still refused by the client's checks (§11). Nothing is merged wrongly. | Availability only. A relay can already refuse service. |
| T16 | Snapshot shared across tabs | The leader tab imports the snapshot. If its document was empty, it forwards the shallow snapshot itself, which another tab's non-empty document cannot import. | **Untested edge case.** A follower tab may miss the snapshot until it reloads. No data is lost, and a reload fixes it. |
| T17 | An AI agent changes a document without review | The relay refuses `write:main` to `kind: "agent"` tokens, even with `admin` (tested). Agents write only to forks; a human merges with their own signed update. | The agent's host holds the document key, so it can **read** everything and could leak it. That is the explicit trust decision of giving an agent access (ADR-0005). |
| T18 | Relay lies about a proposal's verdict | `state` and `by` are relay-asserted and only advisory. What the document contains is decided by signed log entries: a fake "accepted" merges nothing, and a merge is always signed by the human who made it. | A relay can hide a proposal from reviewers, or show a wrong verdict to the agent. Availability and UX only. |
| T19 | Forged or altered proposal text | Title, summary and base are encrypted with the document key; sender and fork are in the AD, so the relay cannot move a proposal to another fork or sender. The fork's edits are signed entries in its own log. | A member who holds the key can write a misleading title. The reviewer sees the actual diff, so the diff, not the title, is what to trust. |
| T20 | Relay learns document names or workspace structure | Workspace ids are keyed MACs of the names (§13); titles and the index are encrypted like content. | The relay sees the workspace prefix, the number of documents, and which ones each device subscribes to and when. |
| T21 | A member floods everyone's window | Window order uses member-written `updated` times, so a future timestamp pins a document in every window. | Bandwidth only; documents stay correct. Members are trusted not to be abusive. |
| T22 | A removed member tracks a workspace | It keeps `K₀`, so it can compute tags of names it guesses and watch their traffic. | No content after rotation. Re-keying the whole workspace into a new id space would close it (not built). |

## Out of scope (v0.7)

- Hiding metadata (traffic shape, timing). That needs mixnets or padding.
- Post-compromise security inside a session (MLS-style ratcheting).
- Multi-relay replication and Byzantine relays.
- Compromised client devices.

## Changelog

- **v0.8 (2026-12-28):** the relay sends its challenge before `HELLO`. No change to what an attacker can do: the nonce is random, the token is still checked before the signature, and frames sent after `HELLO_ACK` are read only once the signature passes.
- **v0.9 (2026-12-29):** T15: a device left out of the root rebuilds on the snapshot instead of halting, so forced eviction no longer costs its edits.
- **v0.7 (2026-12-25):** phase 7. T15 note: before v0.7, a relay crash could evict an honest, online device (found by the chaos test, fixed in protocol v0.7).

- **v0.6 (2026-12-24):** phase 6. T20–T22 added for partial sync.

- **v0.5 (2026-12-23):** phase 5. T17–T19 added for AI agents.

- **v0.4 (2026-12-23):** phase 4. T10 implemented and tested; `prev_pos` makes T3's fork check exact; T15 (forced eviction) and T16 (snapshot across tabs) added.

- **v0.3 (2026-12-23):** phase 3. T1 and T2 implemented and tested; T3 adds client fork detection; T9 rotation and T12 recovery designed and implemented; T13 and T14 added.

- **v0.2 (2026-12-23):** doc ids are readable strings (leakage noted); T4 weakened by out-of-order seqs; T2/T3 are now enforced by client chain verification (protocol §6.2), tested in `relay-chain.test.ts`.
- **v0.1 (2026-12-23):** first frozen version.
