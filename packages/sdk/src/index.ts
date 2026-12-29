export { CrdtDoc } from "./doc.js";
export { Doc, Text, List, CMap, type DocEvent } from "./crdt.js";
export { Replica, type ReplicaOptions, type ChannelLike } from "./replica.js";
export { preconnect, takePreconnected, type Preconnected } from "./preconnect.js";
export { RelayConnection, RelayError, type Proposal, type RelayOptions, type RelayStatus } from "./relay.js";
export { forkId, mainDoc, openFork, previewMerge, FORK_SEP, type MergePreview, type TextDiff } from "./agents.js";
export {
  Keyring, MissingKeyError, generateBoxKey, boxKeyFromSeed, sealKeyring, openKeyring, verifyEnvelope, keyringFor,
  docTag, type ProposalInfo,
} from "./crypto.js";
export { Workspace, type WorkspaceEntry, type WorkspaceOptions } from "./workspace.js";
export { generateDeviceKey, publicKeyBytes, keyFromSeed, mintToken, type Claims } from "./auth.js";
export type { Storage, StoredDoc, PendingUpdate, Cursor } from "./storage/types.js";
export { MemoryStorage } from "./storage/memory.js";
export { IndexedDbStorage } from "./storage/indexeddb.js";
// SqliteStorage (Node only) is exported from "@rtse/sdk/sqlite" to keep `node:sqlite` out of browser bundles.
