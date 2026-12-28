#!/usr/bin/env bash
# Builds the CRDT to WASM and copies it next to the SDK source (the .wasm is committed, so the
# SDK, the demo and the Docker image build without a Rust toolchain).
# Needs: rustup target add wasm32-unknown-unknown. On Windows: wsl -d <distro> --cd crdt -- bash build.sh
set -euo pipefail
cd "$(dirname "$0")"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$HOME/.cache/rtse-crdt-target}"
cargo build --release --target wasm32-unknown-unknown
cp "$CARGO_TARGET_DIR/wasm32-unknown-unknown/release/rtse_crdt.wasm" ../packages/sdk/src/crdt.wasm
ls -l ../packages/sdk/src/crdt.wasm
