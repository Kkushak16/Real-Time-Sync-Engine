package protocol

import "golang.org/x/crypto/blake2b"

// GenesisHash is the "previous hash" of the first entry in every document's log.
var GenesisHash = make([]byte, 32)

// ChainHash computes hash_n = BLAKE2b-256(hash_{n-1} || env_n) over the envelope's bytes as received.
func ChainHash(prev, env []byte) []byte {
	h, _ := blake2b.New256(nil)
	h.Write(prev)
	h.Write(env)
	return h.Sum(nil)
}
