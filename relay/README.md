# relay

The sync relay. It is written in Go and stores an append-only, hash-chained log per document in SQLite (pure Go, so no C compiler is needed). It routes opaque envelopes, and from phase 3 on it never sees plaintext.

Protocol: [docs/spec/protocol.md](../docs/spec/protocol.md) (v0.2).

## Run

```bash
go run ./cmd/relay keygen                       # prints root-pub and root-priv (keep root-priv secret)
go run ./cmd/relay serve -root-pub <hex> -addr :8787 -db relay.db
go run ./cmd/relay token -root-priv <hex> -sub <device-pub-hex> -docs '*' -can read,write:main -ttl 24h
```

`serve` prints `READY <addr>` once it is listening (`-addr 127.0.0.1:0` picks a free port).

## Layout

| Path | What |
|---|---|
| `cmd/relay` | CLI: `serve`, `keygen`, `token` |
| `internal/protocol` | frames, messages, tokens, hash chain; shared test vectors; fuzz target |
| `internal/store` | SQLite log: append (idempotent retransmits), head, since |
| `internal/server` | WebSocket handling, handshake, per-doc fan-out, limits, presence |

## Test

```bash
go vet ./...
go test ./...
go test ./internal/protocol -run '^$' -fuzz FuzzDecode -fuzztime 30s
UPDATE_VECTORS=1 go test ./internal/protocol -run TestSharedVectors   # only when the wire format changes on purpose
```

The TypeScript SDK's integration tests (`packages/sdk/test/relay.test.ts`) build this binary and run the client against it.

## Known limits (v0.2)

- Any `Origin` is accepted (`InsecureSkipVerify`). Restrict it before production.
- Single node: SQLite, with one writer.
- Root-signed tokens only. Delegation chains, and revocation before expiry, are not implemented.
- There is no TLS of its own. Run it behind a TLS-terminating proxy (`wss://`).
