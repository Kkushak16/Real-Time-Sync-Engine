// Package server is the relay: WebSocket connections, auth, per-document fan-out and limits.
// It routes opaque envelopes and never decodes their content (ADR-0002, ADR-0003).
package server

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"errors"
	"log/slog"
	"net/http"
	"sync"
	"time"

	"github.com/Kkushak16/Real-Time-Sync-Engine/relay/internal/protocol"
	"github.com/Kkushak16/Real-Time-Sync-Engine/relay/internal/store"
	"github.com/coder/websocket"
)

// AuthDomain separates challenge signatures from any other use of the device key.
const AuthDomain = "rtse/auth/v1"

type Config struct {
	RootKey          ed25519.PublicKey
	MaxFrame         int     // spec §8: 1 MiB
	UpdateRate       float64 // updates/s per connection
	UpdateBurst      float64 // lets a reconnecting client flush its offline queue
	PresenceRate     float64 // presence messages/s per connection
	MaxPresence      int     // bytes per presence payload
	MaxSubs          int     // subscribed docs per connection
	SendQueue        int     // frames buffered per connection before it is dropped as too slow
	HandshakeTimeout time.Duration
	SyncBatchBytes   int // split catch-up into SYNC frames of about this size
	// Compaction (spec §11). CompactEvery: ask for a snapshot once this many entries follow the last
	// one (default 1000; negative disables). CompactAge: also when the oldest such entry is this old
	// (retention; 0 = off). MaxOffline: reports older than this are left out (those replicas get evicted).
	CompactEvery   int
	CompactAge     time.Duration
	MaxOffline     time.Duration
	CompactTimeout time.Duration // a request without a COMPACT_PUT by then is reissued
	MaxSnapshot    int           // bytes; COMPACT_PUT frames may exceed MaxFrame up to this
	Now            func() time.Time
	Log            *slog.Logger
}

func (c *Config) defaults() {
	set := func(p *int, v int) {
		if *p == 0 {
			*p = v
		}
	}
	set(&c.MaxFrame, 1<<20)
	set(&c.MaxPresence, 4<<10)
	set(&c.MaxSubs, 500)
	set(&c.SendQueue, 1024)
	set(&c.SyncBatchBytes, 512<<10)
	if c.UpdateRate == 0 {
		c.UpdateRate = 50
	}
	if c.UpdateBurst == 0 {
		c.UpdateBurst = 1000
	}
	if c.PresenceRate == 0 {
		c.PresenceRate = 20
	}
	if c.HandshakeTimeout == 0 {
		c.HandshakeTimeout = 10 * time.Second
	}
	set(&c.CompactEvery, 1000)
	set(&c.MaxSnapshot, 16<<20)
	if c.MaxOffline == 0 {
		c.MaxOffline = 30 * 24 * time.Hour
	}
	if c.CompactTimeout == 0 {
		c.CompactTimeout = time.Minute
	}
	if c.Now == nil {
		c.Now = time.Now
	}
	if c.Log == nil {
		c.Log = slog.Default()
	}
}

type Server struct {
	cfg   Config
	store *store.Store
	mu    sync.Mutex
	docs  map[string]*docHub
}

// docHub serializes appends and fan-out for one document, so every subscriber
// receives SYNC, BROADCAST and ACK frames in log order.
type docHub struct {
	mu   sync.Mutex
	subs map[*conn]struct{}
	req  *compactReq // outstanding compaction request, if any
}

func New(st *store.Store, cfg Config) *Server {
	cfg.defaults()
	return &Server{cfg: cfg, store: st, docs: map[string]*docHub{}}
}

func (s *Server) hub(doc string) *docHub {
	s.mu.Lock()
	defer s.mu.Unlock()
	h := s.docs[doc]
	if h == nil {
		h = &docHub{subs: map[*conn]struct{}{}}
		s.docs[doc] = h
	}
	return h
}

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path == "/healthz" {
		w.Write([]byte("ok"))
		return
	}
	ws, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true}) // any Origin is fine: auth is a signed challenge, not a cookie, so another site's page gains nothing
	if err != nil {
		return
	}
	ws.SetReadLimit(int64(max(2*s.cfg.MaxFrame, s.cfg.MaxSnapshot+64<<10)) + 5) // oversized frames get a clean 4413 below
	c := &conn{
		srv: s, ws: ws,
		send:     make(chan []byte, s.cfg.SendQueue),
		subs:     map[string]bool{},
		updates:  newBucket(s.cfg.UpdateRate, s.cfg.UpdateBurst, s.cfg.Now),
		presence: newBucket(s.cfg.PresenceRate, 2*s.cfg.PresenceRate, s.cfg.Now),
	}
	c.run(r.Context())
}

type conn struct {
	srv      *Server
	ws       *websocket.Conn
	send     chan []byte
	claims   *protocol.Claims
	subs     map[string]bool // read and written only by the reader goroutine
	updates  *bucket
	presence *bucket
	closing  sync.Once
}

func (c *conn) run(ctx context.Context) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	go c.writer(ctx)
	defer c.leaveAll()

	if err := c.handshake(ctx); err != nil {
		c.srv.cfg.Log.Debug("handshake failed", "err", err)
		return
	}
	for {
		_, frame, err := c.ws.Read(ctx)
		if err != nil {
			return
		}
		if len(frame) > c.srv.cfg.MaxFrame+5 && (frame[0] != protocol.TypeCompactPut || len(frame) > c.srv.cfg.MaxSnapshot+64<<10) {
			c.close(protocol.CodeTooLarge, "frame too large")
			return
		}
		typ, body, err := protocol.DecodeFrame(frame)
		if err != nil {
			c.close(protocol.CodeMalformed, err.Error())
			return
		}
		c.handle(typ, body)
	}
}

func (c *conn) writer(ctx context.Context) {
	for {
		select {
		case <-ctx.Done():
			return
		case f := <-c.send:
			if err := c.ws.Write(ctx, websocket.MessageBinary, f); err != nil {
				return
			}
		}
	}
}

// enqueue never blocks: a client too slow to drain its queue is disconnected and resyncs later.
func (c *conn) enqueue(typ byte, body any) {
	f, err := protocol.EncodeFrame(typ, body)
	if err != nil {
		c.srv.cfg.Log.Error("encode frame", "err", err)
		return
	}
	select {
	case c.send <- f:
	default:
		go c.close(websocket.StatusPolicyViolation, "send queue full")
	}
}

func (c *conn) fail(code int, msg, doc string, seq uint64) {
	c.enqueue(protocol.TypeError, protocol.ErrorMsg{Code: code, Msg: msg, Doc: doc, Seq: seq})
}

func (c *conn) close(code websocket.StatusCode, reason string) {
	c.closing.Do(func() { c.ws.Close(code, reason) })
}

// readFrame reads one frame of the expected type during the handshake.
func (c *conn) readFrame(ctx context.Context, want byte, v any) error {
	_, frame, err := c.ws.Read(ctx)
	if err != nil {
		return err
	}
	typ, body, err := protocol.DecodeFrame(frame)
	if err != nil || typ != want {
		return errors.New("unexpected frame during handshake")
	}
	return protocol.Unmarshal(body, v)
}

func (c *conn) handshake(ctx context.Context) error {
	ctx, cancel := context.WithTimeout(ctx, c.srv.cfg.HandshakeTimeout)
	defer cancel()

	// The challenge goes out before HELLO arrives (spec §3), so the client can answer it at once:
	// one round trip less. The nonce is only random bytes; the token is still checked before the signature.
	nonce := make([]byte, 32)
	rand.Read(nonce)
	c.enqueue(protocol.TypeChallenge, protocol.Challenge{Nonce: nonce})

	var hello protocol.Hello
	if err := c.readFrame(ctx, protocol.TypeHello, &hello); err != nil {
		c.close(protocol.CodeMalformed, "expected HELLO")
		return err
	}
	claims, err := protocol.VerifyToken(hello.Token, c.srv.cfg.RootKey, c.srv.cfg.Now())
	if err != nil {
		c.close(protocol.CodeBadToken, err.Error())
		return err
	}

	var ack protocol.HelloAck
	if err := c.readFrame(ctx, protocol.TypeHelloAck, &ack); err != nil {
		c.close(protocol.CodeMalformed, "expected HELLO_ACK")
		return err
	}
	if !ed25519.Verify(claims.Sub, append([]byte(AuthDomain), nonce...), ack.Sig) {
		c.close(protocol.CodeBadToken, "challenge signature invalid")
		return errors.New("bad challenge signature")
	}
	c.claims = claims
	c.enqueue(protocol.TypeWelcome, protocol.Welcome{Device: claims.Sub})
	return nil
}

func (c *conn) handle(typ byte, body []byte) {
	var err error
	switch typ {
	case protocol.TypeSubscribe:
		var m protocol.Subscribe
		if err = protocol.Unmarshal(body, &m); err == nil {
			c.subscribe(m)
		}
	case protocol.TypeUpdate:
		var m protocol.Update
		if err = protocol.Unmarshal(body, &m); err == nil {
			c.update(m)
		}
	case protocol.TypeUnsubscribe:
		var m protocol.Unsubscribe
		if err = protocol.Unmarshal(body, &m); err == nil && c.subs[m.Doc] {
			c.leave(m.Doc)
		}
	case protocol.TypePresence:
		var m protocol.Presence
		if err = protocol.Unmarshal(body, &m); err == nil {
			c.presenceMsg(m)
		}
	case protocol.TypeReport:
		var m protocol.Report
		if err = protocol.Unmarshal(body, &m); err == nil {
			c.report(m)
		}
	case protocol.TypeCompactPut:
		var m protocol.CompactPut
		if err = protocol.Unmarshal(body, &m); err == nil {
			c.compactPut(m)
		}
	case protocol.TypePropose:
		var m protocol.Propose
		if err = protocol.Unmarshal(body, &m); err == nil {
			c.propose(m)
		}
	case protocol.TypeResolve:
		var m protocol.Resolve
		if err = protocol.Unmarshal(body, &m); err == nil {
			c.resolve(m)
		}
	default:
		c.fail(protocol.CodeMalformed, "unknown message type", "", 0)
	}
	if err != nil {
		c.fail(protocol.CodeMalformed, err.Error(), "", 0)
	}
}

func (c *conn) subscribe(m protocol.Subscribe) {
	if err := protocol.ValidDocID(m.Doc); err != nil {
		c.fail(protocol.CodeMalformed, err.Error(), m.Doc, 0)
		return
	}
	if !c.claims.Allows("read", m.Doc) {
		c.fail(protocol.CodeForbidden, "token lacks read", m.Doc, 0)
		return
	}
	if !c.subs[m.Doc] && len(c.subs) >= c.srv.cfg.MaxSubs {
		c.fail(protocol.CodeRateLimited, "too many subscriptions", m.Doc, 0)
		return
	}
	h := c.srv.hub(m.Doc)
	h.mu.Lock()
	defer h.mu.Unlock()
	head, _, err := c.srv.store.Head(m.Doc)
	if err == nil {
		err = c.srv.store.AddReplica(m.Doc, c.claims.Sub, c.srv.cfg.Now()) // before it can send edits (spec §11)
	}
	if err != nil {
		c.fail(protocol.CodeMalformed, "storage error", m.Doc, 0)
		return
	}
	// An outstanding request did not account for this replica, whose queued edits may need any history.
	if h.req != nil && !h.req.devices[string(c.claims.Sub)] {
		h.req.stale = true
	}
	// Resume after the client's cursor only if the relay's log agrees with it; otherwise
	// send everything, and the client decides (it detects rollback from head_pos, spec §6.1).
	after := uint64(0)
	if m.Pos > 0 && m.Pos <= head {
		if h, ok, _ := c.srv.store.HashAt(m.Doc, m.Pos); ok && bytes.Equal(h, m.Hash) {
			after = m.Pos
		}
	}
	// Entries up to a snapshot's upto are pruned: a client behind it gets the snapshot instead.
	snap, hasSnap, err := c.srv.store.Snapshot(m.Doc)
	if err != nil {
		c.fail(protocol.CodeMalformed, "storage error", m.Doc, 0)
		return
	}
	var firstSnap, firstRoot []byte
	if hasSnap {
		firstRoot = snap.Root
		if after < snap.Upto {
			after, firstSnap = snap.Upto, snap.Rec
		}
	}
	for {
		entries, err := c.srv.store.Since(m.Doc, after, 10_000, c.srv.cfg.SyncBatchBytes)
		if err != nil {
			c.fail(protocol.CodeMalformed, "storage error", m.Doc, 0)
			return
		}
		if len(entries) > 0 {
			after = entries[len(entries)-1].Pos
		}
		done := after >= head
		c.enqueue(protocol.TypeSync, protocol.Sync{Doc: m.Doc, HeadPos: head, Entries: entries, Done: done, Snap: firstSnap, Root: firstRoot})
		firstSnap, firstRoot = nil, nil
		if done {
			break
		}
	}
	if protocol.MainDoc(m.Doc) == m.Doc { // open proposals follow the catch-up (spec §12)
		open, err := c.srv.store.OpenProposals(m.Doc)
		if err != nil {
			c.fail(protocol.CodeMalformed, "storage error", m.Doc, 0)
			return
		}
		for _, p := range open {
			c.enqueue(protocol.TypeProposal, proposalMsg(m.Doc, p))
		}
	}
	h.subs[c] = struct{}{}
	c.subs[m.Doc] = true
}

func (c *conn) update(m protocol.Update) {
	var env protocol.Envelope
	if err := protocol.Unmarshal(m.Env, &env); err != nil {
		c.fail(protocol.CodeMalformed, "envelope malformed", m.Doc, 0)
		return
	}
	switch {
	case !c.subs[m.Doc]:
		c.fail(protocol.CodeForbidden, "subscribe before sending updates", m.Doc, env.Seq)
	case !c.claims.CanWrite(m.Doc):
		c.fail(protocol.CodeForbidden, "token cannot write this document (agents write only to forks)", m.Doc, env.Seq)
	case env.Doc != m.Doc || !bytes.Equal(env.Device, c.claims.Sub) || env.Seq == 0:
		c.fail(protocol.CodeMalformed, "envelope doc, device or seq invalid", m.Doc, env.Seq)
	case protocol.VerifyEnvelope(&env) != nil:
		c.fail(protocol.CodeMalformed, "envelope signature invalid", m.Doc, env.Seq) // log holds only signed entries
	case !c.prevInLog(m.Doc, &env):
		c.fail(protocol.CodeMalformed, "prev_pos/prev_hash is not an entry of this log", m.Doc, env.Seq)
	case !c.updates.take():
		c.fail(protocol.CodeRateLimited, "update rate exceeded", m.Doc, env.Seq)
	default:
		c.append(m.Doc, env.Seq, env.Ct, m.Env)
	}
}

func (c *conn) append(doc string, seq uint64, ct, env []byte) {
	h := c.srv.hub(doc)
	h.mu.Lock()
	defer h.mu.Unlock()
	e, dup, err := c.srv.store.Append(doc, c.claims.Sub, seq, ct, env)
	switch {
	case errors.Is(err, store.ErrSeq):
		c.fail(protocol.CodeSeq, "seq already used for different content", doc, seq)
		return
	case err != nil:
		c.srv.cfg.Log.Error("append", "err", err)
		c.fail(protocol.CodeMalformed, "storage error", doc, seq)
		return
	}
	c.enqueue(protocol.TypeAck, protocol.Ack{Doc: doc, Seq: seq, Pos: e.Pos, Hash: e.Hash})
	if dup {
		return // others already received it
	}
	b := protocol.Broadcast{Doc: doc, Pos: e.Pos, Hash: e.Hash, Env: env}
	for other := range h.subs {
		if other != c {
			other.enqueue(protocol.TypeBroadcast, b)
		}
	}
	c.maybeCompact(doc, h, e.Pos)
}

// prevInLog: the author's view (prev_pos, prev_hash) must be the genesis or an entry of this log.
func (c *conn) prevInLog(doc string, env *protocol.Envelope) bool {
	if env.PrevPos == 0 {
		return bytes.Equal(env.PrevHash, protocol.GenesisHash)
	}
	h, ok, err := c.srv.store.HashAt(doc, env.PrevPos)
	return err == nil && ok && bytes.Equal(h, env.PrevHash)
}

func (c *conn) presenceMsg(m protocol.Presence) {
	if !c.subs[m.Doc] {
		c.fail(protocol.CodeForbidden, "subscribe before sending presence", m.Doc, 0)
		return
	}
	if len(m.Data) > c.srv.cfg.MaxPresence {
		c.fail(protocol.CodeTooLarge, "presence too large", m.Doc, 0)
		return
	}
	if !c.presence.take() {
		return // presence is best-effort: drop silently
	}
	m.From, m.Kind = c.claims.Sub, c.claims.Kind
	h := c.srv.hub(m.Doc)
	h.mu.Lock()
	defer h.mu.Unlock()
	for other := range h.subs {
		if other != c {
			other.enqueue(protocol.TypePresence, m)
		}
	}
}

func (c *conn) leave(doc string) {
	h := c.srv.hub(doc)
	h.mu.Lock()
	delete(h.subs, c)
	h.mu.Unlock()
	delete(c.subs, doc)
}

func (c *conn) leaveAll() {
	for doc := range c.subs {
		c.leave(doc)
	}
}

// bucket is a token-bucket rate limiter, used only by its connection's reader goroutine.
type bucket struct {
	rate, burst, tokens float64
	last                time.Time
	now                 func() time.Time
}

func newBucket(rate, burst float64, now func() time.Time) *bucket {
	return &bucket{rate: rate, burst: burst, tokens: burst, last: now(), now: now}
}

func (b *bucket) take() bool {
	t := b.now()
	b.tokens = min(b.burst, b.tokens+t.Sub(b.last).Seconds()*b.rate)
	b.last = t
	if b.tokens < 1 {
		return false
	}
	b.tokens--
	return true
}
