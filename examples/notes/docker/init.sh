#!/bin/sh
# One-shot: create the demo's root key and document key on first run, then print the demo links.
# Dev demo only: the links carry the root key, so anyone holding one can mint tokens for this relay.
set -e
cd /keys
if [ ! -f root.pub ]; then
  kg=$(relay keygen)
  echo "$kg" | awk '/root-pub/ {print $2}' > root.pub
  echo "$kg" | awk '/root-priv/ {print substr($2, 1, 64)}' > root.seed # Ed25519 private key = seed || public key
  head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' > doc.key
fi
url="http://localhost:8080/#relay=ws://localhost:8787&root=$(cat root.seed)&key=$(cat doc.key)"
printf '\nOpen two windows:\n  %s&name=alice\n  %s&name=bob\n\n' "$url" "$url"
