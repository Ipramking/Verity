# Test data: the real RISC Zero verifier

Used by `src/test/real_proof.rs` (#510), with the proofs in `prover/proofs/`.

| File | What it is |
|---|---|
| `groth16_verifier.wasm` | The `groth16-verifier` contract, built by `build_verifier.sh`. 27,016 bytes, sha256 `56a7030e3592172898bb695115e615bc19ad20c8e07627f53c8fa162742eaf87`, selector `2f34b762` |
| `parameters.json` | The verifier parameters of `risc0-zkvm` 3.2.0, the release `prover/` pins |
| `build_verifier.sh` | Rebuilds the wasm from source |
| `LICENSE-stellar-risc0-verifier` | The licence of the contract (Apache-2.0) |

**Source:** [NethermindEth/stellar-risc0-verifier](https://github.com/NethermindEth/stellar-risc0-verifier)
at `e8ff6ea202db195352c0141ecc533ff649393fe4`. It was built from source because
the testnet ID in the project's research,
`CBY3GOBGQXDGRR4K2KYJO2UOXDW5NRW6UKIQHUBNBNU2V3BXQBXGTVX7`, was not on the
ledger on 2026-12-23. The contract has no constructor arguments.

**One file differs from upstream: `parameters.json`.** A verifier accepts only
proofs from the RISC Zero release its parameters describe, and upstream's file
does not describe 3.2.0:

| | Selector | Control root |
|---|---|---|
| Upstream's `parameters.json` (version `3.0.0`) | `73c457ba` | `a54dc85a…` |
| `risc0-zkvm` 3.2.0, used here | `2f34b762` | `361e9e5b…` |

With upstream's file, every Verity proof is refused with `InvalidSelector`.
Replacing it is the upgrade that upstream documents in
`docs/upgrading-groth16-verifier.md`. The values come from the crates that
`prover/Cargo.lock` locks:

- `control_root`: `ALLOWED_CONTROL_ROOT` in `risc0-circuit-recursion` 4.2.0
- `bn254_control_id`: `BN254_IDENTITY_CONTROL_ID` in the same crate, with its
  bytes reversed, as upstream writes it
- `verification_key`: the constants in `src/verifier.rs` of `risc0-groth16` 3.0.7

The build derives the selector from all of them. It equals the first 4 bytes of
`Groth16ReceiptVerifierParameters::default().digest()` in `risc0-zkvm` 3.2.0,
which a unit test in `prover/host/src/prove.rs` pins.

## Refreshing

- **A new verifier commit:** change `COMMIT` in `build_verifier.sh`, run it, and
  update this file.
- **A RISC Zero upgrade in `prover/`:** update `parameters.json` from the crates
  above, run the script, check that the selector it prints is the one the
  prover's unit test expects, and regenerate `prover/proofs/`.

The script moves `ethnum` from 1.5.2 to 1.5.3, because 1.5.2 does not compile on
the pinned toolchain.
