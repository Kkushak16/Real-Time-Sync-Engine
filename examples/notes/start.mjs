// Dev demo: builds and starts the Go relay with a fresh root key, then serves the notes page.
import { execFileSync, spawn } from "node:child_process";
import { createPrivateKey, createPublicKey, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { createServer } from "vite";

const here = fileURLToPath(new URL(".", import.meta.url));
const relayDir = fileURLToPath(new URL("../../relay", import.meta.url));
const go = process.env.GO ?? (existsSync("D:/go/bin/go.exe") ? "D:/go/bin/go.exe" : "go");
const bin = `${here}relay-demo${process.platform === "win32" ? ".exe" : ""}`;

execFileSync(go, ["build", "-o", bin, "./cmd/relay"], { cwd: relayDir, stdio: "inherit" });

// Ed25519 root key: raw 32-byte seed -> PKCS#8 -> public key (last 32 bytes of the SPKI DER).
const seed = randomBytes(32);
const der = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]);
const pub = createPublicKey(createPrivateKey({ key: der, format: "der", type: "pkcs8" })).export({ format: "der", type: "spki" }).subarray(-32);

const relay = spawn(bin, ["serve", "-addr", "127.0.0.1:8787", "-db", `${here}demo.db`, "-root-pub", pub.toString("hex")], { stdio: ["ignore", "pipe", "inherit"] });
await new Promise((ok, fail) => {
  createInterface({ input: relay.stdout }).on("line", (l) => l.startsWith("READY") && ok());
  relay.on("exit", (c) => fail(new Error(`relay exited with ${c}`)));
});

const vite = await createServer({ root: here, configFile: `${here}vite.config.ts` });
await vite.listen();
const base = "http://localhost:5173/";
const hash = (name) => `#relay=ws://127.0.0.1:8787&root=${seed.toString("hex")}&name=${name}`;
console.log(`\nOpen two windows:\n  ${base}${hash("alice")}\n  ${base}${hash("bob")}\n\nStop the relay (Ctrl+C here) to see offline editing; restart to see it sync.\n`);

const stop = () => { relay.kill(); vite.close().then(() => process.exit(0)); };
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
