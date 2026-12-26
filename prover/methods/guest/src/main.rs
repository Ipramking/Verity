use std::io::Read;

use risc0_zkvm::guest::env;
use verity_prover_core::valuation::evaluate;

/// Guest: hash the raw input artifact, value it and commit the 68-byte journal.
/// All logic lives in `prover/core`, where it is unit-tested outside the zkVM.
///
/// An input that yields no output is committed as such, never a panic: without a
/// proof, a challenger could not disprove a claim made on a malformed input.
fn main() {
    let mut input = Vec::new();
    env::stdin()
        .read_to_end(&mut input)
        .expect("failed to read guest input");

    let (journal, _) = evaluate(&input);
    env::commit_slice(&journal);
}
