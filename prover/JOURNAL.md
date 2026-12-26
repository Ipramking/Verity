# Proof journal

The journal is the public output of the valuation guest. EscrowGate v2 will read
it to learn which input was used and which output was produced. The code is
`prover/core/src/journal.rs`; the golden vectors are
`prover/core/tests/journal_vectors.json`.

## Layout

68 raw bytes, committed with `env::commit_slice` (no RISC Zero serde framing).

| Offset | Length | Field | Meaning |
|---|---|---|---|
| 0 | 4 | `version` | `u32` big-endian, `1` for this layout |
| 4 | 32 | `input_hash` | sha256 of the raw input artifact bytes, exactly as uploaded |
| 36 | 32 | `output_hash` | sha256 of the output's canonical JSON, or 32 zero bytes for "no output" |

`journal_sha256` is the sha256 of these 68 bytes.

## Calling the verifier

A real proof file has a `soroban` object with the arguments of
`verify(seal, image_id, journal)` on
[NethermindEth/stellar-risc0-verifier](https://github.com/NethermindEth/stellar-risc0-verifier),
read at `e8ff6ea202db195352c0141ecc533ff649393fe4`:

| Field | Bytes | Argument |
| --- | --- | --- |
| `verifier_selector` | 4 | the start of `seal`: which verifier parameters the proof was made for |
| `seal` | 260 | `seal`: the selector, then the raw Groth16 seal |
| `image_id` | 32 | `image_id` |
| `journal_sha256` | 32 | `journal`: the digest, not the journal itself |

`risc0-zkvm` 3.2.0 gives selector `2f34b762`, so the verifier must be built with
3.2.0's parameters. EscrowGate v2's `real_proof` tests check all of this with the
proofs in `prover/proofs/` and that verifier's wasm. No deployed verifier has been
checked.

## No output

`output_hash` is 32 zero bytes when the input yields no output:

- it is larger than 262144 bytes (`MAX_INPUT_BYTES`, the backend's default
  `ARTIFACT_MAX_BYTES`), in which case it is hashed but not parsed, or
- it breaks any rule of the input schema (every `InputError` in
  `prover/core/src/valuation.rs`).

`input_hash` is still the hash of every byte received, so the proof stays bound
to the input the agent committed on-chain.

**Why this is proven and not a crash.** A guest that panics produces no proof. An
agent could then submit an input that crashes the guest, claim any output, and
leave the challenger with nothing to prove. v1 closes the same hole for replays:
work that cannot be reproduced is a mismatch (`reexecutor-agent/src/vote.ts`).

**Why a "no output" proof upholds a challenge.** The contract is to compare the
proven `output_hash` with the claimed one, and a challenge is upheld when they
differ. A claim can never be zero, because `EscrowGate::submit` refuses an
all-zero output hash (`InvalidOutputHash`). A proven zero therefore always
differs from the claim.

A "no output" proof says that this program gives no output for this input. It
says nothing about why the agent submitted it.

## Image ID

RISC Zero's image ID is a `Digest` of eight `u32` words. `verity-prover` prints it as
64 hex characters: the words in order, **each serialised little-endian** (what
`Digest::as_bytes` gives). Those 32 bytes, unchanged, are the `BytesN<32>` that the
contract stores and passes on. For example, a first word of `0xd68dd7a6` is printed as
`a6d78dd6`. Do not reverse the words or the whole digest.

**Checked against** `RiscZeroVerifierInterface::verify` in
[NethermindEth/stellar-risc0-verifier](https://github.com/NethermindEth/stellar-risc0-verifier)
at `e8ff6ea202db195352c0141ecc533ff649393fe4` (`contracts/interface/src/lib.rs`):

```rust
fn verify(env: Env, seal: Bytes, image_id: BytesN<32>, journal: BytesN<32>)
    -> Result<(), VerifierError>;
```

- `image_id` is hashed into the receipt claim as it is given (`ReceiptClaim::new` in
  `types.rs`), with no byte swapping.
- `journal` is `journal_sha256`, the digest, not the 68 bytes.
- Real proofs of this guest, with the image ID in this byte order, were accepted by
  that contract's wasm in the Soroban test host, and refused with one byte of it changed
  (#680). No deployed verifier has been checked.
