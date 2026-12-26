//! `challenge_with_proof` (#507): it must end exactly where `open_challenge`
//! then `resolve_challenge_with_proof` ends, or leave no trace.

use super::mock_verifier::MockRiscZeroVerifier;
use super::proof_settlement::{proof, unchallenged, Dispute, CHALLENGE_BOND, CLAIM, IMAGE, INPUT};
use super::*;
use soroban_sdk::{testutils::Events as _, xdr::ContractEvent, Bytes};

const OTHER_OUTPUT: [u8; 32] = [4u8; 32];

fn provable(e: &Env) -> Dispute<'_> {
    let verifier = e.register(MockRiscZeroVerifier, ());
    unchallenged(e, &verifier, Some(IMAGE), INPUT, CLAIM)
}

/// Every contract event of the last call, the token's included.
fn events(e: &Env) -> std::vec::Vec<ContractEvent> {
    e.events().all().events().to_vec()
}

/// Every record and balance a challenge can change.
fn state(d: &Dispute) -> std::string::String {
    std::format!(
        "{:?} {:?} {:?}",
        d.w.client.get_submission(&d.id),
        d.w.client.get_challenge(&d.id),
        d.balances(),
    )
}

fn assert_refused(
    d: &Dispute,
    challenger: &Address,
    id: u64,
    bond: i128,
    (seal, journal): &(Bytes, Bytes),
    err: Error,
) {
    let before = (state(d), d.w.token.balance(challenger));
    let res =
        d.w.client
            .try_challenge_with_proof(challenger, &id, &bond, seal, journal);
    assert_eq!(events(&d.w.e), []);
    assert_eq!(res, Err(Ok(err)));
    assert_eq!((state(d), d.w.token.balance(challenger)), before);
}

/// Settles the same dispute both ways, each in its own fresh `Env`, where the
/// generated addresses come out the same.
fn assert_same_as_two_calls(output: [u8; 32], verdict: Verdict) {
    let e = Env::default();
    let two = provable(&e);
    let (seal, journal) = proof(&e, INPUT, output);
    two.w
        .client
        .open_challenge(&two.challenger, &two.id, &CHALLENGE_BOND);
    let mut two_events = events(&e);
    assert_eq!(two.settle(&seal, &journal), Ok(verdict));
    two_events.extend(events(&e));

    let e = Env::default();
    let one = provable(&e);
    let (seal, journal) = proof(&e, INPUT, output);
    let got = one.w.client.challenge_with_proof(
        &one.challenger,
        &one.id,
        &CHALLENGE_BOND,
        &seal,
        &journal,
    );
    let one_events = events(&e);

    assert_eq!(got, verdict);
    assert_eq!(one_events, two_events);
    assert_eq!(state(&one), state(&two));
    match verdict {
        Verdict::Slashed => one.assert_agent_slashed(),
        _ => one.assert_agent_verified(),
    }
}

#[test]
fn a_lying_agent_is_slashed_as_by_the_two_calls() {
    assert_same_as_two_calls(OTHER_OUTPUT, Verdict::Slashed);
}

#[test]
fn an_honest_agent_is_verified_as_by_the_two_calls() {
    assert_same_as_two_calls(CLAIM, Verdict::Verified);
}

#[test]
fn a_bad_proof_leaves_no_trace() {
    let e = Env::default();
    let d = provable(&e);
    let good = proof(&e, INPUT, OTHER_OUTPUT);
    let garbage = Bytes::from_array(&e, &[9u8; 32]);
    let short = good.1.slice(0..67);
    let mut version_2 = good.1.clone();
    version_2.set(3, 2);

    for (bad, err) in [
        ((garbage, good.1.clone()), Error::ProofRejected),
        (
            proof(&e, [5u8; 32], OTHER_OUTPUT),
            Error::JournalInputMismatch,
        ),
        ((good.0.clone(), short), Error::JournalMalformed),
        (
            (good.0.clone(), version_2),
            Error::JournalVersionUnsupported,
        ),
    ] {
        assert_refused(&d, &d.challenger, d.id, CHALLENGE_BOND, &bad, err);
        assert!(d.w.client.get_challenge(&d.id).is_none());
    }

    // The challenge slot and the bond are still there for the good proof.
    d.w.client
        .challenge_with_proof(&d.challenger, &d.id, &CHALLENGE_BOND, &good.0, &good.1);
    d.assert_agent_slashed();
}

#[test]
fn a_submission_without_a_program_is_refused() {
    let e = Env::default();
    let verifier = e.register(MockRiscZeroVerifier, ());
    let d = unchallenged(&e, &verifier, None, INPUT, CLAIM);
    let good = proof(&e, INPUT, OTHER_OUTPUT);
    assert_refused(
        &d,
        &d.challenger,
        d.id,
        CHALLENGE_BOND,
        &good,
        Error::NotProofEligible,
    );
}

/// With a proof that would settle it, so only the challenge can be at fault.
#[test]
fn every_refusal_of_open_challenge_still_applies() {
    let e = Env::default();
    let d = provable(&e);
    let good = proof(&e, INPUT, OTHER_OUTPUT);
    let refused = |challenger: &Address, id, bond, err| {
        assert_refused(&d, challenger, id, bond, &good, err);
    };

    refused(&d.challenger, 99, CHALLENGE_BOND, Error::SubmissionNotFound);
    fund(&d.w, &d.agent, CHALLENGE_BOND);
    refused(&d.agent, d.id, CHALLENGE_BOND, Error::AgentCannotChallenge);
    for bond in [-1, 0, CHALLENGE_BOND - 1] {
        refused(&d.challenger, d.id, bond, Error::BondTooLow);
    }

    // Somebody else's challenge is open.
    let other = Address::generate(&e);
    fund(&d.w, &other, CHALLENGE_BOND);
    d.w.client.open_challenge(&other, &d.id, &CHALLENGE_BOND);
    refused(
        &d.challenger,
        d.id,
        CHALLENGE_BOND,
        Error::ChallengeAlreadyOpen,
    );
}

#[test]
fn a_closed_window_or_a_finalized_submission_is_refused() {
    let e = Env::default();
    let d = provable(&e);
    let good = proof(&e, INPUT, OTHER_OUTPUT);
    let refused = || {
        assert_refused(
            &d,
            &d.challenger,
            d.id,
            CHALLENGE_BOND,
            &good,
            Error::ChallengeWindowClosed,
        )
    };
    e.ledger().set_timestamp(e.ledger().timestamp() + 3600);
    refused();
    d.w.client.finalize(&d.id);
    refused();
}

/// A provable submission waits for its window even when the votes agree, so a
/// proof can still contradict them (#509).
#[test]
fn a_proof_settles_a_submission_the_votes_already_decided() {
    let e = Env::default();
    let d = provable(&e);
    for _ in 0..3 {
        let rex = Address::generate(&e);
        register_rex(&d.w, &rex);
        d.w.client
            .attest_replay(&rex, &d.id, &BytesN::from_array(&e, &CLAIM), &true);
    }
    let (seal, journal) = proof(&e, INPUT, OTHER_OUTPUT);
    assert_eq!(
        d.w.client
            .challenge_with_proof(&d.challenger, &d.id, &CHALLENGE_BOND, &seal, &journal),
        Verdict::Slashed
    );
    d.assert_settled(Verdict::Slashed, Resolution::Upheld);
}

#[test]
fn the_challenger_authorizes_once_and_must() {
    let e = Env::default();
    let d = provable(&e);
    let (seal, journal) = proof(&e, INPUT, OTHER_OUTPUT);
    let call = || {
        d.w.client
            .try_challenge_with_proof(&d.challenger, &d.id, &CHALLENGE_BOND, &seal, &journal)
    };

    let before = state(&d);
    e.set_auths(&[]);
    assert!(call().is_err());
    assert_eq!(state(&d), before);

    e.mock_all_auths();
    assert_eq!(call(), Ok(Ok(Verdict::Slashed)));
    let auths = e.auths();
    assert_eq!(auths.len(), 1);
    assert_eq!(auths[0].0, d.challenger);
}
