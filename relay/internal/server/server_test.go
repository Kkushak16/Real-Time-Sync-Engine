package server

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"errors"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/Kkushak16/Real-Time-Sync-Engine/relay/internal/protocol"
	"github.com/Kkushak16/Real-Time-Sync-Engine/relay/internal/store"
	"github.com/coder/websocket"
)

type env struct {
	t    *testing.T
	url  string
	root ed25519.PrivateKey
	st   *store.Store
}

func newEnv(t *testing.T, cfg Config) *env {
	t.Helper()
	st, err := store.Open(filepath.Join(t.TempDir(), "r.db"))
	if err != nil {
		t.Fatal(err)
	}
	_, root, _ := ed25519.GenerateKey(nil)
	cfg.RootKey = root.Public().(ed25519.PublicKey)
	ts := httptest.NewServer(New(st, cfg))
	t.Cleanup(func() { ts.Close(); st.Close() })
	return &env{t: t, url: "ws" + strings.TrimPrefix(ts.URL, "http"), root: root, st: st}
}

type client struct {
	t   *testing.T
	ws  *websocket.Conn
	dev ed25519.PrivateKey
	seq uint64
}

func (e *env) token(dev ed25519.PrivateKey, can ...string) []byte {
	return e.tokenKind(dev, "human", can...)
}

func (e *env) tokenKind(dev ed25519.PrivateKey, kind string, can ...string) []byte {
	tok, err := protocol.MintToken(e.root, protocol.Claims{
		Sub: dev.Public().(ed25519.PublicKey), Kind: kind, Docs: []string{"*"}, Can: can, Exp: time.Now().Add(time.Hour).Unix(),
	})
	if err != nil {
		e.t.Fatal(err)
	}
	return tok
}

func (e *env) dial() *client {
	ws, _, err := websocket.Dial(context.Background(), e.url, nil)
	if err != nil {
		e.t.Fatal(err)
	}
	ws.SetReadLimit(8 << 20)
	_, dev, _ := ed25519.GenerateKey(nil)
	c := &client{t: e.t, ws: ws, dev: dev}
	e.t.Cleanup(func() { ws.CloseNow() })
	return c
}

// connect dials and completes the handshake with the given capabilities.
func (e *env) connect(can ...string) *client {
	return e.connectAs("human", can...)
}

func (e *env) connectAs(kind string, can ...string) *client {
	c := e.dial()
	c.send(protocol.TypeHello, protocol.Hello{Token: e.tokenKind(c.dev, kind, can...)})
	var ch protocol.Challenge
	c.expect(protocol.TypeChallenge, &ch)
	c.send(protocol.TypeHelloAck, protocol.HelloAck{Sig: ed25519.Sign(c.dev, append([]byte(AuthDomain), ch.Nonce...))})
	c.expect(protocol.TypeWelcome, &protocol.Welcome{})
	return c
}

func (c *client) send(typ byte, body any) {
	f, err := protocol.EncodeFrame(typ, body)
	if err != nil {
		c.t.Fatal(err)
	}
	c.sendRaw(f)
}

func (c *client) sendRaw(f []byte) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := c.ws.Write(ctx, websocket.MessageBinary, f); err != nil {
		c.t.Fatal(err)
	}
}

func (c *client) read() (byte, []byte, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	_, f, err := c.ws.Read(ctx)
	if err != nil {
		return 0, nil, err
	}
	return protocol.DecodeFrame(f)
}

func (c *client) expect(typ byte, v any) {
	c.t.Helper()
	got, body, err := c.read()
	if err != nil {
		c.t.Fatalf("waiting for %#x: %v", typ, err)
	}
	if got != typ {
		var e protocol.ErrorMsg
		protocol.Unmarshal(body, &e)
		c.t.Fatalf("want %#x, got %#x %+v", typ, got, e)
	}
	if err := protocol.Unmarshal(body, v); err != nil {
		c.t.Fatal(err)
	}
}

func (c *client) expectClose(code websocket.StatusCode) {
	c.t.Helper()
	for {
		_, _, err := c.read()
		if err == nil {
			continue
		}
		if got := websocket.CloseStatus(err); got != code {
			c.t.Fatalf("want close %d, got %d (%v)", code, got, err)
		}
		return
	}
}

func (c *client) expectError(code int) protocol.ErrorMsg {
	c.t.Helper()
	var e protocol.ErrorMsg
	c.expect(protocol.TypeError, &e)
	if e.Code != code {
		c.t.Fatalf("want error %d, got %+v", code, e)
	}
	return e
}

func (c *client) subscribe(doc string, pos uint64, hash []byte) []protocol.Entry {
	c.send(protocol.TypeSubscribe, protocol.Subscribe{Doc: doc, Pos: pos, Hash: hash})
	var all []protocol.Entry
	for {
		var s protocol.Sync
		c.expect(protocol.TypeSync, &s)
		all = append(all, s.Entries...)
		if s.Done {
			return all
		}
	}
}

func (c *client) envelope(doc string, seq uint64, payload string) []byte {
	e := protocol.Envelope{Doc: doc, Device: c.dev.Public().(ed25519.PublicKey), Seq: seq,
		PrevHash: protocol.GenesisHash, Nonce: make([]byte, protocol.NonceSize), Ct: []byte(payload)}
	if err := protocol.SignEnvelope(&e, c.dev); err != nil {
		c.t.Fatal(err)
	}
	b, _ := protocol.Marshal(e)
	return b
}

func (c *client) update(doc, payload string) []byte {
	c.seq++
	env := c.envelope(doc, c.seq, payload)
	c.send(protocol.TypeUpdate, protocol.Update{Doc: doc, Env: env})
	return env
}

func TestHandshakeRejectsBadToken(t *testing.T) {
	e := newEnv(t, Config{})
	c := e.dial()
	other := newEnv(t, Config{}) // token from a different root
	c.send(protocol.TypeHello, protocol.Hello{Token: other.token(c.dev, "read")})
	c.expectClose(protocol.CodeBadToken)
}

func TestHandshakeRejectsWrongChallengeSignature(t *testing.T) {
	e := newEnv(t, Config{})
	c := e.dial()
	c.send(protocol.TypeHello, protocol.Hello{Token: e.token(c.dev, "read")})
	var ch protocol.Challenge
	c.expect(protocol.TypeChallenge, &ch)
	_, thief, _ := ed25519.GenerateKey(nil) // holds the token but not the device key
	c.send(protocol.TypeHelloAck, protocol.HelloAck{Sig: ed25519.Sign(thief, append([]byte(AuthDomain), ch.Nonce...))})
	c.expectClose(protocol.CodeBadToken)
}

// Spec §3 (v0.8): CHALLENGE comes before HELLO, and SUBSCRIBE may follow HELLO_ACK without waiting.
func TestPipelinedHandshake(t *testing.T) {
	e := newEnv(t, Config{})
	c := e.dial()
	var ch protocol.Challenge
	c.expect(protocol.TypeChallenge, &ch) // before the client has sent anything
	c.send(protocol.TypeHello, protocol.Hello{Token: e.token(c.dev, "read")})
	c.send(protocol.TypeHelloAck, protocol.HelloAck{Sig: ed25519.Sign(c.dev, append([]byte(AuthDomain), ch.Nonce...))})
	c.send(protocol.TypeSubscribe, protocol.Subscribe{Doc: "d"})
	c.expect(protocol.TypeWelcome, &protocol.Welcome{})
	var s protocol.Sync
	c.expect(protocol.TypeSync, &s)
	if s.Doc != "d" || !s.Done {
		t.Fatalf("sync = %+v", s)
	}
}

func TestPipelinedSubscribeIgnoredOnBadSignature(t *testing.T) {
	e := newEnv(t, Config{})
	c := e.dial()
	var ch protocol.Challenge
	c.expect(protocol.TypeChallenge, &ch)
	_, thief, _ := ed25519.GenerateKey(nil)
	c.send(protocol.TypeHello, protocol.Hello{Token: e.token(c.dev, "read")})
	c.send(protocol.TypeHelloAck, protocol.HelloAck{Sig: ed25519.Sign(thief, append([]byte(AuthDomain), ch.Nonce...))})
	c.send(protocol.TypeSubscribe, protocol.Subscribe{Doc: "d"})
	for {
		typ, _, err := c.read()
		if err != nil {
			if got := websocket.CloseStatus(err); got != protocol.CodeBadToken {
				t.Fatalf("want close %d, got %d (%v)", protocol.CodeBadToken, got, err)
			}
			return
		}
		if typ == protocol.TypeWelcome || typ == protocol.TypeSync {
			t.Fatalf("got frame %#x after a bad signature", typ)
		}
	}
}

func TestSubscribeNeedsRead(t *testing.T) {
	c := newEnv(t, Config{}).connect("write:main")
	c.send(protocol.TypeSubscribe, protocol.Subscribe{Doc: "d"})
	c.expectError(protocol.CodeForbidden)
}

func TestUpdateAckBroadcastAndChain(t *testing.T) {
	e := newEnv(t, Config{})
	a, b := e.connect("read", "write:main"), e.connect("read", "write:main")
	a.subscribe("d", 0, nil)
	b.subscribe("d", 0, nil)

	env1 := a.update("d", "hello")
	var ack protocol.Ack
	a.expect(protocol.TypeAck, &ack)
	if ack.Pos != 1 || ack.Seq != 1 || !bytes.Equal(ack.Hash, protocol.ChainHash(protocol.GenesisHash, env1)) {
		t.Fatalf("ack %+v", ack)
	}
	var br protocol.Broadcast
	b.expect(protocol.TypeBroadcast, &br)
	if br.Pos != 1 || !bytes.Equal(br.Env, env1) || !bytes.Equal(br.Hash, ack.Hash) {
		t.Fatalf("broadcast %+v", br)
	}

	env2 := b.update("d", "world")
	var ack2 protocol.Ack
	b.expect(protocol.TypeAck, &ack2)
	if ack2.Pos != 2 || !bytes.Equal(ack2.Hash, protocol.ChainHash(ack.Hash, env2)) {
		t.Fatal("second entry does not chain onto the first")
	}
}

func TestResubscribeSendsOnlyMissing(t *testing.T) {
	e := newEnv(t, Config{})
	a := e.connect("read", "write:main")
	a.subscribe("d", 0, nil)
	for _, p := range []string{"1", "2", "3"} {
		a.update("d", p)
		a.expect(protocol.TypeAck, &protocol.Ack{})
	}
	c := e.connect("read")
	all := c.subscribe("d", 0, nil)
	if len(all) != 3 {
		t.Fatalf("fresh subscribe: %d entries", len(all))
	}
	d := e.connect("read")
	if got := d.subscribe("d", 2, all[1].Hash); len(got) != 1 || got[0].Pos != 3 {
		t.Fatalf("cursor resume: %+v", got)
	}
	f := e.connect("read")
	if got := f.subscribe("d", 2, []byte("wrong")); len(got) != 3 {
		t.Fatalf("mismatched cursor should resend all, got %d", len(got))
	}
}

func TestRetransmitReAcksWithoutBroadcast(t *testing.T) {
	e := newEnv(t, Config{})
	a, b := e.connect("read", "write:main"), e.connect("read")
	a.subscribe("d", 0, nil)
	b.subscribe("d", 0, nil)
	env := a.update("d", "x")
	var first protocol.Ack
	a.expect(protocol.TypeAck, &first)
	b.expect(protocol.TypeBroadcast, &protocol.Broadcast{})

	a.send(protocol.TypeUpdate, protocol.Update{Doc: "d", Env: env}) // ACK was "lost"
	var again protocol.Ack
	a.expect(protocol.TypeAck, &again)
	if again.Pos != first.Pos {
		t.Fatal("retransmit got a new position")
	}
	if _, _, err := b.read(); err == nil {
		t.Fatal("retransmit was broadcast again")
	}
}

func TestUpdateRules(t *testing.T) {
	e := newEnv(t, Config{})
	a := e.connect("read", "write:main")
	a.send(protocol.TypeUpdate, protocol.Update{Doc: "d", Env: a.envelope("d", 1, "x")})
	a.expectError(protocol.CodeForbidden) // not subscribed

	a.subscribe("d", 0, nil)
	a.seq = 5
	a.update("d", "five")
	a.expect(protocol.TypeAck, &protocol.Ack{})
	a.send(protocol.TypeUpdate, protocol.Update{Doc: "d", Env: a.envelope("d", 6, "different content")}) // seq 6 holds "five"
	if e := a.expectError(protocol.CodeSeq); e.Seq != 6 {
		t.Fatalf("error should name seq 6: %+v", e)
	}

	impostor, _ := protocol.Marshal(protocol.Envelope{Doc: "d", Device: []byte("someone else"), Seq: 9})
	a.send(protocol.TypeUpdate, protocol.Update{Doc: "d", Env: impostor})
	a.expectError(protocol.CodeMalformed)

	var forged protocol.Envelope
	_ = protocol.Unmarshal(a.envelope("d", 10, "x"), &forged)
	forged.Ct = []byte("changed after signing")
	fb, _ := protocol.Marshal(forged)
	a.send(protocol.TypeUpdate, protocol.Update{Doc: "d", Env: fb})
	if e := a.expectError(protocol.CodeMalformed); e.Seq != 10 {
		t.Fatalf("bad signature should be rejected: %+v", e)
	}

	r := e.connect("read")
	r.subscribe("d", 0, nil)
	r.update("d", "nope")
	r.expectError(protocol.CodeForbidden) // read-only token
}

func TestRateLimit(t *testing.T) {
	e := newEnv(t, Config{UpdateRate: 1, UpdateBurst: 3})
	a := e.connect("read", "write:main")
	a.subscribe("d", 0, nil)
	for range 3 {
		a.update("d", "x")
		a.expect(protocol.TypeAck, &protocol.Ack{})
	}
	a.update("d", "too fast")
	if e := a.expectError(protocol.CodeRateLimited); e.Seq != 4 {
		t.Fatalf("rate-limit error should name the seq to retry: %+v", e)
	}
}

func TestFrameTooLarge(t *testing.T) {
	e := newEnv(t, Config{MaxFrame: 1024})
	a := e.connect("read", "write:main")
	a.subscribe("d", 0, nil)
	a.update("d", strings.Repeat("x", 1500))
	a.expectClose(protocol.CodeTooLarge)
}

func TestMalformedFrameCloses(t *testing.T) {
	a := newEnv(t, Config{}).connect("read")
	a.sendRaw([]byte{0x10, 0, 0, 0, 99})
	a.expectClose(protocol.CodeMalformed)
}

func TestPresenceFanOut(t *testing.T) {
	e := newEnv(t, Config{})
	a, b := e.connect("read"), e.connect("read")
	a.subscribe("d", 0, nil)
	b.subscribe("d", 0, nil)
	a.send(protocol.TypePresence, protocol.Presence{Doc: "d", Data: []byte("cursor")})
	var p protocol.Presence
	b.expect(protocol.TypePresence, &p)
	if !bytes.Equal(p.From, a.dev.Public().(ed25519.PublicKey)) || string(p.Data) != "cursor" {
		t.Fatalf("presence %+v", p)
	}
	if _, _, err := a.read(); err == nil {
		t.Fatal("sender received its own presence")
	}
}

func TestLargeCatchUpIsSplit(t *testing.T) {
	e := newEnv(t, Config{SyncBatchBytes: 3000})
	a := e.connect("read", "write:main")
	a.subscribe("d", 0, nil)
	for range 10 {
		a.update("d", strings.Repeat("y", 1000))
		a.expect(protocol.TypeAck, &protocol.Ack{})
	}
	c := e.connect("read")
	c.send(protocol.TypeSubscribe, protocol.Subscribe{Doc: "d"})
	frames, total := 0, 0
	for {
		var s protocol.Sync
		c.expect(protocol.TypeSync, &s)
		frames++
		total += len(s.Entries)
		if s.HeadPos != 10 {
			t.Fatalf("head_pos %d", s.HeadPos)
		}
		if s.Done {
			break
		}
	}
	if frames < 3 || total != 10 {
		t.Fatalf("frames=%d entries=%d", frames, total)
	}
}

func TestHandshakeTimeout(t *testing.T) {
	c := newEnv(t, Config{HandshakeTimeout: 100 * time.Millisecond}).dial()
	if typ, _, err := c.read(); err != nil || typ != protocol.TypeChallenge {
		t.Fatalf("first frame: type %#x, err %v; want CHALLENGE", typ, err)
	}
	_, _, err := c.read()
	var ce websocket.CloseError
	if err == nil || (errors.As(err, &ce) && ce.Code == websocket.StatusNormalClosure) {
		t.Fatalf("idle connection not dropped: %v", err)
	}
}
