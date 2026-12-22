# ADR-0005: AI agents are scoped collaborators that write only to forks

- Status: Accepted
- Date: 2026-12-23

## Context

AI agents increasingly edit shared documents. Giving an agent the same write access as a human makes its changes hard to review and hard to undo. Local-first history makes a pull-request model possible: the agent proposes, the human reviews.

## Decision

1. **Identity.** An agent is a principal with its own Ed25519 device key and the `kind: agent` claim in its capability token. Its presence carries a distinct type, so UIs can show "Claude is editing §2".
2. **Scope.** An agent token grants `fork` and `read`, but **not** `write:main`. A token may be limited to particular documents or containers, and it expires (default 1 hour).
3. **Key access.** The agent receives the document key wrapped for its key. This is the explicit trust decision, and the audit log records it. Revoking the token triggers key rotation (ADR-0003).
4. **Workflow.**
   - The agent forks at the current frontier.
   - It edits its fork. The fork syncs through the relay like any document, so humans can watch it live.
   - It opens a proposal: `{fork_id, base_frontier, summary}`.
   - A human sees a diff (Loro `diff` between base and fork head), then merges all of it, merges part of it (cherry-pick, phase 5 stretch), or rejects it.
   - A merge is a normal signed update by the *human*, and it references the proposal id.
5. **MCP server.** It exposes `open_doc`, `read_doc`, `fork`, `edit`, `propose` and `presence` as tools, so any MCP client (Claude Code, Claude Desktop) can join as an agent.

## Consequences

- (+) Agents never change `main` directly. Every agent change can be traced to a proposal and a human approval.
- (+) This is new: no current sync engine treats agents as first-class principals.
- (−) Merging becomes harder when `main` moves while the fork is open. CRDT merge always succeeds, but the result may not be what either side meant. The review UI should show a three-way view.
- (−) Holding a document key means the agent's host can read the document. That is inherent, and it must be stated plainly in the UI.

## Implementation (v0.5, 2026-12-23)

Built in phase 5. Differences from the plan above:

1. **Forks are ordinary documents named `<doc>~<name>`.** They reuse the whole stack: log, hash chain, signatures, encryption (the document's keys under the fork's id), compaction, audit. The relay needs only an id rule and a capability rule. A new fork starts from the author's local copy; that base is never sent to the fork's log.
2. **The relay enforces agent scope.** `kind: "agent"` tokens never get `write:main`, even with `admin`. A fork write needs `fork` or `write:main` on its document.
3. **Proposals are relay-stored, encrypted metadata** (`PROPOSE` / `PROPOSAL` / `RESOLVE`). The title, summary and base version are readable only by members. The verdict is advisory: the content is decided by the reviewer's signed merge in the log.
4. **Merge = `Replica.merge(update)`:** the reviewer imports the fork's operations and sends them as its own update. The agent's operations keep the agent's Loro peer id; the log entry is signed by the human.
5. **Forks pin their base through the compaction reports** (§11): the proposer reports the minimum of its safe version and its pins until the verdict. An abandoned fork stops pinning after `max-offline`.
6. **MCP server (`packages/mcp`)** has four tools: `read_document`, `propose_edit` (find/replace edits on a new fork, then propose), `list_proposals`, `wait_for_review`. Forking, editing and proposing are one tool, so an agent cannot leave half-made forks behind. Presence is sent automatically.
7. **Deferred:** cherry-pick (partial merge), a three-way view in the UI (the preview shows the merged result as a diff against main), a merge envelope that names its proposal, sealed key delivery to agents (the MCP server takes the key from its environment).

Exit test: a real Claude (Claude Code, headless) read the notes demo through the MCP server and proposed a spelling fix. A human previewed the live diff in the browser and accepted it. `relay audit` verified both logs, and the relay database held no plaintext.
