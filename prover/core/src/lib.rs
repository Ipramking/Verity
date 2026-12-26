//! Plain Rust shared by the guest and the host: no zkVM dependency.

pub mod canonical;
pub mod journal;
pub mod valuation;

use sha2::{Digest, Sha256};

/// sha256 of `bytes`. The guest builds `sha2` with RISC Zero's accelerator patch
/// (see `prover/methods/guest/Cargo.toml`), so the same call is cheap to prove.
pub fn sha256(bytes: &[u8]) -> [u8; 32] {
    Sha256::digest(bytes).into()
}
