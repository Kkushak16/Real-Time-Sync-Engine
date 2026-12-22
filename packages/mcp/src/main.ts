#!/usr/bin/env node
// rtse-mcp: serves the MCP tools over stdio. Configuration comes from the environment:
//   RTSE_RELAY        ws:// or wss:// URL of the relay
//   RTSE_DOC          document id
//   RTSE_TOKEN        hex capability token (kind "agent", can read + fork), from `relay token -kind agent -can read,fork`
//   RTSE_DEVICE_SEED  hex 32-byte seed of this agent's Ed25519 device key (`rtse-mcp pubkey` prints its public key)
//   RTSE_DOC_KEY      hex 32-byte document key, epoch RTSE_KEY_EPOCH (default 1)
//   RTSE_TEXT         text container (default "body"), RTSE_NAME display name (default "Claude")
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Keyring, keyFromSeed } from "@rtse/sdk";
import { AgentSession } from "./agent.js";
import { createServer } from "./server.js";

const env = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`${k} is not set (see the top of main.ts or packages/mcp/README.md)`);
  return v;
};
const fromHex = (h: string) => {
  if (!/^([0-9a-f]{2})+$/i.test(h)) throw new Error("expected hex");
  return Uint8Array.from(h.match(/../g)!, (x) => parseInt(x, 16));
};
const toHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

const device = await keyFromSeed(fromHex(env("RTSE_DEVICE_SEED")));
if (process.argv[2] === "pubkey") {
  console.log(toHex(device.publicKey));
  process.exit(0);
}

const doc = env("RTSE_DOC");
// shortcut: the document key comes from the environment; deliver it sealed (openKeyring) once agents get box keys.
const epoch = Number(process.env.RTSE_KEY_EPOCH ?? 1);
const session = await AgentSession.open({
  url: env("RTSE_RELAY"), token: fromHex(env("RTSE_TOKEN")), deviceKey: device.privateKey, devicePublicKey: device.publicKey,
  doc, keys: new Keyring(doc, [[epoch, fromHex(env("RTSE_DOC_KEY"))]], epoch),
  text: process.env.RTSE_TEXT, name: process.env.RTSE_NAME,
});
await createServer(session).connect(new StdioServerTransport());

const stop = () => void session.close().finally(() => process.exit(0));
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
process.stdin.on("close", stop);
