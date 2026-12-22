// Package audit verifies a relay log without any document key: the hash chain, every
// author's signature, that each prev_hash points to an earlier entry, and seq uniqueness.
// An operator or auditor can prove the stored history was not altered, but learns nothing
// about its contents.
package audit

import (
	"bytes"
	"fmt"

	"github.com/Kkushak16/Real-Time-Sync-Engine/relay/internal/protocol"
	"github.com/Kkushak16/Real-Time-Sync-Engine/relay/internal/store"
)

// Report is the result for one document.
type Report struct {
	Doc     string
	Entries uint64
	Pruned  uint64 // entries replaced by the snapshot (only their hashes remain)
	Authors int
	Head    []byte
}

// Doc checks one document's log from the first entry to the last. Entries pruned by a snapshot
// keep only their hashes: the snapshot's signed hash must match the hash at its upto, and the
// chain is recomputed from there on.
func Doc(st *store.Store, doc string) (Report, error) {
	r := Report{Doc: doc, Head: protocol.GenesisHash}
	snap, hasSnap, err := st.Snapshot(doc)
	if err != nil {
		return r, err
	}
	if hasSnap {
		var rec protocol.SnapshotRecord
		if err := protocol.Unmarshal(snap.Rec, &rec); err != nil {
			return r, fmt.Errorf("doc %q: snapshot malformed: %v", doc, err)
		}
		if err := protocol.VerifySnapshot(&rec); err != nil {
			return r, fmt.Errorf("doc %q: %v", doc, err)
		}
		if rec.Doc != doc || rec.Upto != snap.Upto || !bytes.Equal(rec.Hash, snap.Hash) {
			return r, fmt.Errorf("doc %q: snapshot record does not match its index row", doc)
		}
	}
	hashes := map[uint64][]byte{0: protocol.GenesisHash}
	seqs := map[string]bool{}
	authors := map[string]bool{}
	for {
		batch, err := st.Since(doc, r.Entries, 1000, 8<<20)
		if err != nil {
			return r, err
		}
		if len(batch) == 0 {
			if hasSnap && r.Entries < snap.Upto {
				return r, fmt.Errorf("doc %q: log ends before the snapshot's position %d", doc, snap.Upto)
			}
			r.Authors = len(authors)
			return r, nil
		}
		for _, e := range batch {
			fail := func(format string, a ...any) error {
				return fmt.Errorf("doc %q position %d: %s", doc, e.Pos, fmt.Sprintf(format, a...))
			}
			if e.Pos != r.Entries+1 {
				return r, fail("expected position %d", r.Entries+1)
			}
			if len(e.Env) == 0 { // pruned by the snapshot
				if !hasSnap || e.Pos > snap.Upto {
					return r, fail("entry has no envelope and no snapshot covers it")
				}
				if e.Pos == snap.Upto && !bytes.Equal(e.Hash, snap.Hash) {
					return r, fail("hash differs from the one the snapshot's author signed")
				}
				r.Pruned++
				hashes[e.Pos] = e.Hash
				r.Entries, r.Head = e.Pos, e.Hash
				continue
			}
			if hasSnap && e.Pos == snap.Upto && !bytes.Equal(e.Hash, snap.Hash) {
				return r, fail("hash differs from the one the snapshot's author signed")
			}
			if !bytes.Equal(e.Hash, protocol.ChainHash(r.Head, e.Env)) {
				return r, fail("hash does not chain onto the previous entry")
			}
			var env protocol.Envelope
			if err := protocol.Unmarshal(e.Env, &env); err != nil {
				return r, fail("envelope malformed: %v", err)
			}
			if env.Doc != doc {
				return r, fail("envelope belongs to doc %q", env.Doc)
			}
			if err := protocol.VerifyEnvelope(&env); err != nil {
				return r, fail("%v", err)
			}
			if prev, ok := hashes[env.PrevPos]; env.PrevPos >= e.Pos || !ok || !bytes.Equal(prev, env.PrevHash) {
				return r, fail("prev_pos/prev_hash is not an earlier entry of this log")
			}
			key := fmt.Sprintf("%x/%d", env.Device, env.Seq)
			if seqs[key] {
				return r, fail("seq %d used twice by one device", env.Seq)
			}
			seqs[key] = true
			authors[string(env.Device)] = true
			hashes[e.Pos] = e.Hash
			r.Entries, r.Head = e.Pos, e.Hash
		}
	}
}

// All checks every document and stops at the first failure.
func All(st *store.Store) ([]Report, error) {
	docs, err := st.Docs()
	if err != nil {
		return nil, err
	}
	var out []Report
	for _, d := range docs {
		r, err := Doc(st, d)
		if err != nil {
			return out, err
		}
		out = append(out, r)
	}
	return out, nil
}
