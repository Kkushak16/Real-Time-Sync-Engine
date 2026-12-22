package server

import (
	"bytes"

	"github.com/Kkushak16/Real-Time-Sync-Engine/relay/internal/protocol"
	"github.com/Kkushak16/Real-Time-Sync-Engine/relay/internal/store"
)

// maxProposal bounds a proposal's encrypted title and summary.
const maxProposal = 64 << 10

// propose opens or updates a proposal to merge a fork into its document (spec §12).
func (c *conn) propose(m protocol.Propose) {
	if protocol.ValidDocID(m.Doc) != nil || protocol.MainDoc(m.Doc) != m.Doc ||
		protocol.ValidDocID(m.Fork) != nil || m.Fork == m.Doc || protocol.MainDoc(m.Fork) != m.Doc {
		c.fail(protocol.CodeMalformed, "propose needs a document and one of its forks", m.Doc, 0)
		return
	}
	if !c.subs[m.Doc] || !c.claims.CanWrite(m.Fork) {
		c.fail(protocol.CodeForbidden, "propose needs a subscription and write access to the fork", m.Doc, 0)
		return
	}
	if len(m.Data) > maxProposal {
		c.fail(protocol.CodeTooLarge, "proposal too large", m.Doc, 0)
		return
	}
	if !c.updates.take() {
		c.fail(protocol.CodeRateLimited, "update rate exceeded", m.Doc, 0)
		return
	}
	h := c.srv.hub(m.Doc)
	h.mu.Lock()
	defer h.mu.Unlock()
	old, exists, err := c.srv.store.GetProposal(m.Doc, m.Fork)
	switch {
	case err != nil:
		c.fail(protocol.CodeMalformed, "storage error", m.Doc, 0)
		return
	case exists && !bytes.Equal(old.Device, c.claims.Sub):
		c.fail(protocol.CodeForbidden, "another device proposed this fork", m.Doc, 0)
		return
	case exists && old.State != "open":
		c.fail(protocol.CodeSeq, "proposal already resolved; propose from a new fork", m.Doc, 0)
		return
	}
	p := store.Proposal{Fork: m.Fork, Device: c.claims.Sub, Kind: c.claims.Kind, Data: m.Data, State: "open"}
	if err := c.srv.store.PutProposal(m.Doc, p, c.srv.cfg.Now()); err != nil {
		c.fail(protocol.CodeMalformed, "storage error", m.Doc, 0)
		return
	}
	c.fanProposal(h, m.Doc, p)
}

// resolve records a reviewer's decision. The merge itself is the reviewer's own signed updates.
func (c *conn) resolve(m protocol.Resolve) {
	if !c.subs[m.Doc] || !c.claims.Allows("write:main", m.Doc) {
		c.fail(protocol.CodeForbidden, "resolving a proposal needs write:main and a subscription", m.Doc, 0)
		return
	}
	if m.State != "accepted" && m.State != "rejected" {
		c.fail(protocol.CodeMalformed, "state must be accepted or rejected", m.Doc, 0)
		return
	}
	h := c.srv.hub(m.Doc)
	h.mu.Lock()
	defer h.mu.Unlock()
	p, ok, err := c.srv.store.GetProposal(m.Doc, m.Fork)
	if err != nil || !ok {
		c.fail(protocol.CodeMalformed, "no such proposal", m.Doc, 0)
		return
	}
	if p.State != "open" { // another reviewer was first: tell this one the outcome, without an error
		c.enqueue(protocol.TypeProposal, proposalMsg(m.Doc, p))
		return
	}
	if err := c.srv.store.ResolveProposal(m.Doc, m.Fork, m.State, c.claims.Sub); err != nil {
		c.fail(protocol.CodeMalformed, "storage error", m.Doc, 0)
		return
	}
	p.State, p.By = m.State, c.claims.Sub
	c.fanProposal(h, m.Doc, p)
}

// fanProposal sends p to every subscriber of doc, the sender included. Caller holds h.mu.
func (c *conn) fanProposal(h *docHub, doc string, p store.Proposal) {
	msg := proposalMsg(doc, p)
	for s := range h.subs {
		s.enqueue(protocol.TypeProposal, msg)
	}
}

func proposalMsg(doc string, p store.Proposal) protocol.Proposal {
	return protocol.Proposal{Doc: doc, Fork: p.Fork, From: p.Device, Kind: p.Kind, Data: p.Data, State: p.State, By: p.By}
}
