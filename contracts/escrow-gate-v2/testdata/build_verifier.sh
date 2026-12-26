#!/usr/bin/env bash
# Rebuilds groth16_verifier.wasm from NethermindEth/stellar-risc0-verifier, with
# the parameters of the RISC Zero release that prover/ pins (parameters.json).
# To move to a newer verifier, change COMMIT, run this, and update README.md.
set -euo pipefail

COMMIT=e8ff6ea202db195352c0141ecc533ff649393fe4
TOOLCHAIN=1.97.1

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

git clone --quiet https://github.com/NethermindEth/stellar-risc0-verifier "$work/src"
cd "$work/src"
git checkout --quiet "$COMMIT"
cp "$here/parameters.json" contracts/groth16-verifier/parameters.json
rustup target add wasm32v1-none --toolchain "$TOOLCHAIN"
# ethnum 1.5.2, which that commit locks, does not compile on this toolchain.
cargo "+$TOOLCHAIN" update -p ethnum --precise 1.5.3
CARGO_TARGET_DIR="$work/target" cargo "+$TOOLCHAIN" build --locked --release \
  --target wasm32v1-none -p groth16-verifier
cp "$work/target/wasm32v1-none/release/groth16_verifier.wasm" "$here/groth16_verifier.wasm"
sha256sum "$here/groth16_verifier.wasm"
