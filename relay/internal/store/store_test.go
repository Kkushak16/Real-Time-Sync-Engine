package store

import (
	"bytes"
	"errors"
	"path/filepath"
	"testing"

	"github.com/Kkushak16/Real-Time-Sync-Engine/relay/internal/protocol"
)

func open(t *testing.T) *Store {
	t.Helper()
	s, err := Open(filepath.Join(t.TempDir(), "r.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	return s
}

var devA, devB = []byte("device-a"), []byte("device-b")

// app appends an envelope carrying ct; prev varies routing metadata without changing content.
func app(s *Store, doc string, dev []byte, seq uint64, ct string, prev ...byte) (protocol.Entry, bool, error) {
	env, _ := protocol.Marshal(protocol.Envelope{Doc: doc, Device: dev, Seq: seq, Ct: []byte(ct), PrevHash: prev})
	return s.Append(doc, dev, seq, []byte(ct), env)
}

func TestAppendChainsAndOrders(t *testing.T) {
	s := open(t)
	e1, _, err := app(s, "d", devA, 1, "one")
	if err != nil {
		t.Fatal(err)
	}
	e2, _, _ := app(s, "d", devB, 1, "two")
	if e1.Pos != 1 || e2.Pos != 2 {
		t.Fatalf("positions %d %d", e1.Pos, e2.Pos)
	}
	if !bytes.Equal(e1.Hash, protocol.ChainHash(protocol.GenesisHash, e1.Env)) ||
		!bytes.Equal(e2.Hash, protocol.ChainHash(e1.Hash, e2.Env)) {
		t.Fatal("hash chain broken")
	}
	pos, hash, _ := s.Head("d")
	if pos != 2 || !bytes.Equal(hash, e2.Hash) {
		t.Fatal("head wrong")
	}
	got, _ := s.Since("d", 1, 100, 1<<20)
	if len(got) != 1 || got[0].Pos != 2 {
		t.Fatalf("since: %+v", got)
	}
}

func TestEmptyDocHead(t *testing.T) {
	pos, hash, err := open(t).Head("none")
	if err != nil || pos != 0 || !bytes.Equal(hash, protocol.GenesisHash) {
		t.Fatal("empty head wrong")
	}
}

func TestRetransmitIsIdempotent(t *testing.T) {
	s := open(t)
	first, _, _ := app(s, "d", devA, 1, "x")
	again, dup, err := app(s, "d", devA, 1, "x", 0xff) // rebuilt envelope: new prev_hash, same content
	if err != nil || !dup || again.Pos != first.Pos || !bytes.Equal(again.Env, first.Env) {
		t.Fatalf("dup=%v err=%v pos=%d", dup, err, again.Pos)
	}
	if pos, _, _ := s.Head("d"); pos != 1 {
		t.Fatal("retransmit appended twice")
	}
}

func TestSeqRules(t *testing.T) {
	s := open(t)
	app(s, "d", devA, 5, "five")
	if _, _, err := app(s, "d", devA, 3, "late"); err != nil {
		t.Errorf("an unseen lower seq (retried after a rate limit) must be accepted: %v", err)
	}
	if _, _, err := app(s, "d", devA, 5, "different"); !errors.Is(err, ErrSeq) {
		t.Errorf("same seq, new bytes: %v", err)
	}
	if _, _, err := app(s, "d", devB, 1, "b"); err != nil {
		t.Errorf("seq is per device: %v", err)
	}
	if _, _, err := app(s, "other", devA, 1, "o"); err != nil {
		t.Errorf("seq is per doc: %v", err)
	}
}

func TestSinceRespectsByteBudget(t *testing.T) {
	s := open(t)
	for i := uint64(1); i <= 10; i++ {
		app(s, "d", devA, i, string(bytes.Repeat([]byte{1}, 1000)))
	}
	got, _ := s.Since("d", 0, 100, 2500)
	if len(got) != 3 {
		t.Fatalf("expected 3 entries in a 2.5 KB budget, got %d", len(got))
	}
}
