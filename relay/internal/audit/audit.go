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
	Authors int
	Head    []byte
}

// Doc checks one document's log from the first entry to the last.
func Doc(st *store.Store, doc string) (Report, error) {
	r := Report{Doc: doc, Head: protocol.GenesisHash}
	seen := map[string]bool{string(protocol.GenesisHash): true} // hashes at earlier positions
	seqs := map[string]bool{}
	authors := map[string]bool{}
	for {
		batch, err := st.Since(doc, r.Entries, 1000, 8<<20)
		if err != nil {
			return r, err
		}
		if len(batch) == 0 {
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
			if !seen[string(env.PrevHash)] {
				return r, fail("prev_hash is not an earlier entry of this log")
			}
			key := fmt.Sprintf("%x/%d", env.Device, env.Seq)
			if seqs[key] {
				return r, fail("seq %d used twice by one device", env.Seq)
			}
			seqs[key] = true
			authors[string(env.Device)] = true
			seen[string(e.Hash)] = true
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
