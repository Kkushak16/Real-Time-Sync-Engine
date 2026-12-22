# @rtse/mcp

An MCP server that lets an AI agent (Claude Code, Claude Desktop, any MCP client) work on a Real-Time Sync Engine document as a **reviewed collaborator**. The agent cannot change the document: every edit goes to a fork, and a human accepts or rejects it (ADR-0005, protocol §12).

## Tools

| Tool | What it does |
|---|---|
| `read_document` | The document's current text, and the proposals on it |
| `propose_edit` | `{title, summary, edits: [{find, replace}]}`: applies the edits to a new fork and asks for review. Each `find` must occur exactly once. |
| `list_proposals` | Proposals and their state: `open`, `accepted`, `rejected` |
| `wait_for_review` | `{fork, timeout_seconds}`: waits for a human's decision |

While it works, the agent shows up in presence as an AI agent ("editing", "waiting for review").

## Run

The demo writes a ready config: `npm run demo` prints `claude --mcp-config examples/notes/mcp.json`. To set it up by hand:

```bash
npm run build                                   # builds the SDK and this package
RTSE_DEVICE_SEED=<64 hex> node packages/mcp/dist/main.js pubkey    # the agent's public key
relay token -root-priv <hex> -sub <agent-pub> -docs <doc> -kind agent -can read,fork -ttl 1h
```

| Variable | Meaning |
|---|---|
| `RTSE_RELAY` | relay URL (`ws://` or `wss://`) |
| `RTSE_DOC` | document id |
| `RTSE_TOKEN` | hex token: kind `agent`, `read` + `fork` |
| `RTSE_DEVICE_SEED` | hex 32-byte seed of the agent's Ed25519 key |
| `RTSE_DOC_KEY`, `RTSE_KEY_EPOCH` | the document key (default epoch 1) |
| `RTSE_TEXT`, `RTSE_NAME` | text container (default `body`), display name (default `Claude`) |

**Security:** whoever runs this server holds the document key and can read the whole document. The relay stops the agent from writing to it, but not from reading it. Keep the config file private (the demo's `mcp.json` is git-ignored). The key comes from the environment for now; delivering it sealed to an agent box key is deferred.

## Test

`npm test` builds the Go relay. An MCP client then drives these tools in-process while a human client previews, accepts and rejects (`test/mcp.test.ts`).
