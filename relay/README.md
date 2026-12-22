# relay

The sync relay. It is written in Go and stores an append-only, hash-chained log per document in SQLite (pure Go, so no C compiler is needed). It routes end-to-end encrypted envelopes: it never sees plaintext or keys, but it checks every author's signature, so its log can be audited without keys.

Protocol: [docs/spec/protocol.md](../docs/spec/protocol.md) (v0.5).

## Run

```bash
go run ./cmd/relay keygen                       # prints root-pub and root-priv (keep root-priv secret)
go run ./cmd/relay serve -root-pub <hex> -addr :8787 -db relay.db [-compact-every 1000] [-compact-age 0] [-max-offline 720h]
go run ./cmd/relay token -root-priv <hex> -sub <device-pub-hex> -docs '*' -can read,write:main -ttl 24h
go run ./cmd/relay token -root-priv <hex> -sub <agent-pub-hex> -docs <doc> -kind agent -can read,fork -ttl 1h   # an AI agent: forks only
go run ./cmd/relay audit -db relay.db             # verify chain, signatures, prev_pos/prev_hash, seqs, snapshot; needs no document keys
```

`serve` prints `READY <addr>` once it is listening (`-addr 127.0.0.1:0` picks a free port).

## Agents and forks

`<doc>~<name>` is a fork of `<doc>`: an ordinary document with its own log. A token's grant for a document covers its forks. Writing a fork needs `fork` or `write:main`. A token with `-kind agent` never gets `write:main`, even with `admin`. Proposals to merge a fork are stored encrypted and fanned out to the document's subscribers. A merge is the reviewer's own signed update (protocol §12).

## Compaction

The relay cannot read documents, so it asks a client to compact (protocol §11). Every `-compact-every` new entries, or when the oldest entry is older than `-compact-age` (retention; 0 = off), it sends one subscribed writer the version reports of every device seen within `-max-offline`. The client returns a signed, encrypted shallow snapshot. The relay checks it against its log, stores it, and empties the envelope bytes up to it. Hashes stay, so `relay audit` still verifies the whole chain. A device silent for longer than `-max-offline` is left out, and it must start again from the snapshot. `-compact-every -1` turns compaction off.

## Layout

| Path | What |
|---|---|
| `cmd/relay` | CLI: `serve`, `keygen`, `token`, `audit` |
| `internal/protocol` | frames, messages, tokens, hash chain, envelope signatures; shared test vectors; fuzz target |
| `internal/audit` | keyless log verifier (used by `relay audit`) |
| `internal/store` | SQLite log: append (idempotent retransmits), head, since; snapshots, reports, pruning; proposals |
| `internal/server` | WebSocket handling, handshake, per-doc fan-out, limits, presence, compaction requests (`compact.go`), proposals (`propose.go`) |

## Test

```bash
go vet ./...
go test ./...
go test ./internal/protocol -run '^$' -fuzz FuzzDecode -fuzztime 30s
UPDATE_VECTORS=1 go test ./internal/protocol -run TestSharedVectors   # only when the wire format changes on purpose
```

The TypeScript SDK's integration tests (`packages/sdk/test/relay.test.ts`) build this binary and run the client against it.

## Known limits (v0.5)

- Any `Origin` is accepted (`InsecureSkipVerify`). Restrict it before production.
- Single node: SQLite, with one writer.
- Root-signed tokens only. Delegation chains, and revocation before expiry, are not implemented.
- Compaction policy is relay-wide flags, not per document.
- There is no TLS of its own. Run it behind a TLS-terminating proxy (`wss://`).
