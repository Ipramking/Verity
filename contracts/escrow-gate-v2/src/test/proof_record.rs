//! `get_proof` and `ChallengeProven` (#500): what a proof established is stored
//! and published when it settles a challenge, and never otherwise.

use super::mock_verifier::MockRiscZeroVerifier;
use super::proof_settlement::{dispute, proof, Dispute, CLAIM, IMAGE, INPUT};
use super::*;
use crate::events::{BondSettled, ChallengeProven, ChallengeResolved, Finalized};
use crate::ProofRecord;
use soroban_sdk::{testutils::Events as _, xdr::ContractEvent, Bytes, Event as _};
use std::vec::Vec;

const OTHER_OUTPUT: [u8; 32] = [4u8; 32];

/// The gate's own events from the last call, in order.
fn gate_events(d: &Dispute) -> Vec<ContractEvent> {
    let all = d.w.e.events().all();
    all.filter_by_contract(&d.w.client.address)
        .events()
        .to_vec()
}

#[test]
fn a_settling_proof_is_recorded_and_published_before_the_verdict() {
    for (output, verdict, resolution, upheld, paid) in [
        (
            CLAIM,
            Verdict::Verified,
            Resolution::Rejected,
            false,
            [100 * XLM, 0, 0],
        ),
        (
            OTHER_OUTPUT,
            Verdict::Slashed,
            Resolution::Upheld,
            true,
            [0, 60 * XLM, 40 * XLM],
        ),
    ] {
        let e = Env::default();
        let verifier = e.register(MockRiscZeroVerifier, ());
        let d = dispute(&e, &verifier, Some(IMAGE), INPUT, CLAIM);
        assert_eq!(d.w.client.get_proof(&d.id), None);
        e.ledger().set_timestamp(e.ledger().timestamp() + 60);

        let (seal, journal) = proof(&e, INPUT, output);
        assert_eq!(d.settle(&seal, &journal), Ok(verdict));
        // Before any other call: the host keeps only the last call's events.
        let events = gate_events(&d);

        let record = ProofRecord {
            image_id: BytesN::from_array(&e, &IMAGE),
            journal_digest: e.crypto().sha256(&journal).to_bytes(),
            proven_output_hash: BytesN::from_array(&e, &output),
            claimed_output_hash: BytesN::from_array(&e, &CLAIM),
            verifier,
            upheld,
            verified_at: e.ledger().timestamp(),
        };
        assert_eq!(d.w.client.get_proof(&d.id), Some(record.clone()));

        let gate = &d.w.client.address;
        let submission_id = d.id;
        let [to_agent, to_challenger, to_treasury] = paid;
        let expected = [
            ChallengeProven {
                submission_id,
                image_id: record.image_id,
                journal_digest: record.journal_digest,
                proven_output_hash: record.proven_output_hash,
                claimed_output_hash: record.claimed_output_hash,
                upheld,
            }
            .to_xdr(&e, gate),
            ChallengeResolved {
                submission_id,
                resolution,
                method: ResolutionMethod::ZkProof,
            }
            .to_xdr(&e, gate),
            Finalized {
                submission_id,
                verdict,
            }
            .to_xdr(&e, gate),
            BondSettled {
                submission_id,
                to_agent,
                to_challenger,
                to_treasury,
            }
            .to_xdr(&e, gate),
        ];
        assert_eq!(events, expected);
    }
}

#[test]
fn a_refused_proof_leaves_no_record_and_no_event() {
    let e = Env::default();
    let verifier = e.register(MockRiscZeroVerifier, ());
    let d = dispute(&e, &verifier, Some(IMAGE), INPUT, CLAIM);
    let (seal, journal) = proof(&e, INPUT, OTHER_OUTPUT);
    let (other_seal, other_input) = proof(&e, [5u8; 32], OTHER_OUTPUT);
    for (seal, journal, err) in [
        (&Bytes::new(&e), &journal, Error::ProofRejected),
        (&seal, &journal.slice(0..67), Error::JournalMalformed),
        (&other_seal, &other_input, Error::JournalInputMismatch),
    ] {
        assert_eq!(d.settle(seal, journal), Err(err));
        assert_eq!(gate_events(&d), []);
        assert_eq!(d.w.client.get_proof(&d.id), None);
    }
}

#[test]
fn a_challenge_settled_by_votes_has_no_proof() {
    let e = Env::default();
    let w = setup(&e);
    let id = submit_default(&w, &Address::generate(&e));
    let challenger = Address::generate(&e);
    fund(&w, &challenger, 50 * XLM);
    w.client.open_challenge(&challenger, &id, &(50 * XLM));
    for _ in 0..3 {
        let rex = Address::generate(&e);
        register_rex(&w, &rex);
        w.client
            .attest_replay(&rex, &id, &BytesN::from_array(&e, &[9u8; 32]), &false);
    }
    w.client
        .resolve_challenge(&id, &ResolutionMethod::ReexecutionConsensus);
    assert_eq!(w.client.get_proof(&id), None);
    assert_eq!(w.client.get_proof(&99), None);
}
