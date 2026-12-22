export { CrdtDoc } from "./doc.js";
export { Replica, type ReplicaOptions, type ChannelLike } from "./replica.js";
export type { Storage, StoredDoc, PendingUpdate } from "./storage/types.js";
export { MemoryStorage } from "./storage/memory.js";
export { IndexedDbStorage } from "./storage/indexeddb.js";
// SqliteStorage (Node only) is exported from "@rtse/sdk/sqlite" to keep `node:sqlite` out of browser bundles.
