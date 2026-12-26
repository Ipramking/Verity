//! On a provable submission a consensus waits for a proof, and a proof overrules
//! it (#509). `without_a_program` holds v1's tests for the rules that change,
//! run on submissions that committed no program, where nothing may change.

use super::mock_verifier::MockRiscZeroVerifier;
use super::proof_settlement::{
    dispute, proof, unchallenged, Dispute, CHALLENGE_BOND, CLAIM, IMAGE, INPUT,
};
use super::*;

const OTHER_OUTPUT: [u8; 32] = [9u8; 32];
/// The window of every submission here but the worst case's.
const WINDOW: u64 = 3600;

fn provable(e: &Env) -> Dispute<'_> {
    let verifier = e.register(MockRiscZeroVerifier, ());
    unchallenged(e, &verifier, Some(IMAGE), INPUT, CLAIM)
}

fn provable_dispute(e: &Env) -> Dispute<'_> {
    let verifier = e.register(MockRiscZeroVerifier, ());
    dispute(e, &verifier, Some(IMAGE), INPUT, CLAIM)
}

fn advance(e: &Env, secs: u64) {
    e.ledger().set_timestamp(e.ledger().timestamp() + secs);
}

/// Registers `count` re-executors and has each cast the given vote on `id`.
fn cast_votes(w: &World, id: u64, count: usize, matched: bool) {
    let hash = BytesN::from_array(&w.e, if matched { &CLAIM } else { &OTHER_OUTPUT });
    for _ in 0..count {
        let rex = Address::generate(&w.e);
        register_rex(w, &rex);
        w.client.attest_replay(&rex, &id, &hash, &matched);
    }
}

fn resolve_by_consensus(d: &Dispute) -> Result<Verdict, Error> {
    match d
        .w
        .client
        .try_resolve_challenge(&d.id, &ResolutionMethod::ReexecutionConsensus)
    {
        Ok(Ok(verdict)) => Ok(verdict),
        Err(Ok(err)) => Err(err),
        other => panic!("unexpected result: {other:?}"),
    }
}

/// What the agent, the challenger and the treasury hold.
fn paid(d: &Dispute) -> [i128; 3] {
    let [agent, challenger, treasury, _] = d.balances();
    [agent, challenger, treasury]
}

#[test]
fn a_consensus_waits_for_the_window_then_settles() {
    for (matched, verdict, end) in [
        (true, Verdict::Verified, [50 * XLM, 50 * XLM, 0]),
        (false, Verdict::Slashed, [0, 50 * XLM, 50 * XLM]),
    ] {
        let e = Env::default();
        let d = provable(&e);
        cast_votes(&d.w, d.id, 3, matched);

        assert_eq!(d.w.client.finalize(&d.id), Verdict::Pending);
        advance(&e, WINDOW - 1);
        assert_eq!(d.w.client.finalize(&d.id), Verdict::Pending);
        assert!(!d.w.client.get_submission(&d.id).unwrap().finalized);

        advance(&e, 1);
        assert_eq!(d.w.client.finalize(&d.id), verdict);
        assert_eq!(
            d.w.client.get_submission(&d.id).unwrap().resolution_method,
            ResolutionMethod::ReexecutionConsensus
        );
        assert_eq!(paid(&d), end);
    }
}

#[test]
fn an_unvoted_submission_still_defaults_to_verified() {
    let e = Env::default();
    let d = provable(&e);
    advance(&e, WINDOW);
    assert_eq!(d.w.client.finalize(&d.id), Verdict::Verified);
    assert_eq!(
        d.w.client.get_submission(&d.id).unwrap().resolution_method,
        ResolutionMethod::WindowElapsed
    );
}

#[test]
fn a_proof_overrules_a_majority_either_way() {
    for (majority_matched, output, verdict, resolution, end) in [
        (
            true,
            OTHER_OUTPUT,
            Verdict::Slashed,
            Resolution::Upheld,
            [0, 60 * XLM, 40 * XLM],
        ),
        (
            false,
            CLAIM,
            Verdict::Verified,
            Resolution::Rejected,
            [100 * XLM, 0, 0],
        ),
    ] {
        let e = Env::default();
        let d = provable(&e);
        cast_votes(&d.w, d.id, 3, majority_matched);
        d.w.client
            .open_challenge(&d.challenger, &d.id, &CHALLENGE_BOND);

        let (seal, journal) = proof(&e, INPUT, output);
        assert_eq!(d.settle(&seal, &journal), Ok(verdict));
        d.assert_settled(verdict, resolution);
        assert_eq!(paid(&d), end);
    }
}

#[test]
fn consensus_cannot_resolve_a_challenge_during_the_proof_period() {
    let e = Env::default();
    let d = provable(&e);
    // The period runs from the challenge, not from the submission.
    advance(&e, WINDOW - 1);
    d.w.client
        .open_challenge(&d.challenger, &d.id, &CHALLENGE_BOND);
    cast_votes(&d.w, d.id, 3, false);

    for wait in [0, WINDOW - 1] {
        advance(&e, wait);
        assert_eq!(resolve_by_consensus(&d), Err(Error::ProofPeriodOpen));
        assert_eq!(d.w.client.finalize(&d.id), Verdict::Pending);
        assert_eq!(
            d.w.client.get_challenge(&d.id).unwrap().resolution,
            Resolution::None
        );
    }

    advance(&e, 1);
    assert_eq!(resolve_by_consensus(&d), Ok(Verdict::Slashed));
    let chal = d.w.client.get_challenge(&d.id).unwrap();
    assert_eq!(chal.resolution, Resolution::Upheld);
    assert_eq!(
        chal.resolution_method,
        ResolutionMethod::ReexecutionConsensus
    );
    assert_eq!(paid(&d), [0, 60 * XLM, 40 * XLM]);
}

#[test]
fn a_proof_is_accepted_during_the_period_and_until_the_votes_settle_it() {
    for wait in [0, WINDOW - 1, WINDOW, 10 * WINDOW] {
        let e = Env::default();
        let d = provable_dispute(&e);
        cast_votes(&d.w, d.id, 3, true);
        advance(&e, wait);
        let (seal, journal) = proof(&e, INPUT, OTHER_OUTPUT);
        assert_eq!(
            d.settle(&seal, &journal),
            Ok(Verdict::Slashed),
            "after {wait} s"
        );
    }
}

#[test]
fn other_methods_are_refused_as_before_during_the_period() {
    let e = Env::default();
    let d = provable_dispute(&e);
    for method in [ResolutionMethod::ZkProof, ResolutionMethod::WindowElapsed] {
        assert_eq!(
            d.w.client.try_resolve_challenge(&d.id, &method),
            Err(Ok(Error::InvalidResolutionMethod))
        );
    }
}

#[test]
fn an_unresolved_challenge_expires_with_the_period_and_returns_both_bonds() {
    let e = Env::default();
    let d = provable_dispute(&e);
    cast_votes(&d.w, d.id, 2, false); // below the quorum of three

    advance(&e, WINDOW - 1);
    assert_eq!(d.w.client.finalize(&d.id), Verdict::Pending);
    advance(&e, 1);
    assert_eq!(resolve_by_consensus(&d), Err(Error::InsufficientConsensus));
    assert_eq!(d.w.client.finalize(&d.id), Verdict::ExpiredUnverified);
    assert_eq!(paid(&d), [50 * XLM, 50 * XLM, 0]);
}

/// The crate doc's worst case, with the longest window: it can be settled before
/// 2W is up, so a marketplace poster cannot take the bounty back first.
#[test]
fn the_longest_dispute_ends_inside_the_refund_grace_and_the_ttl() {
    let e = Env::default();
    let max = crate::MAX_WINDOW_S;
    let w = setup_with(
        &e,
        ConfigRecord {
            window_tier_small_s: max,
            window_tier_large_s: max,
            ..default_config()
        },
    );
    let image = BytesN::from_array(&e, &IMAGE);
    w.client
        .register_task_program(&w.admin, &image, &soroban_sdk::symbol_short!("guest"));
    let mkt_id = e.register(ExampleMarketplaceEscrow, (w.client.address.clone(),));
    let mkt = ExampleMarketplaceEscrowClient::new(&e, &mkt_id);
    let [poster, agent, challenger] = [(); 3].map(|_| Address::generate(&e));
    fund(&w, &poster, 1000 * XLM);
    fund(&w, &agent, 50 * XLM);
    fund(&w, &challenger, 50 * XLM);

    // Submitted in the last second before the escrow's deadline.
    let submitted = e.ledger().timestamp();
    let escrow = mkt.create_escrow(
        &poster,
        &agent,
        &w.token.address,
        &(1000 * XLM),
        &(1000 * XLM),
        &None,
        &(submitted + 1),
    );
    let id = w.client.submit(
        &agent,
        &mkt.escrow_ref(&escrow),
        &(1000 * XLM),
        &TaskType::Deterministic,
        &BytesN::from_array(&e, &INPUT),
        &BytesN::from_array(&e, &CLAIM),
        &(50 * XLM),
        &Some(image),
    );
    cast_votes(&w, id, 3, true);

    // Challenged in the last second of the window.
    advance(&e, max - 1);
    w.client.open_challenge(&challenger, &id, &(50 * XLM));
    advance(&e, max - 1);
    assert_eq!(
        w.client
            .try_resolve_challenge(&id, &ResolutionMethod::ReexecutionConsensus),
        Err(Ok(Error::ProofPeriodOpen))
    );
    advance(&e, 1);
    let lifetime = e.ledger().timestamp() - submitted;
    assert_eq!(lifetime, 2 * max - 1);
    assert!(lifetime < crate::storage::BUMP_TO as u64 * 5);

    assert_eq!(
        mkt.try_refund_expired(&escrow),
        Err(Ok(Error::DeadlineNotElapsed))
    );
    assert_eq!(
        w.client
            .resolve_challenge(&id, &ResolutionMethod::ReexecutionConsensus),
        Verdict::Verified
    );
    mkt.release(&escrow, &id);
    // Both bonds and the bounty.
    assert_eq!(w.token.balance(&agent), 1100 * XLM);
}

/// v1's own tests (`contracts/escrow-gate/src/test.rs`), unchanged. `submit_default`
/// commits no program. test.rs already has v1's two early-consensus tests.
mod without_a_program {
    use super::*;

    #[test]
    fn a_challenge_is_refused_once_a_mismatch_supermajority_decides_the_submission() {
        let e = Env::default();
        let w = setup(&e); // quorum 3, 66% supermajority, 20% of a slash to a challenger
        let agent = Address::generate(&e);
        let id = submit_default(&w, &agent);
        cast_votes(&w, id, 3, false);

        // The answer is already on-chain: a challenge now would risk nothing and
        // collect a share of the slash.
        let challenger = Address::generate(&e);
        fund(&w, &challenger, 1000 * XLM);
        let held = w.token.balance(&w.client.address);
        assert_eq!(
            w.client.try_open_challenge(&challenger, &id, &(50 * XLM)),
            Err(Ok(Error::ConsensusAlreadyReached))
        );
        assert_eq!(w.token.balance(&challenger), 1000 * XLM);
        assert_eq!(w.token.balance(&w.client.address), held);
        assert!(w.client.get_challenge(&id).is_none());

        // finalize() settles it as it stands, and the whole forfeited bond goes
        // to the treasury: there is no challenger to pay a share to.
        let admin_before = w.token.balance(&w.admin);
        assert_eq!(w.client.finalize(&id), Verdict::Slashed);
        assert_eq!(w.token.balance(&w.admin), admin_before + 50 * XLM);
        assert_eq!(w.token.balance(&challenger), 1000 * XLM);
    }

    #[test]
    fn a_challenge_is_refused_once_a_match_supermajority_decides_the_submission() {
        let e = Env::default();
        let w = setup(&e);
        let agent = Address::generate(&e);
        let id = submit_default(&w, &agent);
        cast_votes(&w, id, 3, true);

        let challenger = Address::generate(&e);
        fund(&w, &challenger, 1000 * XLM);
        assert_eq!(
            w.client.try_open_challenge(&challenger, &id, &(50 * XLM)),
            Err(Ok(Error::ConsensusAlreadyReached))
        );
        assert_eq!(w.token.balance(&challenger), 1000 * XLM);
        assert!(w.client.get_challenge(&id).is_none());

        assert_eq!(w.client.finalize(&id), Verdict::Verified);
        assert_eq!(w.token.balance(&agent), 1000 * XLM);
    }

    #[test]
    fn a_challenge_is_still_accepted_while_the_votes_decide_nothing() {
        // Below the quorum of three, whichever way the votes point.
        for (matches, mismatches) in [(0, 1), (0, 2), (1, 0), (2, 0), (1, 1)] {
            let e = Env::default();
            let w = setup(&e);
            let agent = Address::generate(&e);
            let id = submit_default(&w, &agent);
            cast_votes(&w, id, matches, true);
            cast_votes(&w, id, mismatches, false);

            let challenger = Address::generate(&e);
            fund(&w, &challenger, 1000 * XLM);
            w.client.open_challenge(&challenger, &id, &(50 * XLM));
            assert_eq!(
                w.client.get_challenge(&id).unwrap().challenger,
                challenger,
                "{matches} match, {mismatches} mismatch"
            );
        }

        // A quorum, but split evenly: no side has 66% of the bonded weight.
        let e = Env::default();
        let w = setup(&e);
        let agent = Address::generate(&e);
        let id = submit_default(&w, &agent);
        cast_votes(&w, id, 2, true);
        cast_votes(&w, id, 2, false);
        let challenger = Address::generate(&e);
        fund(&w, &challenger, 1000 * XLM);
        w.client.open_challenge(&challenger, &id, &(50 * XLM));
        assert_eq!(w.token.balance(&challenger), 950 * XLM);
        assert_eq!(w.client.get_challenge(&id).unwrap().bond, 50 * XLM);
    }

    #[test]
    fn votes_cast_after_a_challenge_is_opened_can_still_decide_it() {
        // The consensus check is made when the challenge is opened, not after:
        // resolve_challenge depends on the votes that follow.
        let e = Env::default();
        let w = setup(&e);
        let agent = Address::generate(&e);
        let id = submit_default(&w, &agent);
        cast_votes(&w, id, 2, false);

        let challenger = Address::generate(&e);
        fund(&w, &challenger, 1000 * XLM);
        w.client.open_challenge(&challenger, &id, &(50 * XLM));

        // The third mismatch vote completes the supermajority.
        cast_votes(&w, id, 1, false);
        assert_eq!(
            w.client
                .resolve_challenge(&id, &ResolutionMethod::ReexecutionConsensus),
            Verdict::Slashed
        );
        // This challenger took the risk before the outcome was known, and is paid.
        assert_eq!(w.token.balance(&challenger), 1000 * XLM + 10 * XLM);
        assert_eq!(
            w.client.get_challenge(&id).unwrap().resolution,
            Resolution::Upheld
        );
    }

    #[test]
    fn challenge_with_consensus_cannot_be_expired_around() {
        let e = Env::default();
        let w = setup(&e);
        let agent = Address::generate(&e);
        let id = submit_default(&w, &agent);

        let challenger = Address::generate(&e);
        fund(&w, &challenger, 1000 * XLM);
        w.client.open_challenge(&challenger, &id, &(50 * XLM));

        for _ in 0..3 {
            let r = Address::generate(&e);
            register_rex(&w, &r);
            w.client
                .attest_replay(&r, &id, &BytesN::from_array(&e, &[9u8; 32]), &false);
        }

        // A mismatch consensus exists. Waiting out the window must not let the
        // agent escape the slash via the expiry path — only resolve_challenge()
        // may settle it.
        e.ledger().with_mut(|l| l.timestamp += 10 * 3600);
        assert_eq!(w.client.finalize(&id), Verdict::Pending);
        assert_eq!(
            w.client
                .resolve_challenge(&id, &ResolutionMethod::ReexecutionConsensus),
            Verdict::Slashed
        );
    }
}
