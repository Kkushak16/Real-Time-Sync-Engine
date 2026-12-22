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
