//! Raw bytes, as the guest receives them from an agent. Nothing may panic: a
//! guest that panics yields no proof.

#![no_main]

use libfuzzer_sys::fuzz_target;
use verity_prover_core::canonical::output_hash;
use verity_prover_core::valuation::{parse_input, value};

fuzz_target!(|bytes: &[u8]| {
    if let Ok(input) = parse_input(bytes) {
        // Hashing is the guest's next step, and it panics on an output that has
        // no canonical form.
        output_hash(&value(&input));
    }
});
