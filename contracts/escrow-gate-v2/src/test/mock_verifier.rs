//! A stand-in for the RISC Zero Groth16 verifier, for EscrowGate v2's tests
//! (#490). It does no cryptography: a seal is valid exactly when it equals
//! `sha256(image_id || journal_digest)`, which [`valid_seal`] mints.
//!
//! # The interface it copies
//!
//! Confirmed from source: NethermindEth/stellar-risc0-verifier, `main` at
//! `e8ff6ea202db195352c0141ecc533ff649393fe4`, read 2026-12-23.
//!
//! - **Signature**, from `contracts/interface/src/lib.rs`
//!   (`RiscZeroVerifierInterface::verify`; the router's `verify` is the same):
//!   `fn verify(env: Env, seal: Bytes, image_id: BytesN<32>, journal: BytesN<32>) -> Result<(), VerifierError>`.
//!   The order is seal, image_id, journal, and `journal` is the SHA-256
//!   digest of the journal bytes, not the journal itself.
//! - **Failure mode**: it returns an error. It never panics on a bad seal and
//!   never returns `false`. `VerifierError` below copies
//!   `contracts/interface/src/types.rs` with the same codes. The Groth16
//!   verifier (`contracts/groth16-verifier/src/lib.rs`) returns
//!   `MalformedSeal` when the seal cannot be decoded (wrong length),
//!   `InvalidSelector` for a seal made for another verifier, and
//!   `InvalidProof` when the pairing check fails. A caller sees the
//!   invocation fail with that contract error; `try_verify` gives
//!   `Err(Ok(VerifierError::..))`.
//!
//! Not confirmed: a deployed instance. The testnet id in the project's
//! research, `CBY3GOBGQXDGRR4K2KYJO2UOXDW5NRW6UKIQHUBNBNU2V3BXQBXGTVX7`, is
//! "Contract not found" on testnet (`stellar contract info interface`,
//! 2026-12-23), and the repo's `deployment.toml` has no testnet or mainnet
//! address yet.
//!
//! Real seals are `selector (4 bytes) || proof`. These have no selector, so
//! anything other than 32 bytes is `MalformedSeal` (as the real verifier
//! treats a seal it cannot decode) and any other 32 bytes is `InvalidProof`.

use soroban_sdk::{contract, contracterror, contractimpl, Bytes, BytesN, Env};

/// `VerifierError` from the real interface, with the same codes, so a caller
/// matches on the same values it will see on chain. Not every variant is
/// returned by the mock.
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
#[allow(dead_code)]
pub enum VerifierError {
    InvalidProof = 0,
    MalformedPublicInputs = 1,
    MalformedSeal = 2,
    InvalidSelector = 3,
    AlreadyInitialized = 4,
    SelectorRemoved = 5,
    SelectorInUse = 6,
    SelectorUnknown = 7,
}

#[contract]
pub struct MockRiscZeroVerifier;

#[contractimpl]
impl MockRiscZeroVerifier {
    /// Same signature as the real verifier's `verify`.
    pub fn verify(
        env: Env,
        seal: Bytes,
        image_id: BytesN<32>,
        journal: BytesN<32>,
    ) -> Result<(), VerifierError> {
        if seal.len() != 32 {
            return Err(VerifierError::MalformedSeal);
        }
        if seal != valid_seal(&env, &image_id, &journal) {
            return Err(VerifierError::InvalidProof);
        }
        Ok(())
    }
}

/// The one seal the mock accepts for this program and journal digest:
/// `sha256(image_id || journal_digest)`.
pub fn valid_seal(e: &Env, image_id: &BytesN<32>, journal_digest: &BytesN<32>) -> Bytes {
    let mut preimage = Bytes::from_array(e, &image_id.to_array());
    preimage.append(&Bytes::from_array(e, &journal_digest.to_array()));
    e.crypto().sha256(&preimage).to_bytes().into()
}

mod self_tests {
    use super::*;

    fn setup(e: &Env) -> MockRiscZeroVerifierClient<'_> {
        let id = e.register(MockRiscZeroVerifier, ());
        MockRiscZeroVerifierClient::new(e, &id)
    }

    fn digest(e: &Env, byte: u8) -> BytesN<32> {
        BytesN::from_array(e, &[byte; 32])
    }

    #[test]
    fn a_minted_seal_is_accepted() {
        let e = Env::default();
        let verifier = setup(&e);
        let (image_id, journal) = (digest(&e, 1), digest(&e, 2));

        let seal = valid_seal(&e, &image_id, &journal);

        assert_eq!(verifier.try_verify(&seal, &image_id, &journal), Ok(Ok(())));
    }

    #[test]
    fn the_same_seal_with_a_different_journal_digest_is_refused() {
        let e = Env::default();
        let verifier = setup(&e);
        let image_id = digest(&e, 1);
        let seal = valid_seal(&e, &image_id, &digest(&e, 2));

        assert_eq!(
            verifier.try_verify(&seal, &image_id, &digest(&e, 3)),
            Err(Ok(VerifierError::InvalidProof))
        );
    }

    #[test]
    fn the_same_seal_for_a_different_program_is_refused() {
        let e = Env::default();
        let verifier = setup(&e);
        let journal = digest(&e, 2);
        let seal = valid_seal(&e, &digest(&e, 1), &journal);

        assert_eq!(
            verifier.try_verify(&seal, &digest(&e, 9), &journal),
            Err(Ok(VerifierError::InvalidProof))
        );
    }

    #[test]
    fn a_seal_of_the_wrong_length_is_malformed() {
        let e = Env::default();
        let verifier = setup(&e);
        let (image_id, journal) = (digest(&e, 1), digest(&e, 2));
        let mut long = valid_seal(&e, &image_id, &journal);
        long.push_back(0);

        for seal in [Bytes::new(&e), Bytes::from_array(&e, &[7u8; 31]), long] {
            assert_eq!(
                verifier.try_verify(&seal, &image_id, &journal),
                Err(Ok(VerifierError::MalformedSeal))
            );
        }
    }

    #[test]
    fn valid_seal_is_sha256_of_image_id_then_journal_digest() {
        // Computed independently with Node's crypto:
        // sha256(0x01 * 32 || 0x02 * 32).
        let e = Env::default();
        let expected = Bytes::from_array(
            &e,
            &[
                0xf8, 0x18, 0xaf, 0xd3, 0x7a, 0x6d, 0xc3, 0xbc, 0x92, 0xfb, 0x44, 0x73, 0x10, 0x11,
                0x27, 0x70, 0x06, 0xdb, 0x4e, 0xfa, 0x6e, 0x90, 0x23, 0xcd, 0x74, 0x68, 0xc0, 0x23,
                0x35, 0xd2, 0x2a, 0x4d,
            ],
        );
        assert_eq!(valid_seal(&e, &digest(&e, 1), &digest(&e, 2)), expected);
        // And the order matters.
        assert_ne!(valid_seal(&e, &digest(&e, 2), &digest(&e, 1)), expected);
    }
}
