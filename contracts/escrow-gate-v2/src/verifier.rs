//! The one call EscrowGate v2 makes to the RISC Zero Groth16 verifier (#498).
//!
//! The interface is NethermindEth/stellar-risc0-verifier's
//! `RiscZeroVerifierInterface::verify` (`contracts/interface/src/lib.rs`):
//! `verify(seal, image_id, journal)`, where `journal` is the SHA-256 digest of
//! the journal bytes. It returns an error on a bad seal. `test::mock_verifier`
//! records where this was confirmed, and what has not been confirmed on a
//! deployed instance.

use soroban_sdk::{contractclient, Address, Bytes, BytesN, Env};
use verity_common::Error;

#[contractclient(name = "RiscZeroVerifierClient")]
#[allow(dead_code)] // Only the generated client is used.
pub trait RiscZeroVerifier {
    fn verify(env: Env, seal: Bytes, image_id: BytesN<32>, journal: BytesN<32>);
}

/// `Ok(())` only when `verifier` accepts the proof. Every refusal, including a
/// contract error, a panic, or an address with no contract, is
/// [`Error::ProofRejected`], so a bad seal never traps the calling transaction.
pub fn verify_receipt(
    e: &Env,
    verifier: &Address,
    seal: &Bytes,
    image_id: &BytesN<32>,
    journal_digest: &BytesN<32>,
) -> Result<(), Error> {
    match RiscZeroVerifierClient::new(e, verifier).try_verify(seal, image_id, journal_digest) {
        Ok(Ok(())) => Ok(()),
        _ => Err(Error::ProofRejected),
    }
}
