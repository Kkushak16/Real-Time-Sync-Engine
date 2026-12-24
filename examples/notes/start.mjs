// Dev demo: builds and starts the Go relay, then serves the notes page.
// The root key and the document key are kept in demo-keys.json (git-ignored) so demo.db stays readable across runs.
import { execFileSync, spawn } from "node:child_process";
import { createPrivateKey, createPublicKey, randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { createServer } from "vite";

const here = fileURLToPath(new URL(".", import.meta.url));
const relayDir = fileURLToPath(new URL("../../relay", import.meta.url));
const go = process.env.GO ?? (existsSync("D:/go/bin/go.exe") ? "D:/go/bin/go.exe" : "go");
const bin = `${here}relay-demo${process.platform === "win32" ? ".exe" : ""}`;

execFileSync(go, ["build", "-o", bin, "./cmd/relay"], { cwd: relayDir, stdio: "inherit" });
// The MCP server runs from packages/mcp/dist, which imports the SDK's dist.
execFileSync("npm", ["run", "build", "-w", "packages/sdk", "-w", "packages/mcp"], { cwd: `${here}../..`, stdio: "inherit", shell: true });

// Ed25519 root key: raw 32-byte seed -> PKCS#8 -> public key (last 32 bytes of the SPKI DER).
const keysFile = `${here}demo-keys.json`;
const keys = existsSync(keysFile)
  ? JSON.parse(readFileSync(keysFile, "utf8"))
  : { root: randomBytes(32).toString("hex"), doc: randomBytes(32).toString("hex") };
keys.agent ??= randomBytes(32).toString("hex"); // the AI agent's own device key
writeFileSync(keysFile, JSON.stringify(keys));
const pubOf = (seedHex) => {
  const der = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(seedHex, "hex")]);
  return createPublicKey(createPrivateKey({ key: der, format: "der", type: "pkcs8" })).export({ format: "der", type: "spki" }).subarray(-32);
};
const pub = pubOf(keys.root);

// The agent works on the workspace's "Welcome" note; its relay id is a MAC of the name (spec §13).
const { Keyring, docTag } = await import("../../packages/sdk/dist/index.js");
const welcome = docTag(new Keyring("notes", [[1, Buffer.from(keys.doc, "hex")]], 1), "notes", "Welcome");
// An agent token: kind "agent", read + fork only, so the relay refuses its writes to the note itself.
const agentToken = execFileSync(bin, ["token", "-root-priv", keys.root + pub.toString("hex"), "-sub", pubOf(keys.agent).toString("hex"),
  "-kind", "agent", "-can", "read,fork", "-docs", "notes/*", "-ttl", "8h"], { encoding: "utf8" }).trim();
// mcp.json holds the agent's token and the document key: it is git-ignored and stays on this machine.
const mcpFile = `${here}mcp.json`;
writeFileSync(mcpFile, JSON.stringify({ mcpServers: { rtse: {
  command: "node", args: [fileURLToPath(new URL("../../packages/mcp/dist/main.js", import.meta.url))],
  env: { RTSE_RELAY: "ws://127.0.0.1:8787", RTSE_DOC: welcome, RTSE_TOKEN: agentToken, RTSE_DEVICE_SEED: keys.agent, RTSE_DOC_KEY: keys.doc },
} } }, null, 2));

const relay = spawn(bin, ["serve", "-addr", "127.0.0.1:8787", "-db", `${here}demo.db`, "-root-pub", pub.toString("hex")], { stdio: ["ignore", "pipe", "inherit"] });
await new Promise((ok, fail) => {
  createInterface({ input: relay.stdout }).on("line", (l) => l.startsWith("READY") && ok());
  relay.on("exit", (c) => fail(new Error(`relay exited with ${c}`)));
});

const vite = await createServer({ root: here, configFile: `${here}vite.config.ts` });
await vite.listen();
const base = "http://localhost:5173/";
// The URL fragment never reaches a server: the document key goes to the browsers, not the relay.
const hash = (name) => `#relay=ws://127.0.0.1:8787&root=${keys.root}&key=${keys.doc}&name=${name}`;
console.log(`\nOpen two windows:\n  ${base}${hash("alice")}\n  ${base}${hash("bob")}\n\nStop the relay (Ctrl+C here) to see offline editing; restart to see it sync.\n`);
console.log(`Let Claude propose edits to the Welcome note (it can only write to forks; you accept or reject in the page):\n  claude --mcp-config ${mcpFile}\n`);

const stop = () => { relay.kill(); vite.close().then(() => process.exit(0)); };
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
