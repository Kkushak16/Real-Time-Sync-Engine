// Package protocol implements the wire format of docs/spec/protocol.md (v0.2):
// frames, message bodies, capability tokens and the per-document hash chain.
package protocol

import (
	"encoding/binary"
	"errors"
	"fmt"

	"github.com/fxamacker/cbor/v2"
)

// Message types (spec §4).
const (
	TypeHello       byte = 0x01
	TypeChallenge   byte = 0x02
	TypeHelloAck    byte = 0x03
	TypeWelcome     byte = 0x04
	TypeSubscribe   byte = 0x10
	TypeSync        byte = 0x11
	TypeUpdate      byte = 0x12
	TypeBroadcast   byte = 0x13
	TypeAck         byte = 0x14
	TypeUnsubscribe byte = 0x15
	TypeReport      byte = 0x16
	TypePresence    byte = 0x20
	TypeCompactReq  byte = 0x30
	TypeCompactPut  byte = 0x31
	TypePropose     byte = 0x40
	TypeProposal    byte = 0x41
	TypeResolve     byte = 0x42
	TypeError       byte = 0x7F
)

// Error and close codes (spec §9).
const (
	CodeBadToken    = 4401
	CodeForbidden   = 4403
	CodeSeq         = 4409
	CodeTooLarge    = 4413
	CodeMalformed   = 4422
	CodeRateLimited = 4429
)

// headerLen is type (1 byte) + body length (4 bytes, big-endian).
const headerLen = 5

var (
	ErrShortFrame  = errors.New("frame shorter than header")
	ErrLengthField = errors.New("frame length field does not match body")
)

// Deterministic encoding so Go and TypeScript produce identical bytes for test vectors.
var encMode, _ = cbor.CoreDetEncOptions().EncMode()

// Strict decoding: no duplicate map keys, bounded nesting and sizes (input is untrusted).
var decMode, _ = cbor.DecOptions{
	DupMapKey:        cbor.DupMapKeyEnforcedAPF,
	MaxNestedLevels:  16,
	MaxArrayElements: 100_000,
	MaxMapPairs:      1_000,
}.DecMode()

// EncodeFrame CBOR-encodes body and prefixes the frame header.
func EncodeFrame(typ byte, body any) ([]byte, error) {
	b, err := encMode.Marshal(body)
	if err != nil {
		return nil, err
	}
	out := make([]byte, headerLen+len(b))
	out[0] = typ
	binary.BigEndian.PutUint32(out[1:5], uint32(len(b)))
	copy(out[headerLen:], b)
	return out, nil
}

// DecodeFrame splits a frame into its type and raw CBOR body.
func DecodeFrame(frame []byte) (typ byte, body []byte, err error) {
	if len(frame) < headerLen {
		return 0, nil, ErrShortFrame
	}
	n := binary.BigEndian.Uint32(frame[1:5])
	if uint64(n) != uint64(len(frame)-headerLen) {
		return 0, nil, ErrLengthField
	}
	return frame[0], frame[headerLen:], nil
}

// Unmarshal decodes a CBOR body into v with the strict decoder.
func Unmarshal(body []byte, v any) error {
	if err := decMode.Unmarshal(body, v); err != nil {
		return fmt.Errorf("malformed body: %w", err)
	}
	return nil
}

// Marshal encodes v deterministically.
func Marshal(v any) ([]byte, error) { return encMode.Marshal(v) }
