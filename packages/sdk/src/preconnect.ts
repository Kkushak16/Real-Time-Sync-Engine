/**
 * Open the relay socket before the rest of the SDK (and its CRDT WASM) has loaded, so the TCP, TLS
 * and WebSocket handshake overlaps page load. Import this module on its own, from an entry script
 * that runs first: it must not import anything that waits on the WASM. Pass the result to
 * `RelayOptions.socket`, which replays any frames that arrived before it was adopted.
 */
export interface Preconnected {
  ws: WebSocket;
  /** Frames received before the connection adopted the socket, in order. */
  early: ArrayBuffer[];
  /** Stop buffering: the adopter has its own handlers now. */
  stop(): void;
}

let pending: Preconnected | undefined;

export function preconnect(url: string): Preconnected {
  const ws = new WebSocket(url);
  ws.binaryType = "arraybuffer";
  const early: ArrayBuffer[] = [];
  const buffer = (e: MessageEvent) => early.push(e.data as ArrayBuffer);
  ws.addEventListener("message", buffer);
  return (pending = { ws, early, stop: () => ws.removeEventListener("message", buffer) });
}

/** The socket `preconnect` opened for `url`, once; undefined if there is none. */
export function takePreconnected(url: string): Preconnected | undefined {
  const p = pending;
  if (!p || p.ws.url !== new URL(url).href) return undefined;
  pending = undefined;
  return p;
}
