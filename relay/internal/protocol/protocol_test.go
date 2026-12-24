package protocol

import (
	"bytes"
	"crypto/ed25519"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func seedKey(b byte) ed25519.PrivateKey { return ed25519.NewKeyFromSeed(bytes.Repeat([]byte{b}, 32)) }

func TestFrameRoundTrip(t *testing.T) {
	f, err := EncodeFrame(TypeAck, Ack{Doc: "d", Seq: 3, Pos: 7, Hash: []byte{1, 2}})
	if err != nil {
		t.Fatal(err)
	}
	typ, body, err := DecodeFrame(f)
	if err != nil || typ != TypeAck {
		t.Fatalf("typ=%x err=%v", typ, err)
	}
	var a Ack
	if err := Unmarshal(body, &a); err != nil || a.Seq != 3 || a.Pos != 7 || a.Doc != "d" {
		t.Fatalf("got %+v err=%v", a, err)
	}
}

func TestDecodeFrameRejectsBadLength(t *testing.T) {
	for _, f := range [][]byte{{}, {1, 0, 0}, {1, 0, 0, 0, 5, 0xa0}} {
		if _, _, err := DecodeFrame(f); err == nil {
			t.Errorf("accepted %x", f)
		}
	}
}

func TestUnmarshalRejectsDuplicateKeys(t *testing.T) {
	// {"doc": "a", "doc": "b"}
	dup, _ := hex.DecodeString("a263646f63616163646f636162")
	var u Unsubscribe
	if err := Unmarshal(dup, &u); err == nil {
		t.Fatal("duplicate map keys accepted")
	}
}

func TestToken(t *testing.T) {
	root, other, dev := seedKey(1), seedKey(2), seedKey(3)
	now := time.Unix(1_000_000, 0)
	claims := Claims{Sub: dev.Public().(ed25519.PublicKey), Kind: "human", Docs: []string{"*"}, Can: []string{"read"}, Exp: now.Unix() + 60}
	tok, err := MintToken(root, claims)
	if err != nil {
		t.Fatal(err)
	}
	rootPub := root.Public().(ed25519.PublicKey)

	c, err := VerifyToken(tok, rootPub, now)
	if err != nil || !c.Allows("read", "any") || c.Allows("write:main", "any") {
		t.Fatalf("valid token: %v %+v", err, c)
	}
	if _, err := VerifyToken(tok, other.Public().(ed25519.PublicKey), now); err != ErrTokenSig {
		t.Errorf("wrong root: %v", err)
	}
	if _, err := VerifyToken(tok, rootPub, now.Add(time.Minute)); err != ErrTokenExpiry {
		t.Errorf("expired: %v", err)
	}
	tampered := bytes.Clone(tok)
	tampered[len(tampered)/3] ^= 0xff
	if _, err := VerifyToken(tampered, rootPub, now); err == nil {
		t.Error("tampered token accepted")
	}
	claims.Kind = "robot"
	bad, _ := MintToken(root, claims)
	if _, err := VerifyToken(bad, rootPub, now); err != ErrTokenShape {
		t.Errorf("bad kind: %v", err)
	}
	// A token signed by another key but claiming the real root as issuer.
	claims.Kind = "human"
	forged, _ := MintToken(other, claims)
	if _, err := VerifyToken(forged, rootPub, now); err != ErrTokenSig {
		t.Errorf("forged: %v", err)
	}
}

func TestAllowsScopedDocs(t *testing.T) {
	c := Claims{Docs: []string{"a"}, Can: []string{"read", "write:main"}}
	if !c.Allows("write:main", "a") || c.Allows("read", "b") {
		t.Fatal("doc scoping wrong")
	}
	admin := Claims{Docs: []string{"*"}, Can: []string{"admin"}}
	if !admin.Allows("write:main", "x") {
		t.Fatal("admin should allow everything")
	}
}

// vectors.json is shared with the TypeScript SDK (packages/sdk/test/vectors.test.ts).
// Regenerate with: UPDATE_VECTORS=1 go test ./internal/protocol
type vector struct {
	Name  string          `json:"name"`
	Type  byte            `json:"type"`
	Frame string          `json:"frame"`
	Body  json.RawMessage `json:"body"`
}

type vectorFile struct {
	Frames []vector `json:"frames"`
	Chain  struct {
		Prev, Env, Hash string
	} `json:"chain"`
	Token struct {
		RootSeed, DeviceSeed, Token string
		Exp                         int64
	} `json:"token"`
	Envelope struct {
		DeviceSeed, Signing, Sig, Env string
	} `json:"envelope"`
	Snapshot struct {
		Signing, Sig, Rec string
	} `json:"snapshot"`
}

func buildVectors(t *testing.T) vectorFile {
	var vf vectorFile
	add := func(name string, typ byte, body any, js string) {
		f, err := EncodeFrame(typ, body)
		if err != nil {
			t.Fatal(err)
		}
		vf.Frames = append(vf.Frames, vector{name, typ, hex.EncodeToString(f), json.RawMessage(js)})
	}
	add("challenge", TypeChallenge, Challenge{Nonce: []byte{1, 2, 3}}, `{"nonce":"010203"}`)
	add("welcome", TypeWelcome, Welcome{Device: []byte{0xaa}}, `{"device":"aa"}`)
	add("sync", TypeSync, Sync{Doc: "d1", HeadPos: 2, Entries: []Entry{{Pos: 2, Hash: []byte{9}, Env: []byte{7, 7}}}, Done: true},
		`{"doc":"d1","head_pos":2,"entries":[{"pos":2,"hash":"09","env":"0707"}],"done":true}`)
	add("ack", TypeAck, Ack{Doc: "d1", Seq: 5, Pos: 9, Hash: []byte{1}}, `{"doc":"d1","seq":5,"pos":9,"hash":"01"}`)
	add("broadcast", TypeBroadcast, Broadcast{Doc: "d1", Pos: 3, Hash: []byte{2}, Env: []byte{3}}, `{"doc":"d1","pos":3,"hash":"02","env":"03"}`)
	add("presence", TypePresence, Presence{Doc: "d1", From: []byte{4}, Data: []byte{5}}, `{"doc":"d1","from":"04","data":"05"}`)
	add("error", TypeError, ErrorMsg{Code: CodeSeq, Msg: "seq not increasing", Doc: "d1", Seq: 4},
		`{"code":4409,"msg":"seq not increasing","doc":"d1","seq":4}`)

	env := []byte("envelope bytes")
	vf.Chain.Prev = hex.EncodeToString(GenesisHash)
	vf.Chain.Env = hex.EncodeToString(env)
	vf.Chain.Hash = hex.EncodeToString(ChainHash(GenesisHash, env))

	root, dev := seedKey(1), seedKey(3)
	vf.Token.RootSeed = hex.EncodeToString(bytes.Repeat([]byte{1}, 32))
	vf.Token.DeviceSeed = hex.EncodeToString(bytes.Repeat([]byte{3}, 32))
	vf.Token.Exp = 4102444800 // 2100-01-01
	tok, _ := MintToken(root, Claims{Sub: dev.Public().(ed25519.PublicKey), Kind: "human", Docs: []string{"*"}, Can: []string{"read", "write:main"}, Exp: vf.Token.Exp})
	vf.Token.Token = hex.EncodeToString(tok)

	e := Envelope{Doc: "d1", Device: dev.Public().(ed25519.PublicKey), Seq: 7, Key: 2, VV: []byte{1, 2},
		PrevPos: 3, PrevHash: bytes.Repeat([]byte{6}, 32), Nonce: bytes.Repeat([]byte{5}, NonceSize), Ct: []byte("ciphertext")}
	if err := SignEnvelope(&e, dev); err != nil {
		t.Fatal(err)
	}
	signing, _ := SigningBytes(&e)
	envBytes, _ := Marshal(e)
	vf.Envelope.DeviceSeed = vf.Token.DeviceSeed
	vf.Envelope.Signing = hex.EncodeToString(signing)
	vf.Envelope.Sig = hex.EncodeToString(e.Sig)
	vf.Envelope.Env = hex.EncodeToString(envBytes)

	sn := SnapshotRecord{Doc: "d1", Device: dev.Public().(ed25519.PublicKey), Upto: 9, Hash: bytes.Repeat([]byte{8}, 32),
		Root: []byte{1, 2, 3}, Key: 1, Nonce: bytes.Repeat([]byte{4}, NonceSize), Ct: []byte("snapshot ciphertext")}
	if err := SignSnapshot(&sn, dev); err != nil {
		t.Fatal(err)
	}
	snapSigning, _ := SnapshotSigningBytes(&sn)
	rec, _ := Marshal(sn)
	vf.Snapshot.Signing = hex.EncodeToString(snapSigning)
	vf.Snapshot.Sig = hex.EncodeToString(sn.Sig)
	vf.Snapshot.Rec = hex.EncodeToString(rec)
	return vf
}

func TestSharedVectors(t *testing.T) {
	path := filepath.Join("..", "..", "..", "docs", "spec", "vectors.json")
	got := buildVectors(t)
	if os.Getenv("UPDATE_VECTORS") == "1" {
		b, _ := json.MarshalIndent(got, "", "  ")
		if err := os.WriteFile(path, append(b, '\n'), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read vectors (run with UPDATE_VECTORS=1 to create): %v", err)
	}
	var want vectorFile
	if err := json.Unmarshal(raw, &want); err != nil {
		t.Fatal(err)
	}
	a, _ := json.Marshal(got)
	b, _ := json.Marshal(want)
	if !bytes.Equal(a, b) {
		t.Fatal("encoder output drifted from docs/spec/vectors.json")
	}
	// The pinned token must verify.
	root := seedKey(1)
	tok, _ := hex.DecodeString(want.Token.Token)
	if _, err := VerifyToken(tok, root.Public().(ed25519.PublicKey), time.Now()); err != nil {
		t.Fatalf("vector token: %v", err)
	}
}

func TestVerifyEnvelope(t *testing.T) {
	dev := seedKey(4)
	e := Envelope{Doc: "d", Device: dev.Public().(ed25519.PublicKey), Seq: 1, PrevHash: GenesisHash, Nonce: make([]byte, NonceSize), Ct: []byte("x")}
	if err := SignEnvelope(&e, dev); err != nil {
		t.Fatal(err)
	}
	if err := VerifyEnvelope(&e); err != nil {
		t.Fatalf("valid envelope rejected: %v", err)
	}
	for name, mutate := range map[string]func(*Envelope){
		"ct":      func(e *Envelope) { e.Ct = []byte("y") },
		"seq":     func(e *Envelope) { e.Seq = 2 },
		"key":     func(e *Envelope) { e.Key = 1 },
		"prev":    func(e *Envelope) { e.PrevHash = []byte{1} },
		"prevpos": func(e *Envelope) { e.PrevPos = 4 },
		"device":  func(e *Envelope) { e.Device = seedKey(5).Public().(ed25519.PublicKey) },
		"nonce":   func(e *Envelope) { e.Nonce = e.Nonce[:8] },
	} {
		bad := e
		mutate(&bad)
		if VerifyEnvelope(&bad) == nil {
			t.Errorf("changed %s still verifies", name)
		}
	}
}

func TestVerifySnapshot(t *testing.T) {
	dev := seedKey(4)
	r := SnapshotRecord{Doc: "d", Device: dev.Public().(ed25519.PublicKey), Upto: 3, Hash: make([]byte, 32), Root: []byte{1},
		Key: 1, Nonce: make([]byte, NonceSize), Ct: []byte("x")}
	if err := SignSnapshot(&r, dev); err != nil {
		t.Fatal(err)
	}
	if err := VerifySnapshot(&r); err != nil {
		t.Fatalf("valid snapshot rejected: %v", err)
	}
	for name, mutate := range map[string]func(*SnapshotRecord){
		"upto": func(r *SnapshotRecord) { r.Upto = 4 },
		"hash": func(r *SnapshotRecord) { r.Hash = bytes.Repeat([]byte{1}, 32) },
		"root": func(r *SnapshotRecord) { r.Root = []byte{2} },
		"ct":   func(r *SnapshotRecord) { r.Ct = []byte("y") },
	} {
		bad := r
		mutate(&bad)
		if VerifySnapshot(&bad) == nil {
			t.Errorf("changed %s still verifies", name)
		}
	}
}

func FuzzDecode(f *testing.F) {
	for _, v := range buildVectors(&testing.T{}).Frames {
		b, _ := hex.DecodeString(v.Frame)
		f.Add(b)
	}
	f.Add([]byte{0x12, 0, 0, 0, 1, 0xff})
	f.Fuzz(func(t *testing.T, frame []byte) {
		typ, body, err := DecodeFrame(frame)
		if err != nil {
			return
		}
		// Decoding untrusted bodies into every message type must never panic.
		_ = typ
		for _, v := range []any{&Hello{}, &Subscribe{}, &Update{}, &Presence{}, &Envelope{}, &Token{}, &Claims{}, &Report{}, &CompactPut{}, &SnapshotRecord{}} {
			_ = Unmarshal(body, v)
		}
		_, _ = VerifyToken(body, seedKey(1).Public().(ed25519.PublicKey), time.Now())
	})
}

func TestForkIDsAndCapabilities(t *testing.T) {
	for id, ok := range map[string]bool{"d": true, "d~a": true, "d~": false, "~a": false, "d~a~b": false} {
		if (ValidDocID(id) == nil) != ok {
			t.Errorf("ValidDocID(%q) ok=%v", id, !ok)
		}
	}
	agent := Claims{Kind: "agent", Docs: []string{"d"}, Can: []string{"admin"}}
	human := Claims{Kind: "human", Docs: []string{"d"}, Can: []string{"read", "write:main"}}
	switch {
	case agent.CanWrite("d"), !agent.CanWrite("d~a"), !agent.Allows("read", "d~a"):
		t.Error("agent: forks only, even with admin")
	case !human.CanWrite("d"), !human.CanWrite("d~a"), human.CanWrite("e~a"):
		t.Error("human: a doc grant covers its forks and nothing else")
	}
	ws := Claims{Kind: "human", Docs: []string{"w/*"}, Can: []string{"read", "write:main"}}
	switch {
	case !ws.CanWrite("w/ab12"), !ws.CanWrite("w/ab12~bot"), !ws.Allows("read", "w/ab12"):
		t.Error("workspace grant: covers its documents and their forks")
	case ws.Allows("read", "w"), ws.Allows("read", "wx/ab12"), ws.Allows("read", "x/ab12"), ws.Allows("read", "x~w/ab"):
		t.Error("workspace grant: covers nothing outside the workspace")
	}
}
