package protocol

import (
	"crypto/ed25519"
	"errors"
)

// EnvDomain prefixes the bytes an author signs, so an envelope signature can't be reused elsewhere.
const EnvDomain = "rtse/env/v1"

// NonceSize is the XChaCha20-Poly1305 nonce length.
const NonceSize = 24

// envelopeBody is Envelope without Sig. Its canonical encoding is what gets signed.
type envelopeBody struct {
	Doc      string `cbor:"doc"`
	Device   []byte `cbor:"device"`
	Seq      uint64 `cbor:"seq"`
	Key      uint32 `cbor:"key"`
	VV       []byte `cbor:"vv"`
	PrevPos  uint64 `cbor:"prev_pos"`
	PrevHash []byte `cbor:"prev_hash"`
	Nonce    []byte `cbor:"nonce"`
	Ct       []byte `cbor:"ct"`
}

// SigningBytes returns EnvDomain ‖ canonical CBOR of every field except sig (spec §5).
func SigningBytes(e *Envelope) ([]byte, error) {
	b, err := Marshal(envelopeBody{e.Doc, e.Device, e.Seq, e.Key, e.VV, e.PrevPos, e.PrevHash, e.Nonce, e.Ct})
	if err != nil {
		return nil, err
	}
	return append([]byte(EnvDomain), b...), nil
}

// SignEnvelope fills e.Sig (tests and tooling; real authors sign in the SDK).
func SignEnvelope(e *Envelope, key ed25519.PrivateKey) error {
	msg, err := SigningBytes(e)
	if err != nil {
		return err
	}
	e.Sig = ed25519.Sign(key, msg)
	return nil
}

// VerifyEnvelope checks the shape of the crypto fields and the author's signature.
// It needs no document key: anyone holding the log can run it.
func VerifyEnvelope(e *Envelope) error {
	if len(e.Device) != ed25519.PublicKeySize || len(e.Nonce) != NonceSize || len(e.Sig) != ed25519.SignatureSize {
		return errors.New("envelope device, nonce or sig has the wrong size")
	}
	msg, err := SigningBytes(e)
	if err != nil {
		return err
	}
	if !ed25519.Verify(ed25519.PublicKey(e.Device), msg, e.Sig) {
		return errors.New("envelope signature invalid")
	}
	return nil
}

// SnapDomain prefixes the bytes a compacting member signs.
const SnapDomain = "rtse/snap/v1"

type snapshotBody struct {
	Doc    string `cbor:"doc"`
	Device []byte `cbor:"device"`
	Upto   uint64 `cbor:"upto"`
	Hash   []byte `cbor:"hash"`
	Root   []byte `cbor:"root"`
	Key    uint32 `cbor:"key"`
	Nonce  []byte `cbor:"nonce"`
	Ct     []byte `cbor:"ct"`
}

// SnapshotSigningBytes returns SnapDomain ‖ canonical CBOR of every field except sig.
func SnapshotSigningBytes(r *SnapshotRecord) ([]byte, error) {
	b, err := Marshal(snapshotBody{r.Doc, r.Device, r.Upto, r.Hash, r.Root, r.Key, r.Nonce, r.Ct})
	if err != nil {
		return nil, err
	}
	return append([]byte(SnapDomain), b...), nil
}

// SignSnapshot fills r.Sig (tests and tooling).
func SignSnapshot(r *SnapshotRecord, key ed25519.PrivateKey) error {
	msg, err := SnapshotSigningBytes(r)
	if err != nil {
		return err
	}
	r.Sig = ed25519.Sign(key, msg)
	return nil
}

// VerifySnapshot checks field sizes and the compacting member's signature. Needs no document key.
func VerifySnapshot(r *SnapshotRecord) error {
	if len(r.Device) != ed25519.PublicKeySize || len(r.Nonce) != NonceSize || len(r.Sig) != ed25519.SignatureSize || len(r.Hash) != 32 || r.Upto == 0 {
		return errors.New("snapshot record has a malformed field")
	}
	msg, err := SnapshotSigningBytes(r)
	if err != nil {
		return err
	}
	if !ed25519.Verify(ed25519.PublicKey(r.Device), msg, r.Sig) {
		return errors.New("snapshot signature invalid")
	}
	return nil
}
