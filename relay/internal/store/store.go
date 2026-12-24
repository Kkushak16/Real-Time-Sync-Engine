// Package store is the relay's append-only, hash-chained log per document (SQLite).
// It stores envelopes as opaque bytes.
package store

import (
	"bytes"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/Kkushak16/Real-Time-Sync-Engine/relay/internal/protocol"
	"golang.org/x/crypto/blake2b"
	_ "modernc.org/sqlite"
)

// ErrSeq means the device already stored a different update under this seq.
// Seqs may arrive out of order (a rate-limited update is retried after later ones): CRDT
// updates commute, so only uniqueness per (doc, device) is enforced.
var ErrSeq = errors.New("seq not increasing")

type Store struct{ db *sql.DB }

func Open(path string) (*Store, error) {
	db, err := sql.Open("sqlite", path)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1) // one writer; callers serialize per document anyway
	_, err = db.Exec(`
		PRAGMA journal_mode = WAL;
		PRAGMA busy_timeout = 5000;
		CREATE TABLE IF NOT EXISTS log (
			doc TEXT NOT NULL, pos INTEGER NOT NULL, hash BLOB NOT NULL,
			device BLOB NOT NULL, seq INTEGER NOT NULL, env BLOB NOT NULL,
			PRIMARY KEY (doc, pos));
		CREATE UNIQUE INDEX IF NOT EXISTS log_device_seq ON log (doc, device, seq);
		CREATE TABLE IF NOT EXISTS snapshots (
			doc TEXT PRIMARY KEY, upto INTEGER NOT NULL, hash BLOB NOT NULL, root BLOB NOT NULL, rec BLOB NOT NULL);
		CREATE TABLE IF NOT EXISTS reports (
			doc TEXT NOT NULL, device BLOB NOT NULL, vv BLOB NOT NULL, seen INTEGER NOT NULL,
			PRIMARY KEY (doc, device));
		CREATE TABLE IF NOT EXISTS proposals (
			doc TEXT NOT NULL, fork TEXT NOT NULL, device BLOB NOT NULL, kind TEXT NOT NULL,
			data BLOB NOT NULL, state TEXT NOT NULL, by BLOB, at INTEGER NOT NULL,
			PRIMARY KEY (doc, fork));`)
	if err == nil {
		// Phase 4 columns: ct_hash keeps retransmit dedup working after env is pruned; at drives age-based compaction.
		for _, col := range []string{"ct_hash BLOB", "at INTEGER NOT NULL DEFAULT 0"} {
			if _, e := db.Exec("ALTER TABLE log ADD COLUMN " + col); e != nil && !strings.Contains(e.Error(), "duplicate column") {
				err = e
			}
		}
	}
	if err != nil {
		db.Close()
		return nil, fmt.Errorf("init schema: %w", err)
	}
	return &Store{db: db}, nil
}

func ctHash(ct []byte) []byte {
	h := blake2b.Sum256(ct)
	return h[:]
}

func (s *Store) Close() error { return s.db.Close() }

// Head returns the last position and hash of doc's log (0 and the genesis hash if empty).
func (s *Store) Head(doc string) (uint64, []byte, error) {
	var pos uint64
	var hash []byte
	err := s.db.QueryRow(`SELECT pos, hash FROM log WHERE doc = ? ORDER BY pos DESC LIMIT 1`, doc).Scan(&pos, &hash)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, protocol.GenesisHash, nil
	}
	return pos, hash, err
}

// HashAt returns the hash stored at pos (ok=false if no such entry).
func (s *Store) HashAt(doc string, pos uint64) ([]byte, bool, error) {
	var hash []byte
	err := s.db.QueryRow(`SELECT hash FROM log WHERE doc = ? AND pos = ?`, doc, pos).Scan(&hash)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, false, nil
	}
	return hash, err == nil, err
}

// Append chains env onto doc's log. A retransmit of an already stored (device, seq) with the
// same content (ct) returns the original entry with dup=true: on reconnect a client rebuilds the
// envelope, so routing fields such as prev_hash may differ. Callers must serialize appends per doc.
func (s *Store) Append(doc string, device []byte, seq uint64, ct, env []byte) (e protocol.Entry, dup bool, err error) {
	tx, err := s.db.Begin()
	if err != nil {
		return e, false, err
	}
	defer tx.Rollback()

	var oldPos uint64
	var oldHash, oldEnv, oldCt []byte
	err = tx.QueryRow(`SELECT pos, hash, env, ct_hash FROM log WHERE doc = ? AND device = ? AND seq = ?`, doc, device, seq).Scan(&oldPos, &oldHash, &oldEnv, &oldCt)
	switch {
	case err == nil:
		same := bytes.Equal(oldCt, ctHash(ct))
		if oldCt == nil { // row from before phase 4
			var old protocol.Envelope
			same = protocol.Unmarshal(oldEnv, &old) == nil && bytes.Equal(old.Ct, ct)
		}
		if same {
			return protocol.Entry{Pos: oldPos, Hash: oldHash, Env: oldEnv}, true, nil
		}
		return e, false, ErrSeq // same seq, different content
	case !errors.Is(err, sql.ErrNoRows):
		return e, false, err
	}

	prevPos, prevHash := uint64(0), protocol.GenesisHash
	err = tx.QueryRow(`SELECT pos, hash FROM log WHERE doc = ? ORDER BY pos DESC LIMIT 1`, doc).Scan(&prevPos, &prevHash)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return e, false, err
	}
	e = protocol.Entry{Pos: prevPos + 1, Hash: protocol.ChainHash(prevHash, env), Env: env}
	if _, err = tx.Exec(`INSERT INTO log (doc, pos, hash, device, seq, env, ct_hash, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		doc, e.Pos, e.Hash, device, seq, env, ctHash(ct), time.Now().Unix()); err != nil {
		return e, false, err
	}
	return e, false, tx.Commit()
}

// Docs lists every document that has a log.
func (s *Store) Docs() ([]string, error) {
	rows, err := s.db.Query(`SELECT DISTINCT doc FROM log ORDER BY doc`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var d string
		if err := rows.Scan(&d); err != nil {
			return nil, err
		}
		out = append(out, d)
	}
	return out, rows.Err()
}

// Since returns entries with pos > after, in order, stopping at limit entries or about maxBytes.
func (s *Store) Since(doc string, after uint64, limit, maxBytes int) ([]protocol.Entry, error) {
	rows, err := s.db.Query(`SELECT pos, hash, env FROM log WHERE doc = ? AND pos > ? ORDER BY pos LIMIT ?`, doc, after, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []protocol.Entry
	size := 0
	for rows.Next() {
		var e protocol.Entry
		if err := rows.Scan(&e.Pos, &e.Hash, &e.Env); err != nil {
			return nil, err
		}
		out = append(out, e)
		if size += len(e.Env) + 64; size >= maxBytes {
			break
		}
	}
	return out, rows.Err()
}

// Snapshot is the stored compaction snapshot of a doc (spec §11).
type Snapshot struct {
	Upto uint64
	Hash []byte
	Root []byte
	Rec  []byte // encoded protocol.SnapshotRecord
}

// Snapshot returns doc's current snapshot, if any.
func (s *Store) Snapshot(doc string) (Snapshot, bool, error) {
	var sn Snapshot
	err := s.db.QueryRow(`SELECT upto, hash, root, rec FROM snapshots WHERE doc = ?`, doc).Scan(&sn.Upto, &sn.Hash, &sn.Root, &sn.Rec)
	if errors.Is(err, sql.ErrNoRows) {
		return sn, false, nil
	}
	return sn, err == nil, err
}

// PutSnapshot stores sn and prunes the envelopes it covers (pos <= sn.Upto). Positions, hashes,
// devices, seqs and ct hashes stay, so the chain and retransmit dedup still work.
// Callers check sn.Hash against the log and serialize per doc.
func (s *Store) PutSnapshot(doc string, sn Snapshot) error {
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err = tx.Exec(`INSERT INTO snapshots (doc, upto, hash, root, rec) VALUES (?, ?, ?, ?, ?)
		ON CONFLICT (doc) DO UPDATE SET upto = excluded.upto, hash = excluded.hash, root = excluded.root, rec = excluded.rec`,
		doc, sn.Upto, sn.Hash, sn.Root, sn.Rec); err != nil {
		return err
	}
	if _, err = tx.Exec(`UPDATE log SET env = x'' WHERE doc = ? AND pos <= ?`, doc, sn.Upto); err != nil {
		return err
	}
	return tx.Commit()
}

// PutReport records a device's latest safe version for doc.
func (s *Store) PutReport(doc string, device, vv []byte, seen time.Time) error {
	_, err := s.db.Exec(`INSERT INTO reports (doc, device, vv, seen) VALUES (?, ?, ?, ?)
		ON CONFLICT (doc, device) DO UPDATE SET vv = excluded.vv, seen = excluded.seen`, doc, device, vv, seen.Unix())
	return err
}

// AddReplica records that device follows doc, with an empty report if it has none yet. An empty
// report blocks compaction until the device's real one arrives (or it goes silent past max-offline):
// its queued edits may depend on any history, and a REPORT can be lost when the relay crashes.
func (s *Store) AddReplica(doc string, device []byte, seen time.Time) error {
	_, err := s.db.Exec(`INSERT INTO reports (doc, device, vv, seen) VALUES (?, ?, x'', ?)
		ON CONFLICT (doc, device) DO NOTHING`, doc, device, seen.Unix())
	return err
}

// Report is one device's latest safe version.
type Report struct {
	Device []byte
	VV     []byte
}

// Reports returns the reports of devices seen at or after since: the replicas compaction must respect.
func (s *Store) Reports(doc string, since time.Time) ([]Report, error) {
	rows, err := s.db.Query(`SELECT device, vv FROM reports WHERE doc = ? AND seen >= ? ORDER BY device`, doc, since.Unix())
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Report
	for rows.Next() {
		var r Report
		if err := rows.Scan(&r.Device, &r.VV); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// OldestSince returns when the oldest entry after pos was appended (ok=false if none).
func (s *Store) OldestSince(doc string, pos uint64) (time.Time, bool, error) {
	var at sql.NullInt64
	err := s.db.QueryRow(`SELECT MIN(at) FROM log WHERE doc = ? AND pos > ?`, doc, pos).Scan(&at)
	if err != nil || !at.Valid {
		return time.Time{}, false, err
	}
	return time.Unix(at.Int64, 0), true, nil
}

// Proposal is a stored merge proposal (spec §12).
type Proposal struct {
	Fork, Kind, State string
	Device, Data, By  []byte
}

// GetProposal returns the proposal for fork (ok=false if none).
func (s *Store) GetProposal(doc, fork string) (Proposal, bool, error) {
	p := Proposal{Fork: fork}
	err := s.db.QueryRow(`SELECT device, kind, data, state, by FROM proposals WHERE doc = ? AND fork = ?`, doc, fork).
		Scan(&p.Device, &p.Kind, &p.Data, &p.State, &p.By)
	if errors.Is(err, sql.ErrNoRows) {
		return p, false, nil
	}
	return p, err == nil, err
}

// PutProposal opens a proposal, or replaces the data of an open one.
func (s *Store) PutProposal(doc string, p Proposal, at time.Time) error {
	_, err := s.db.Exec(`INSERT INTO proposals (doc, fork, device, kind, data, state, at) VALUES (?, ?, ?, ?, ?, 'open', ?)
		ON CONFLICT (doc, fork) DO UPDATE SET data = excluded.data, at = excluded.at`,
		doc, p.Fork, p.Device, p.Kind, p.Data, at.UnixNano())
	return err
}

// ResolveProposal records the decision on an open proposal.
func (s *Store) ResolveProposal(doc, fork, state string, by []byte) error {
	_, err := s.db.Exec(`UPDATE proposals SET state = ?, by = ? WHERE doc = ? AND fork = ? AND state = 'open'`, state, by, doc, fork)
	return err
}

// OpenProposals lists doc's open proposals, oldest first.
func (s *Store) OpenProposals(doc string) ([]Proposal, error) {
	rows, err := s.db.Query(`SELECT fork, device, kind, data, state FROM proposals WHERE doc = ? AND state = 'open' ORDER BY at`, doc)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Proposal
	for rows.Next() {
		var p Proposal
		if err := rows.Scan(&p.Fork, &p.Device, &p.Kind, &p.Data, &p.State); err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	return out, rows.Err()
}
