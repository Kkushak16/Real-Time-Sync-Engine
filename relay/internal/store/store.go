// Package store is the relay's append-only, hash-chained log per document (SQLite).
// It stores envelopes as opaque bytes.
package store

import (
	"bytes"
	"database/sql"
	"errors"
	"fmt"

	"github.com/Kkushak16/Real-Time-Sync-Engine/relay/internal/protocol"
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
		CREATE UNIQUE INDEX IF NOT EXISTS log_device_seq ON log (doc, device, seq);`)
	if err != nil {
		db.Close()
		return nil, fmt.Errorf("init schema: %w", err)
	}
	return &Store{db: db}, nil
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
	var oldHash, oldEnv []byte
	err = tx.QueryRow(`SELECT pos, hash, env FROM log WHERE doc = ? AND device = ? AND seq = ?`, doc, device, seq).Scan(&oldPos, &oldHash, &oldEnv)
	switch {
	case err == nil:
		var old protocol.Envelope
		if protocol.Unmarshal(oldEnv, &old) == nil && bytes.Equal(old.Ct, ct) {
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
	if _, err = tx.Exec(`INSERT INTO log (doc, pos, hash, device, seq, env) VALUES (?, ?, ?, ?, ?, ?)`,
		doc, e.Pos, e.Hash, device, seq, env); err != nil {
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
