package server

import (
	"bytes"
	"crypto/rand"

	"github.com/Kkushak16/Real-Time-Sync-Engine/relay/internal/protocol"
	"github.com/Kkushak16/Real-Time-Sync-Engine/relay/internal/store"
)

// Fleet-aware compaction (spec §11, ADR-0004). The relay can't read documents, so it asks a
// member to build the snapshot. It hands over every recent replica's safe version, and the
// member cuts history only below the minimum, so no replica that might still send edits is
// left behind.

type compactReq struct {
	id      []byte
	conn    *conn
	sent    int64           // unix nanos
	devices map[string]bool // whose reports the request carried
	stale   bool            // a replica it didn't account for reported since
	recheck bool            // an accounted replica reported since: worth asking again after a decline
}

// maybeCompact sends a COMPACT_REQ if the policy says one is due. Call with h.mu held.
func (c *conn) maybeCompact(doc string, h *docHub, head uint64) {
	cfg := &c.srv.cfg
	now := cfg.Now()
	if cfg.CompactEvery < 0 {
		return
	}
	if r := h.req; r != nil && !r.stale && now.UnixNano()-r.sent < cfg.CompactTimeout.Nanoseconds() {
		return
	}
	snap, _, err := c.srv.store.Snapshot(doc)
	if err != nil {
		return
	}
	due := head-snap.Upto >= uint64(cfg.CompactEvery)
	if !due && cfg.CompactAge > 0 {
		at, ok, _ := c.srv.store.OldestSince(doc, snap.Upto)
		due = ok && now.Sub(at) >= cfg.CompactAge
	}
	if !due {
		return
	}
	var w *conn
	for o := range h.subs {
		if o.claims.CanWrite(doc) {
			w = o
			break
		}
	}
	if w == nil {
		return
	}
	reports, err := c.srv.store.Reports(doc, now.Add(-cfg.MaxOffline))
	if err != nil || len(reports) == 0 {
		return
	}
	for _, r := range reports {
		if len(r.VV) == 0 {
			return // a replica that hasn't reported yet may hold edits on any history
		}
	}
	req := &compactReq{id: make([]byte, 16), conn: w, sent: now.UnixNano(), devices: map[string]bool{}}
	rand.Read(req.id)
	vvs := make([]protocol.ReportEntry, 0, len(reports))
	for _, r := range reports {
		vvs = append(vvs, protocol.ReportEntry{Device: r.Device, VV: r.VV})
		req.devices[string(r.Device)] = true
	}
	h.req = req
	w.enqueue(protocol.TypeCompactReq, protocol.CompactReq{Doc: doc, ID: req.id, Reports: vvs})
}

func (c *conn) report(m protocol.Report) {
	if !c.subs[m.Doc] {
		c.fail(protocol.CodeForbidden, "subscribe before reporting", m.Doc, 0)
		return
	}
	if len(m.VV) > c.srv.cfg.MaxPresence {
		c.fail(protocol.CodeTooLarge, "report too large", m.Doc, 0)
		return
	}
	h := c.srv.hub(m.Doc)
	h.mu.Lock()
	defer h.mu.Unlock()
	if err := c.srv.store.PutReport(m.Doc, c.claims.Sub, m.VV, c.srv.cfg.Now()); err != nil {
		c.fail(protocol.CodeMalformed, "storage error", m.Doc, 0)
		return
	}
	if h.req != nil {
		if h.req.devices[string(c.claims.Sub)] {
			h.req.recheck = true
		} else {
			h.req.stale = true // its snapshot could cut history this replica still needs
		}
	}
	if head, _, err := c.srv.store.Head(m.Doc); err == nil {
		c.maybeCompact(m.Doc, h, head) // also lets age-based retention run on a quiet doc
	}
}

func (c *conn) compactPut(m protocol.CompactPut) {
	if !c.subs[m.Doc] || !c.claims.CanWrite(m.Doc) {
		c.fail(protocol.CodeForbidden, "compaction needs write access and a subscription", m.Doc, 0)
		return
	}
	h := c.srv.hub(m.Doc)
	h.mu.Lock()
	defer h.mu.Unlock()
	if r := h.req; r == nil || r.conn != c || r.stale || !bytes.Equal(r.id, m.ID) {
		// An honest client loses this race when a new report or the timeout voids its request.
		// Dropping it is safe: the relay asks again, and an error would halt the client's doc.
		c.srv.cfg.Log.Info("compaction put ignored: request expired or superseded", "doc", m.Doc)
		return
	}
	if len(m.Snap) == 0 { // declined (nothing to cut yet): ask again only once there is news
		recheck := h.req.recheck
		h.req = nil
		if head, _, err := c.srv.store.Head(m.Doc); err == nil && recheck {
			c.maybeCompact(m.Doc, h, head)
		}
		return
	}
	var rec protocol.SnapshotRecord
	if err := protocol.Unmarshal(m.Snap, &rec); err != nil {
		c.fail(protocol.CodeMalformed, "snapshot malformed", m.Doc, 0)
		return
	}
	if rec.Doc != m.Doc || !bytes.Equal(rec.Device, c.claims.Sub) || protocol.VerifySnapshot(&rec) != nil {
		c.fail(protocol.CodeMalformed, "snapshot doc, device or signature invalid", m.Doc, 0)
		return
	}
	head, _, err := c.srv.store.Head(m.Doc)
	cur, hasCur, err2 := c.srv.store.Snapshot(m.Doc)
	if err != nil || err2 != nil {
		c.fail(protocol.CodeMalformed, "storage error", m.Doc, 0)
		return
	}
	if rec.Upto > head { // no honest client has seen past the head
		c.fail(protocol.CodeSeq, "snapshot beyond the log head", m.Doc, 0)
		return
	}
	if hasCur && rec.Upto <= cur.Upto { // a lagging compactor: nothing new to cut, so treat it as a decline
		h.req = nil
		return
	}
	if hash, ok, _ := c.srv.store.HashAt(m.Doc, rec.Upto); !ok || !bytes.Equal(hash, rec.Hash) {
		c.fail(protocol.CodeMalformed, "snapshot hash does not match the log", m.Doc, 0)
		return
	}
	if err := c.srv.store.PutSnapshot(m.Doc, store.Snapshot{Upto: rec.Upto, Hash: rec.Hash, Root: rec.Root, Rec: m.Snap}); err != nil {
		c.srv.cfg.Log.Error("put snapshot", "err", err)
		c.fail(protocol.CodeMalformed, "storage error", m.Doc, 0)
		return
	}
	h.req = nil
	c.srv.cfg.Log.Info("compacted", "doc", m.Doc, "upto", rec.Upto, "bytes", len(m.Snap))
}
