package server

import (
	"bytes"
	"crypto/ed25519"
	"testing"
	"time"

	"github.com/Kkushak16/Real-Time-Sync-Engine/relay/internal/protocol"
)

// snapRecord is what a member would upload: a signed record for entries 1..upto.
func (c *client) snapRecord(doc string, upto uint64, hash []byte) []byte {
	r := protocol.SnapshotRecord{Doc: doc, Device: c.dev.Public().(ed25519.PublicKey), Upto: upto, Hash: hash,
		Root: []byte("root"), Key: 1, Nonce: make([]byte, protocol.NonceSize), Ct: []byte("encrypted snapshot")}
	if err := protocol.SignSnapshot(&r, c.dev); err != nil {
		c.t.Fatal(err)
	}
	b, _ := protocol.Marshal(r)
	return b
}

func (c *client) syncFrames(doc string, pos uint64, hash []byte) (first protocol.Sync, entries []protocol.Entry) {
	c.send(protocol.TypeSubscribe, protocol.Subscribe{Doc: doc, Pos: pos, Hash: hash})
	for i := 0; ; i++ {
		var s protocol.Sync
		c.expect(protocol.TypeSync, &s)
		if i == 0 {
			first = s
		}
		entries = append(entries, s.Entries...)
		if s.Done {
			return
		}
	}
}

// writeAndReq: a reports, writes n updates and gets the COMPACT_REQ after the threshold.
func writeAndReq(t *testing.T, e *env, n int) (*client, []protocol.Ack, protocol.CompactReq) {
	a := e.connect("read", "write:main")
	a.subscribe("d", 0, nil)
	a.send(protocol.TypeReport, protocol.Report{Doc: "d", VV: []byte("vv-a")})
	var acks []protocol.Ack
	for i := 0; i < n; i++ {
		a.update("d", string(rune('a'+i)))
		var ack protocol.Ack
		a.expect(protocol.TypeAck, &ack)
		acks = append(acks, ack)
	}
	var req protocol.CompactReq
	a.expect(protocol.TypeCompactReq, &req)
	return a, acks, req
}

func TestCompactionFlow(t *testing.T) {
	e := newEnv(t, Config{CompactEvery: 3})
	a, acks, req := writeAndReq(t, e, 3)
	if req.Doc != "d" || len(req.Reports) != 1 || string(req.Reports[0].VV) != "vv-a" || !bytes.Equal(req.Reports[0].Device, a.dev.Public().(ed25519.PublicKey)) {
		t.Fatalf("request should carry the reports: %+v", req)
	}
	rec := a.snapRecord("d", 2, acks[1].Hash)
	a.send(protocol.TypeCompactPut, protocol.CompactPut{Doc: "d", ID: req.ID, Snap: rec})

	// A new device gets the snapshot plus what follows it; the pruned envelopes are gone.
	first, entries := e.connect("read").syncFrames("d", 0, nil)
	if !bytes.Equal(first.Snap, rec) || string(first.Root) != "root" || len(entries) != 1 || entries[0].Pos != 3 {
		t.Fatalf("new device: snap=%v root=%q entries=%+v", first.Snap != nil, first.Root, entries)
	}
	// A device already past the snapshot resumes normally, with only the root as a hint.
	first, entries = e.connect("read").syncFrames("d", 3, acks[2].Hash)
	if first.Snap != nil || string(first.Root) != "root" || len(entries) != 0 {
		t.Fatalf("caught-up device: %+v %+v", first, entries)
	}
	// A device behind the snapshot gets it too, even with a valid cursor.
	if first, _ = e.connect("read").syncFrames("d", 1, acks[0].Hash); !bytes.Equal(first.Snap, rec) {
		t.Fatal("device behind the snapshot should get it")
	}
	// A retransmit of a pruned entry is still recognised (ct hash kept).
	a.send(protocol.TypeUpdate, protocol.Update{Doc: "d", Env: a.envelope("d", 1, "a")})
	var again protocol.Ack
	a.expect(protocol.TypeAck, &again)
	if again.Pos != 1 {
		t.Fatalf("retransmit after pruning: %+v", again)
	}
}

func TestCompactPutRules(t *testing.T) {
	e := newEnv(t, Config{CompactEvery: 3})
	a, acks, req := writeAndReq(t, e, 3)

	a.send(protocol.TypeCompactPut, protocol.CompactPut{Doc: "d", ID: req.ID, Snap: a.snapRecord("d", 2, acks[0].Hash)})
	a.expectError(protocol.CodeMalformed) // hash is not the log's hash at 2
	a.send(protocol.TypeCompactPut, protocol.CompactPut{Doc: "d", ID: req.ID, Snap: a.snapRecord("d", 9, acks[1].Hash)})
	a.expectError(protocol.CodeSeq) // beyond the head
	forged := a.snapRecord("d", 2, acks[1].Hash)
	forged[len(forged)-1] ^= 1
	a.send(protocol.TypeCompactPut, protocol.CompactPut{Doc: "d", ID: req.ID, Snap: forged})
	a.expectError(protocol.CodeMalformed) // bad signature

	// A wrong id, or a replica the request did not account for reporting, voids the PUT.
	// It is dropped without an error, so an honest compactor that lost the race keeps its doc.
	a.send(protocol.TypeCompactPut, protocol.CompactPut{Doc: "d", ID: []byte("wrong"), Snap: a.snapRecord("d", 2, acks[1].Hash)})
	b := e.connect("read", "write:main")
	b.subscribe("d", 0, nil)
	b.send(protocol.TypeReport, protocol.Report{Doc: "d", VV: []byte("vv-b")})
	time.Sleep(100 * time.Millisecond) // b's report lands before a's PUT
	a.send(protocol.TypeCompactPut, protocol.CompactPut{Doc: "d", ID: req.ID, Snap: a.snapRecord("d", 2, acks[1].Hash)})
	a.send(protocol.TypeUpdate, protocol.Update{Doc: "d", Env: a.envelope("d", 10, "after")}) // its ACK proves the PUTs were handled
	for {
		typ, body, err := a.read()
		if err != nil {
			t.Fatal(err)
		}
		if typ == protocol.TypeCompactReq || typ == protocol.TypeBroadcast {
			continue // the reissued request may come to a
		}
		if typ != protocol.TypeAck {
			var m protocol.ErrorMsg
			protocol.Unmarshal(body, &m)
			t.Fatalf("voided PUTs must be dropped silently, got %#x %+v", typ, m)
		}
		break
	}
	if _, ok, _ := e.st.Snapshot("d"); ok {
		t.Fatal("a voided PUT was stored")
	}
}

func TestDeclineLetsTheNextTriggerAskAgain(t *testing.T) {
	e := newEnv(t, Config{CompactEvery: 3})
	a, _, req := writeAndReq(t, e, 3)
	a.send(protocol.TypeCompactPut, protocol.CompactPut{Doc: "d", ID: req.ID}) // nothing to cut
	a.update("d", "more")
	a.expect(protocol.TypeAck, &protocol.Ack{})
	var again protocol.CompactReq
	a.expect(protocol.TypeCompactReq, &again)
	if bytes.Equal(again.ID, req.ID) {
		t.Fatal("expected a fresh request")
	}
}

func TestPrevPosMustBeInLog(t *testing.T) {
	e := newEnv(t, Config{})
	a := e.connect("read", "write:main")
	a.subscribe("d", 0, nil)
	a.update("d", "x")
	a.expect(protocol.TypeAck, &protocol.Ack{})
	env := protocol.Envelope{Doc: "d", Device: a.dev.Public().(ed25519.PublicKey), Seq: 2, PrevPos: 1,
		PrevHash: make([]byte, 32), Nonce: make([]byte, protocol.NonceSize), Ct: []byte("y")}
	_ = protocol.SignEnvelope(&env, a.dev)
	b, _ := protocol.Marshal(env)
	a.send(protocol.TypeUpdate, protocol.Update{Doc: "d", Env: b})
	a.expectError(protocol.CodeMalformed)
}

func TestReportsNeedSubscription(t *testing.T) {
	a := newEnv(t, Config{}).connect("read", "write:main")
	a.send(protocol.TypeReport, protocol.Report{Doc: "d", VV: []byte{1}})
	a.expectError(protocol.CodeForbidden)
}

// A replica that subscribed but hasn't reported (its REPORT may have died with a relay crash)
// may hold edits on any history: no compaction until it reports (found by the chaos test).
func TestSilentReplicaBlocksCompaction(t *testing.T) {
	e := newEnv(t, Config{CompactEvery: 3})
	b := e.connect("read") // read-only, so the request goes to a
	b.subscribe("d", 0, nil)
	a := e.connect("read", "write:main")
	a.subscribe("d", 0, nil)
	a.send(protocol.TypeReport, protocol.Report{Doc: "d", VV: []byte("vv-a")})
	for i := 0; i < 3; i++ {
		a.update("d", string(rune('a'+i)))
		var ack protocol.Ack
		a.expect(protocol.TypeAck, &ack)
	}
	b.send(protocol.TypeReport, protocol.Report{Doc: "d", VV: []byte("vv-b")})
	var req protocol.CompactReq
	a.expect(protocol.TypeCompactReq, &req)
	if len(req.Reports) != 2 {
		t.Fatalf("the request must wait for b's report and carry both: %+v", req.Reports)
	}
	for _, r := range req.Reports {
		if len(r.VV) == 0 {
			t.Fatalf("a request went out while a replica had no report: %+v", req.Reports)
		}
	}
}

// A replica that subscribes while a COMPACT_REQ is outstanding was not in its reports, so the
// snapshot could cut history its queued edits need: the PUT must be voided (found by the chaos test).
func TestSubscribeVoidsOutstandingRequest(t *testing.T) {
	e := newEnv(t, Config{CompactEvery: 3})
	a, acks, req := writeAndReq(t, e, 3)
	b := e.connect("read")
	b.subscribe("d", 0, nil) // b now holds an empty report; it may have edits on any history
	a.send(protocol.TypeCompactPut, protocol.CompactPut{Doc: "d", ID: req.ID, Snap: a.snapRecord("d", 2, acks[1].Hash)})
	a.update("d", "after") // its ACK proves the PUT was handled
	a.expect(protocol.TypeAck, &protocol.Ack{})
	if _, ok, _ := e.st.Snapshot("d"); ok {
		t.Fatal("a PUT built without the new replica's report was stored")
	}
}
