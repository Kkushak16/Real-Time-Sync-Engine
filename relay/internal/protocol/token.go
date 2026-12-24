package protocol

import (
	"bytes"
	"crypto/ed25519"
	"errors"
	"slices"
	"strings"
	"time"
)

// Token is the signed wrapper: P is the CBOR-encoded Claims, S is the root key's signature over P.
type Token struct {
	P []byte `cbor:"p"`
	S []byte `cbor:"s"`
}

// Claims (spec §3). Delegation chains (prf) are deferred: v0.2 accepts only root-signed tokens.
type Claims struct {
	Iss  []byte   `cbor:"iss"`  // root public key
	Sub  []byte   `cbor:"sub"`  // holder's device public key
	Kind string   `cbor:"kind"` // "human" | "agent"
	Docs []string `cbor:"docs"` // ["*"] or explicit ids
	Can  []string `cbor:"can"`  // read, write:main, fork, admin
	Exp  int64    `cbor:"exp"`  // unix seconds
}

var (
	ErrTokenSig    = errors.New("token signature invalid")
	ErrTokenIssuer = errors.New("token not issued by the workspace root")
	ErrTokenExpiry = errors.New("token expired")
	ErrTokenShape  = errors.New("token claims malformed")
)

// VerifyToken checks the signature, issuer, expiry and shape, then returns the claims.
func VerifyToken(raw []byte, root ed25519.PublicKey, now time.Time) (*Claims, error) {
	var t Token
	if err := Unmarshal(raw, &t); err != nil {
		return nil, ErrTokenShape
	}
	if len(t.S) != ed25519.SignatureSize || !ed25519.Verify(root, t.P, t.S) {
		return nil, ErrTokenSig
	}
	var c Claims
	if err := Unmarshal(t.P, &c); err != nil {
		return nil, ErrTokenShape
	}
	if !bytes.Equal(c.Iss, root) {
		return nil, ErrTokenIssuer
	}
	if len(c.Sub) != ed25519.PublicKeySize || (c.Kind != "human" && c.Kind != "agent") {
		return nil, ErrTokenShape
	}
	if now.Unix() >= c.Exp {
		return nil, ErrTokenExpiry
	}
	return &c, nil
}

// MintToken signs claims with the root private key (admin tooling and tests).
func MintToken(root ed25519.PrivateKey, c Claims) ([]byte, error) {
	c.Iss = root.Public().(ed25519.PublicKey)
	p, err := Marshal(c)
	if err != nil {
		return nil, err
	}
	return Marshal(Token{P: p, S: ed25519.Sign(root, p)})
}

// Allows reports whether the claims grant capability on doc.
func (c *Claims) Allows(capability, doc string) bool {
	if capability == "write:main" && c.Kind == "agent" {
		return false // agents write only to forks (ADR-0005), even with an admin token
	}
	if !slices.Contains(c.Can, capability) && !slices.Contains(c.Can, "admin") {
		return false
	}
	main := MainDoc(doc) // a fork is covered by its document's grant
	if ws, _, ok := strings.Cut(main, "/"); ok && slices.Contains(c.Docs, ws+"/*") {
		return true // a workspace grant covers every "<ws>/<tag>" document (spec §13)
	}
	return slices.Contains(c.Docs, "*") || slices.Contains(c.Docs, main)
}

// CanWrite: a main document needs write:main; a fork needs fork or write:main on its document.
func (c *Claims) CanWrite(doc string) bool {
	if MainDoc(doc) != doc {
		return c.Allows("fork", doc) || c.Allows("write:main", doc)
	}
	return c.Allows("write:main", doc)
}
