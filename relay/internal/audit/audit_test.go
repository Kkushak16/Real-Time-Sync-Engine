package audit

import (
	"crypto/ed25519"
	"database/sql"
	"path/filepath"
	"strings"
	"testing"

	"github.com/Kkushak16/Real-Time-Sync-Engine/relay/internal/protocol"
	"github.com/Kkushak16/Real-Time-Sync-Engine/relay/internal/store"
)

// build writes n signed entries for doc "d" and returns the db path.
func build(t *testing.T, n int) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "r.db")
	st, err := store.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	_, dev, _ := ed25519.GenerateKey(nil)
	prev, prevPos := protocol.GenesisHash, uint64(0)
	for i := 1; i <= n; i++ {
		e := protocol.Envelope{Doc: "d", Device: dev.Public().(ed25519.PublicKey), Seq: uint64(i), PrevPos: prevPos, PrevHash: prev,
			Nonce: make([]byte, protocol.NonceSize), Ct: []byte{byte(i)}}
		if err := protocol.SignEnvelope(&e, dev); err != nil {
			t.Fatal(err)
		}
		b, _ := protocol.Marshal(e)
		got, _, err := st.Append("d", e.Device, e.Seq, e.Ct, b)
		if err != nil {
			t.Fatal(err)
		}
		prev, prevPos = got.Hash, got.Pos
	}
	return path
}

// compact stores a signed snapshot covering entries 1..upto, as the relay does after COMPACT_PUT.
func compact(t *testing.T, path string, upto uint64) {
	t.Helper()
	st, err := store.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	hash, _, _ := st.HashAt("d", upto)
	_, dev, _ := ed25519.GenerateKey(nil)
	rec := protocol.SnapshotRecord{Doc: "d", Device: dev.Public().(ed25519.PublicKey), Upto: upto, Hash: hash, Root: []byte{1},
		Key: 1, Nonce: make([]byte, protocol.NonceSize), Ct: []byte("snap")}
	if err := protocol.SignSnapshot(&rec, dev); err != nil {
		t.Fatal(err)
	}
	b, _ := protocol.Marshal(rec)
	if err := st.PutSnapshot("d", store.Snapshot{Upto: upto, Hash: hash, Root: rec.Root, Rec: b}); err != nil {
		t.Fatal(err)
	}
}

func TestCompactedLogPasses(t *testing.T) {
	path := build(t, 6)
	compact(t, path, 4)
	r, err := check(t, path)
	if err != nil || r[0].Entries != 6 || r[0].Pruned != 4 {
		t.Fatalf("%+v %v", r, err)
	}
}

func TestDetectsTamperingAfterCompaction(t *testing.T) {
	path := build(t, 6)
	compact(t, path, 4)
	tamper(t, path, `UPDATE log SET hash = x'00' WHERE pos = 4`) // pretend a different history led to the snapshot
	if _, err := check(t, path); err == nil || !strings.Contains(err.Error(), "snapshot") && !strings.Contains(err.Error(), "chain") {
		t.Fatalf("want a snapshot or chain error, got %v", err)
	}
	path = build(t, 6)
	compact(t, path, 4)
	tamper(t, path, `UPDATE log SET env = x'' WHERE pos = 5`) // envelope deleted beyond the snapshot
	if _, err := check(t, path); err == nil || !strings.Contains(err.Error(), "no snapshot covers") {
		t.Fatalf("want an uncovered-prune error, got %v", err)
	}
}

func check(t *testing.T, path string) ([]Report, error) {
	t.Helper()
	st, err := store.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	return All(st)
}

func tamper(t *testing.T, path, query string, args ...any) {
	t.Helper()
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec(query, args...); err != nil {
		t.Fatal(err)
	}
}

func TestHonestLogPasses(t *testing.T) {
	r, err := check(t, build(t, 5))
	if err != nil || len(r) != 1 || r[0].Entries != 5 || r[0].Authors != 1 {
		t.Fatalf("%+v %v", r, err)
	}
}

func TestDetectsTampering(t *testing.T) {
	cases := map[string]struct {
		query string
		want  string
	}{
		"edited envelope":  {`UPDATE log SET env = CAST(env || x'00' AS BLOB) WHERE pos = 3`, "does not chain"},
		"deleted entry":    {`DELETE FROM log WHERE pos = 3`, "expected position 3"},
		"rewritten hashes": {"", "signature invalid"}, // set below: re-chained but unsigned change
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			path := build(t, 5)
			if c.query != "" {
				tamper(t, path, c.query)
			} else {
				reforge(t, path)
			}
			if _, err := check(t, path); err == nil || !strings.Contains(err.Error(), c.want) {
				t.Fatalf("want %q, got %v", c.want, err)
			}
		})
	}
}

// reforge changes entry 1's ciphertext and recomputes every hash, as an operator with
// write access to the database could. Only the author's signature exposes it.
func reforge(t *testing.T, path string) {
	t.Helper()
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	rows, err := db.Query(`SELECT pos, env FROM log WHERE doc = 'd' ORDER BY pos`)
	if err != nil {
		t.Fatal(err)
	}
	type row struct {
		pos uint64
		env []byte
	}
	var all []row
	for rows.Next() {
		var r row
		_ = rows.Scan(&r.pos, &r.env)
		all = append(all, r)
	}
	rows.Close()
	var e protocol.Envelope
	_ = protocol.Unmarshal(all[0].env, &e)
	e.Ct = []byte("forged")
	all[0].env, _ = protocol.Marshal(e)
	prev := protocol.GenesisHash
	for _, r := range all {
		h := protocol.ChainHash(prev, r.env)
		if _, err := db.Exec(`UPDATE log SET env = ?, hash = ? WHERE doc = 'd' AND pos = ?`, r.env, h, r.pos); err != nil {
			t.Fatal(err)
		}
		prev = h
	}
}
