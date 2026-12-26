# Recorded proofs

Real Groth16 proofs of the valuation guest on the synthetic fixtures in
`prover/fixtures/valuation/`. `MANIFEST.json` says what each one proves and where
it was made. Each proof covers the computation only, not whether the input is
genuine.

Two tests read them:

- `cargo test -p verity-prover --test committed_proofs` (in `prover/`) checks each
  receipt offline.
- `cargo test -p escrow-gate-v2 real_proof` (in `contracts/`) settles disputes with
  them through the real verifier wasm.

To make one again, on x86_64 Linux with Docker (about 15 minutes on a GitHub
Actions runner):

```bash
cd prover
cargo run --release -p verity-prover -- prove \
  --input fixtures/valuation/calm.json --out proofs/calm.proof.json
```

Then update `MANIFEST.json` and run `node fixtures/valuation/generate.mjs`, which
derives the claims from it.

The guest build is not reproducible across machines yet (#531), so your
`image_id` may differ from the committed one. Regenerate both proofs together, so
they share one.
