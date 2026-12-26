//! Every way a dispute proof can be right or wrong (#501): the verdict, and
//! where every token went.
//!
//! Together with `proof_settlement`, whose helpers this uses. That file has the
//! wrong input, the malformed and unknown-version journals, the missing
//! challenge and the submission without a program; this one adds the seal for
//! another program, the unusable seals, and the calls that come too late.

use super::mock_verifier::{valid_seal, MockRiscZeroVerifier};
use super::proof_settlement::{
    dispute, proof, unchallenged, Dispute, CHALLENGE_BOND, CLAIM, IMAGE, INPUT,
};
use super::*;
use soroban_sdk::{testutils::BytesN as _, Bytes};

const OTHER_OUTPUT: [u8; 32] = [4u8; 32];

/// A challenged submission whose program is `IMAGE`.
fn provable(e: &Env) -> Dispute<'_> {
    let verifier = e.register(MockRiscZeroVerifier, ());
    dispute(e, &verifier, Some(IMAGE), INPUT, CLAIM)
}

#[test]
fn a_seal_for_another_program_is_refused() {
    let e = Env::default();
    let d = provable(&e);
    // Another registered program, so only the seal's own binding can refuse it.
    let other = BytesN::from_array(&e, &[8u8; 32]);
    d.w.client
        .register_task_program(&d.w.admin, &other, &soroban_sdk::symbol_short!("other"));

    for output in [CLAIM, OTHER_OUTPUT] {
        let (_, journal) = proof(&e, INPUT, output);
        let seal = valid_seal(&e, &other, &crate::journal::digest(&e, &journal));
        d.assert_refused(&seal, &journal, Error::ProofRejected);
    }
}

#[test]
fn a_seal_for_another_journal_is_refused() {
    let e = Env::default();
    let d = provable(&e);
    // A true proof of the honest output, presented with a journal that says the
    // agent lied, and the other way round.
    let (honest_seal, honest) = proof(&e, INPUT, CLAIM);
    let (lying_seal, lying) = proof(&e, INPUT, OTHER_OUTPUT);
    d.assert_refused(&honest_seal, &lying, Error::ProofRejected);
    d.assert_refused(&lying_seal, &honest, Error::ProofRejected);
}

#[test]
fn an_empty_random_truncated_or_padded_seal_is_refused() {
    let e = Env::default();
    let d = provable(&e);
    let (seal, journal) = proof(&e, INPUT, OTHER_OUTPUT);
    let random = BytesN::<32>::random(&e);
    let mut flipped = seal.clone();
    flipped.set(0, seal.get_unchecked(0) ^ 1);
    let mut padded = seal.clone();
    padded.push_back(0);
    for bad in [
        Bytes::new(&e),
        random.into(),
        seal.slice(0..31),
        seal.slice(1..),
        flipped,
        padded,
    ] {
        d.assert_refused(&bad, &journal, Error::ProofRejected);
    }

    // None of them used up the dispute: the untouched seal still settles it.
    assert_eq!(d.settle(&seal, &journal), Ok(Verdict::Slashed));
    d.assert_agent_slashed();
}

#[test]
fn a_finalized_submission_can_be_neither_challenged_nor_proven() {
    let e = Env::default();
    let verifier = e.register(MockRiscZeroVerifier, ());
    let d = unchallenged(&e, &verifier, Some(IMAGE), INPUT, CLAIM);
    let sub = d.w.client.get_submission(&d.id).unwrap();
    e.ledger()
        .set_timestamp(sub.submitted_at + sub.challenge_window_s + 1);
    assert_eq!(d.w.client.finalize(&d.id), Verdict::Verified);

    let before = d.state();
    assert!(d
        .w
        .client
        .try_open_challenge(&d.challenger, &d.id, &CHALLENGE_BOND)
        .is_err());
    assert_eq!(d.state(), before);

    // A proof that the agent lied comes too late, and there is no challenge.
    let (seal, journal) = proof(&e, INPUT, OTHER_OUTPUT);
    d.assert_refused(&seal, &journal, Error::ChallengeNotFound);
}

#[test]
fn a_settled_dispute_takes_no_second_proof_and_finalize_changes_nothing() {
    for (first, second, verdict) in [
        (CLAIM, OTHER_OUTPUT, Verdict::Verified),
        (OTHER_OUTPUT, CLAIM, Verdict::Slashed),
    ] {
        let e = Env::default();
        let d = provable(&e);
        let assert_paid = || match verdict {
            Verdict::Slashed => d.assert_agent_slashed(),
            _ => d.assert_agent_verified(),
        };
        let (seal, journal) = proof(&e, INPUT, first);
        assert_eq!(d.settle(&seal, &journal), Ok(verdict));
        assert_paid();

        // The same proof again, and a valid one of the opposite outcome.
        let (other_seal, other_journal) = proof(&e, INPUT, second);
        d.assert_refused(&seal, &journal, Error::ChallengeAlreadyResolved);
        d.assert_refused(&other_seal, &other_journal, Error::ChallengeAlreadyResolved);

        // At once, and long after every deadline.
        for later in [0, 1_000_000] {
            e.ledger().set_timestamp(e.ledger().timestamp() + later);
            let before = d.state();
            assert_eq!(d.w.client.finalize(&d.id), verdict);
            assert_eq!(d.state(), before);
        }
        assert_paid();
    }
}
