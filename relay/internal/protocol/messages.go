package protocol

import "fmt"

// Message bodies (spec §4). Byte fields are CBOR byte strings.

type Hello struct {
	Token []byte `cbor:"token"`
}

type Challenge struct {
	Nonce []byte `cbor:"nonce"`
}

type HelloAck struct {
	Sig []byte `cbor:"sig"`
}

type Welcome struct {
	Device []byte `cbor:"device"`
}

type Subscribe struct {
	Doc  string `cbor:"doc"`
	VV   []byte `cbor:"vv"`
	Pos  uint64 `cbor:"pos"`
	Hash []byte `cbor:"hash"`
}

type Entry struct {
	Pos  uint64 `cbor:"pos"`
	Hash []byte `cbor:"hash"`
	Env  []byte `cbor:"env"`
}

type Sync struct {
	Doc     string  `cbor:"doc"`
	HeadPos uint64  `cbor:"head_pos"`
	Entries []Entry `cbor:"entries"`
	Done    bool    `cbor:"done"`           // a large catch-up is split into several SYNC frames; the last has Done
	Snap    []byte  `cbor:"snap,omitempty"` // first frame only: snapshot record replacing entries <= its upto
	Root    []byte  `cbor:"root,omitempty"` // first frame only: the current snapshot's root version (opaque)
}

// Report is a device's safe version: the oldest version any of its queued or future updates
// can depend on (spec §11). Opaque to the relay; the compacting client takes the minimum.
type Report struct {
	Doc string `cbor:"doc"`
	VV  []byte `cbor:"vv"`
}

// CompactReq asks one online writer to build a snapshot (spec §11).
type CompactReq struct {
	Doc     string        `cbor:"doc"`
	ID      []byte        `cbor:"id"`
	Reports []ReportEntry `cbor:"reports"`
}

// ReportEntry is one replica's latest safe version. The compactor replaces its own with a fresh one.
type ReportEntry struct {
	Device []byte `cbor:"device"`
	VV     []byte `cbor:"vv"`
}

type CompactPut struct {
	Doc  string `cbor:"doc"`
	ID   []byte `cbor:"id"`
	Snap []byte `cbor:"snap"` // encoded SnapshotRecord; empty declines the request
}

type Update struct {
	Doc string `cbor:"doc"`
	Env []byte `cbor:"env"`
}

type Broadcast struct {
	Doc  string `cbor:"doc"`
	Pos  uint64 `cbor:"pos"`
	Hash []byte `cbor:"hash"`
	Env  []byte `cbor:"env"`
}

type Ack struct {
	Doc  string `cbor:"doc"`
	Seq  uint64 `cbor:"seq"`
	Pos  uint64 `cbor:"pos"`
	Hash []byte `cbor:"hash"`
}

type Unsubscribe struct {
	Doc string `cbor:"doc"`
}

type Presence struct {
	Doc  string `cbor:"doc"`
	From []byte `cbor:"from,omitempty"` // set by the relay
	Data []byte `cbor:"data"`
}

type ErrorMsg struct {
	Code int    `cbor:"code"`
	Msg  string `cbor:"msg"`
	Doc  string `cbor:"doc,omitempty"`
	Seq  uint64 `cbor:"seq,omitempty"`
}

// Envelope is what a client signs and the relay chains (spec §5). It travels as its
// encoded bytes; the relay reads only the routing fields and never re-encodes it.
// Ct is the XChaCha20-Poly1305 ciphertext of the CRDT update under document key epoch Key;
// the relay cannot decrypt it, but it checks Sig (see VerifyEnvelope).
type Envelope struct {
	Doc      string `cbor:"doc"`
	Device   []byte `cbor:"device"`
	Seq      uint64 `cbor:"seq"`
	Key      uint32 `cbor:"key"`
	VV       []byte `cbor:"vv"`
	PrevPos  uint64 `cbor:"prev_pos"`
	PrevHash []byte `cbor:"prev_hash"`
	Nonce    []byte `cbor:"nonce"`
	Ct       []byte `cbor:"ct"`
	Sig      []byte `cbor:"sig"`
}

// SnapshotRecord replaces log entries 1..Upto (spec §11). Ct is the encrypted CRDT snapshot;
// Hash is the chain hash at Upto, attested by the compacting member's signature.
type SnapshotRecord struct {
	Doc    string `cbor:"doc"`
	Device []byte `cbor:"device"`
	Upto   uint64 `cbor:"upto"`
	Hash   []byte `cbor:"hash"`
	Root   []byte `cbor:"root"`
	Key    uint32 `cbor:"key"`
	Nonce  []byte `cbor:"nonce"`
	Ct     []byte `cbor:"ct"`
	Sig    []byte `cbor:"sig"`
}

// MaxDocIDLen bounds document ids (spec §2).
const MaxDocIDLen = 128

// ValidDocID reports whether id is a usable document id.
func ValidDocID(id string) error {
	if id == "" || len(id) > MaxDocIDLen {
		return fmt.Errorf("doc id must be 1..%d bytes", MaxDocIDLen)
	}
	return nil
}
