# Threat Model v0.2

Status: **frozen 2026-12-23.** v0.2 follows protocol v0.2 (see the changelog at the end).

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
| T1 | Relay reads content | E2E encryption (ADR-0003) | None for content; metadata leaks as listed above |
| T2 | Relay injects or modifies updates | Ed25519 signature on every envelope; clients reject invalid ones | — |
| T3 | Relay drops, reorders, rolls back or forks history (old snapshot, missing updates, different logs for different clients) | Hash chain plus `prev_hash`; monotonic `head_pos` check per client (protocol §6.1); clients compare chain heads through presence or out of band | Detection only, no prevention. A new device cannot detect rollback until it compares heads with another member. |
| T4 | Relay withholds updates (censorship or denial of service) | Clients can notice a known device's `seq` gaps that never fill | Seqs may arrive out of order (protocol v0.2), so a gap is only suspicious if it persists. Cannot be prevented by a single relay. Multi-relay is out of scope. |
| T5 | Network attacker | TLS (`wss://`), plus E2E and signatures | — |
| T6 | Stolen capability token | Short expiry; tokens are bound to the holder key through the challenge | Valid until expiry if the device key is also stolen |
| T7 | Agent edits `main` directly | Agent tokens lack `write:main`; the relay enforces this | — |
| T8 | Agent host leaks the document | None technical: holding the key means it can read | Users must see a clear notice when granting an agent access |
| T9 | Removed member reads new content | Rotate the document key on removal | They can still read everything up to the removal |
| T10 | Malicious compaction snapshot (drops content) | Signed by an authorized device; must cover the stable frontier; clients that hold history check the snapshot against their own state before accepting it | A new client has no history to check against, so it must trust the signer. A malicious *member* could compact maliciously; the audit log names them. |
| T11 | Resource abuse | Frame, rate and subscription limits (protocol §8) | — |
| T12 | Lost keys | Key backup / recovery (phase 3 design) | **Data loss if every key holder loses their keys** |

## Out of scope (v0.2)

- Hiding metadata (traffic shape, timing). That needs mixnets or padding.
- Post-compromise security inside a session (MLS-style ratcheting).
- Multi-relay replication and Byzantine relays.
- Compromised client devices.

## Changelog

- **v0.2 (2026-12-23):** doc ids are readable strings (leakage noted); T4 weakened by out-of-order seqs; T2/T3 are now enforced by client chain verification (protocol §6.2), tested in `relay-chain.test.ts`.
- **v0.1 (2026-12-23):** first frozen version.
