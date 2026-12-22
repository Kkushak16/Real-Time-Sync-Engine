// MCP tools over an AgentSession. Any MCP client (Claude Code, Claude Desktop) joins as an agent.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { AgentSession } from "./agent.js";

export { AgentSession, type AgentConfig } from "./agent.js";

const text = (value: unknown) => ({ content: [{ type: "text" as const, text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }] });
const fail = (e: unknown) => ({ ...text(e instanceof Error ? e.message : String(e)), isError: true });

export function createServer(session: AgentSession): McpServer {
  const server = new McpServer(
    { name: "rtse", version: "0.1.0" },
    {
      instructions:
        "You are a collaborator on a shared, end-to-end encrypted document. You cannot change it directly: " +
        "propose_edit puts your change on a fork and asks the humans to review it. Read the document first.",
    },
  );

  server.registerTool("read_document", {
    title: "Read the shared document",
    description: "Returns the document's current text and the proposals waiting for review or already decided.",
  }, async () => {
    try {
      return text(await session.read());
    } catch (e) {
      return fail(e);
    }
  });

  server.registerTool("propose_edit", {
    title: "Propose an edit for human review",
    description:
      "Applies find/replace edits to a new fork of the document and asks the humans to accept or reject it. " +
      "Each `find` must occur exactly once in the current text (include surrounding words to make it unique). " +
      "The humans see the fork live and a diff; nothing changes in the document until one of them accepts.",
    inputSchema: {
      title: z.string().min(1).max(200).describe("One line: what the change does"),
      summary: z.string().max(4000).default("").describe("Why, for the reviewer"),
      edits: z.array(z.object({ find: z.string().min(1), replace: z.string() })).min(1).max(50),
    },
  }, async ({ title, summary, edits }) => {
    try {
      const r = await session.proposeEdit(title, summary, edits);
      return text({ ...r, state: "open", next: "Call wait_for_review with this fork to learn the decision." });
    } catch (e) {
      return fail(e);
    }
  });

  server.registerTool("list_proposals", {
    title: "List proposals",
    description: "Proposals on this document (yours and others'), with their state: open, accepted or rejected.",
  }, async () => text(session.list()));

  server.registerTool("wait_for_review", {
    title: "Wait for a human's decision",
    description: "Waits until a human accepts or rejects the given fork, up to the timeout. Returns the state.",
    inputSchema: {
      fork: z.string().min(1),
      timeout_seconds: z.number().int().min(1).max(600).default(120),
    },
  }, async ({ fork, timeout_seconds }) => {
    const state = await session.waitForReview(fork, timeout_seconds * 1000);
    if (state === "accepted") await new Promise((r) => setTimeout(r, 300)); // let the merge arrive before a re-read
    return text({ fork, state, text: state === "accepted" ? session.text() : undefined });
  });

  return server;
}
