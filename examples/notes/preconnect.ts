// Runs before main.ts: opens the relay socket while the CRDT WASM and the rest of the page load.
// It imports nothing that waits on the WASM; main.ts adopts the socket with takePreconnected.
import { preconnect } from "@rtse/sdk/preconnect";

const params = new URLSearchParams(location.hash.slice(1));
preconnect(params.get("relay") ?? `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}`);
