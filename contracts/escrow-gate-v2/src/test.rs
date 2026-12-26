#![cfg(test)]
// A focused set of EscrowGate v1's tests, run against v2 to show the copy
// behaves exactly like v1. The full v1 suite stays in contracts/escrow-gate.

use crate::{EscrowGateV2, EscrowGateV2Client, RISC0_GROTH16};
use example_marketplace_escrow::{ExampleMarketplaceEscrow, ExampleMarketplaceEscrowClient};
use soroban_sdk::{
    testutils::{Address as _, Ledger as _},
    token, Address, BytesN, Env,
};
use verity_common::{ConfigRecord, Error, Resolution, ResolutionMethod, TaskType, Verdict};
use zk_verifier_registry::{ZkVerifierRegistry, ZkVerifierRegistryClient};

/// Opening and proving a challenge in one call (#507).
mod challenge_with_proof;
/// What each way of settling costs on chain (#504).
mod cost_report;
/// A stand-in RISC Zero verifier with the real interface (#490).
pub(crate) mod mock_verifier;
/// Every way a dispute proof can be right or wrong (#501).
mod proof_disputes;
/// A vote cannot shut the door on a proof (#509).
mod proof_period;
/// What is kept and published about a proof that settled a challenge (#500).
mod proof_record;
/// Settling a challenge with a proof (#508).
mod proof_settlement;
/// Every token is accounted for, whatever the order of votes and proofs (#515).
mod proptest_lifecycle;
/// The verdict follows the proven output hash, whatever the hashes (#506).
mod proptest_proof;
/// The same, with the real verifier wasm and real proofs (#510).
mod real_proof;

const STROOP: i128 = 1;
const XLM: i128 = 10_000_000 * STROOP;

fn default_config() -> ConfigRecord {
    ConfigRecord {
        min_stake_floor: 500 * XLM,
        quorum_min_reexecutors: 3,
        quorum_supermajority_bps: 6600,
        agent_bond_min_bps: 500,
        challenger_bond_min_bps: 500,
        window_tier_small_ceiling: 100_000 * XLM,
        window_tier_small_s: 3600,
        window_tier_large_s: 86_400,
        slash_split_challenger_bps: 2000,
        reexecutor_slash_bps: 1000,
        voter_reward_bps: 0,
        reexecutor_allowlist: false,
    }
}

struct World<'a> {
    e: Env,
    client: EscrowGateV2Client<'a>,
    admin: Address,
    token: token::Client<'a>,
    token_admin: token::StellarAssetClient<'a>,
    /// The real ZkVerifierRegistry, with `verifier` registered as `risc0_g16`.
    registry: ZkVerifierRegistryClient<'a>,
    verifier: Address,
}

fn setup(e: &Env) -> World<'_> {
    setup_with(e, default_config())
}

fn setup_with(e: &Env, config: ConfigRecord) -> World<'_> {
    e.mock_all_auths();
    let admin = Address::generate(e);
    let sac = e.register_stellar_asset_contract_v2(admin.clone());
    let token = token::Client::new(e, &sac.address());
    let token_admin = token::StellarAssetClient::new(e, &sac.address());

    let registry_id = e.register(ZkVerifierRegistry, (admin.clone(),));
    let registry = ZkVerifierRegistryClient::new(e, &registry_id);
    let verifier = Address::generate(e);
    registry.register_verifier(&admin, &RISC0_GROTH16, &verifier);

    let id = e.register(
        EscrowGateV2,
        (admin.clone(), sac.address(), config, registry_id),
    );
    let client = EscrowGateV2Client::new(e, &id);

    World {
        e: e.clone(),
        client,
        admin,
        token,
        token_admin,
        registry,
        verifier,
    }
}

fn fund(w: &World, who: &Address, amount: i128) {
    w.token_admin.mint(who, &amount);
}

fn submit_default(w: &World, agent: &Address) -> u64 {
    fund(w, agent, 1000 * XLM);
    w.client.submit(
        agent,
        &BytesN::from_array(&w.e, &[1u8; 32]),
        &(1000 * XLM),
        &TaskType::Deterministic,
        &BytesN::from_array(&w.e, &[2u8; 32]),
        &BytesN::from_array(&w.e, &[3u8; 32]),
        &(50 * XLM), // 5% of escrow_value, exactly the min bond
        &None,
    )
}

fn register_rex(w: &World, rex: &Address) {
    fund(w, rex, 2000 * XLM);
    w.client.register_reexecutor(rex, &(600 * XLM));
}

#[test]
fn get_bond_asset_returns_the_token_the_gate_was_deployed_with() {
    let e = Env::default();
    let w = setup(&e);
    assert_eq!(w.client.get_bond_asset(), Some(w.token.address.clone()));

    // A second gate, deployed with another token, reports its own.
    let other = e.register_stellar_asset_contract_v2(w.admin.clone());
    let id = e.register(
        EscrowGateV2,
        (
            w.admin.clone(),
            other.address(),
            default_config(),
            w.registry.address.clone(),
        ),
    );
    let second = EscrowGateV2Client::new(&e, &id);
    assert_eq!(second.get_bond_asset(), Some(other.address()));
    assert_ne!(second.get_bond_asset(), w.client.get_bond_asset());
}

#[test]
fn submit_transfers_bond_and_creates_pending_submission() {
    let e = Env::default();
    let w = setup(&e);
    let agent = Address::generate(&e);
    let id = submit_default(&w, &agent);

    assert_eq!(w.token.balance(&agent), 950 * XLM);
    assert_eq!(w.token.balance(&w.client.address), 50 * XLM);

    let sub = w.client.get_submission(&id).unwrap();
    assert_eq!(sub.verdict, Verdict::Pending);
    assert!(!sub.finalized);
}

#[test]
fn submit_rejects_bond_below_minimum() {
    let e = Env::default();
    let w = setup(&e);
    let agent = Address::generate(&e);
    fund(&w, &agent, 1000 * XLM);

    let res = w.client.try_submit(
        &agent,
        &BytesN::from_array(&e, &[1u8; 32]),
        &(1000 * XLM),
        &TaskType::Deterministic,
        &BytesN::from_array(&e, &[2u8; 32]),
        &BytesN::from_array(&e, &[3u8; 32]),
        &(10 * XLM), // below the 5% = 50 XLM floor
        &None,
    );
    assert!(matches!(res, Err(Ok(Error::BondTooLow))));
}

#[test]
fn early_consensus_match_supermajority_allows_finalize_before_window() {
    let e = Env::default();
    let w = setup(&e);
    let agent = Address::generate(&e);
    let id = submit_default(&w, &agent);

    let rex1 = Address::generate(&e);
    let rex2 = Address::generate(&e);
    let rex3 = Address::generate(&e);
    for r in [&rex1, &rex2, &rex3] {
        register_rex(&w, r);
        w.client
            .attest_replay(r, &id, &BytesN::from_array(&e, &[3u8; 32]), &true);
    }

    // Window is 24h (escrow_value 1000 XLM >= 100,000 XLM ceiling? no —
    // 1000 XLM < 100_000 XLM ceiling, so this is actually the 1h tier).
    // Regardless, finalize succeeds immediately because 3/3 unanimous match
    // votes clears the quorum (3) and supermajority (66%) with zero elapsed
    // time — this IS invariant 1's early path.
    let verdict = w.client.finalize(&id);
    assert_eq!(verdict, Verdict::Verified);
    assert_eq!(w.token.balance(&agent), 1000 * XLM); // bond returned in full
}

#[test]
fn mismatch_supermajority_slashes_agent_bond_without_a_challenge() {
    let e = Env::default();
    let w = setup(&e);
    let agent = Address::generate(&e);
    let id = submit_default(&w, &agent);

    let rex1 = Address::generate(&e);
    let rex2 = Address::generate(&e);
    let rex3 = Address::generate(&e);
    for r in [&rex1, &rex2, &rex3] {
        register_rex(&w, r);
        w.client
            .attest_replay(r, &id, &BytesN::from_array(&e, &[9u8; 32]), &false);
    }

    let verdict = w.client.finalize(&id);
    assert_eq!(verdict, Verdict::Slashed);
    // Agent never gets the bond back; no challenger exists so it routes to admin.
    assert_eq!(w.token.balance(&agent), 950 * XLM);
    assert_eq!(w.token.balance(&w.admin), 50 * XLM);
}

#[test]
fn window_elapsed_with_no_consensus_and_no_challenge_defaults_verified() {
    let e = Env::default();
    let w = setup(&e);
    let agent = Address::generate(&e);
    let id = submit_default(&w, &agent);

    // One lone match vote: quorum of 3 never reached, so no early consensus.
    let rex1 = Address::generate(&e);
    register_rex(&w, &rex1);
    w.client
        .attest_replay(&rex1, &id, &BytesN::from_array(&e, &[3u8; 32]), &true);

    e.ledger().set_timestamp(e.ledger().timestamp() + 3601); // past the 1h window
    let verdict = w.client.finalize(&id);
    assert_eq!(verdict, Verdict::Verified);
    assert_eq!(w.token.balance(&agent), 1000 * XLM);

    // Nobody replayed this to quorum, and the record must say so.
    let sub = w.client.get_submission(&id).unwrap();
    assert_eq!(sub.resolution_method, ResolutionMethod::WindowElapsed);
    // A default verdict proves nobody wrong.
    assert_eq!(w.client.try_slash(&rex1, &id), Err(Ok(Error::NotSlashable)));
}

#[test]
fn finalize_is_idempotent_zero_extra_writes_or_transfers() {
    let e = Env::default();
    let w = setup(&e);
    let agent = Address::generate(&e);
    let id = submit_default(&w, &agent);

    e.ledger().set_timestamp(e.ledger().timestamp() + 3601);
    let v1 = w.client.finalize(&id);
    let bal_after_first = w.token.balance(&agent);

    let v2 = w.client.finalize(&id);
    let v3 = w.client.finalize(&id);
    assert_eq!(v1, v2);
    assert_eq!(v2, v3);
    assert_eq!(w.token.balance(&agent), bal_after_first); // no double payout
}

#[test]
fn resolve_challenge_rejects_the_zk_proof_method() {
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

    // resolve_challenge carries no proof, so there is nothing a ZK path could
    // check. It must refuse rather than take anyone's word for one — and
    // leave the challenge exactly as it was.
    assert_eq!(
        w.client
            .try_resolve_challenge(&id, &ResolutionMethod::ZkProof),
        Err(Ok(Error::InvalidResolutionMethod))
    );
    assert_eq!(
        w.client
            .try_resolve_challenge(&id, &ResolutionMethod::WindowElapsed),
        Err(Ok(Error::InvalidResolutionMethod))
    );
    let chal = w.client.get_challenge(&id).unwrap();
    assert_eq!(chal.resolution, Resolution::None);
    assert!(!w.client.get_submission(&id).unwrap().finalized);

    // The real path still works afterwards.
    assert_eq!(
        w.client
            .resolve_challenge(&id, &ResolutionMethod::ReexecutionConsensus),
        Verdict::Slashed
    );
}

#[test]
fn challenge_upheld_slashes_agent_bond_and_pays_challenger() {
    let e = Env::default();
    let w = setup(&e);
    let agent = Address::generate(&e);
    let id = submit_default(&w, &agent);

    let challenger = Address::generate(&e);
    fund(&w, &challenger, 1000 * XLM);
    w.client.open_challenge(&challenger, &id, &(50 * XLM));

    let rex1 = Address::generate(&e);
    let rex2 = Address::generate(&e);
    let rex3 = Address::generate(&e);
    for r in [&rex1, &rex2, &rex3] {
        register_rex(&w, r);
        w.client
            .attest_replay(r, &id, &BytesN::from_array(&e, &[9u8; 32]), &false);
    }

    let verdict = w
        .client
        .resolve_challenge(&id, &ResolutionMethod::ReexecutionConsensus);
    assert_eq!(verdict, Verdict::Slashed);

    // The prevailing challenger gets their own 50 XLM bond back plus 20% of
    // the 50 XLM forfeited agent bond (10 XLM); the other 40 XLM goes to the
    // treasury. Nothing is left in the contract for this submission.
    assert_eq!(w.token.balance(&challenger), 1000 * XLM + 10 * XLM);
    assert_eq!(w.token.balance(&w.admin), 40 * XLM);
    assert_eq!(w.token.balance(&agent), 950 * XLM);
    assert_eq!(w.token.balance(&w.client.address), 3 * 600 * XLM); // only re-executor stake remains
}

#[test]
fn challenge_rejected_verifies_agent() {
    let e = Env::default();
    let w = setup(&e);
    let agent = Address::generate(&e);
    let id = submit_default(&w, &agent);

    let challenger = Address::generate(&e);
    fund(&w, &challenger, 1000 * XLM);
    w.client.open_challenge(&challenger, &id, &(50 * XLM));

    let rex1 = Address::generate(&e);
    let rex2 = Address::generate(&e);
    let rex3 = Address::generate(&e);
    for r in [&rex1, &rex2, &rex3] {
        register_rex(&w, r);
        w.client
            .attest_replay(r, &id, &BytesN::from_array(&e, &[3u8; 32]), &true);
    }

    let verdict = w
        .client
        .resolve_challenge(&id, &ResolutionMethod::ReexecutionConsensus);
    assert_eq!(verdict, Verdict::Verified);
    // The agent gets their bond back plus the losing challenger's forfeited
    // 50 XLM bond; the challenger is out exactly that bond.
    assert_eq!(w.token.balance(&agent), 1000 * XLM + 50 * XLM);
    assert_eq!(w.token.balance(&challenger), 950 * XLM);
    assert_eq!(w.token.balance(&w.client.address), 3 * 600 * XLM);
}

#[test]
fn unresolvable_challenge_expires_and_returns_both_bonds() {
    let e = Env::default();
    let w = setup(&e);
    let agent = Address::generate(&e);
    let id = submit_default(&w, &agent);

    let challenger = Address::generate(&e);
    fund(&w, &challenger, 1000 * XLM);
    w.client.open_challenge(&challenger, &id, &(50 * XLM));

    // One lone vote: below quorum, so no consensus can ever form.
    let rex = Address::generate(&e);
    register_rex(&w, &rex);
    w.client
        .attest_replay(&rex, &id, &BytesN::from_array(&e, &[3u8; 32]), &true);

    // Still inside the post-challenge window: nothing may move yet.
    e.ledger().with_mut(|l| l.timestamp += 3599);
    assert_eq!(w.client.finalize(&id), Verdict::Pending);
    assert_eq!(w.token.balance(&agent), 950 * XLM);
    assert_eq!(
        w.client.get_challenge(&id).unwrap().resolution,
        Resolution::None
    );

    e.ledger().with_mut(|l| l.timestamp += 1);
    assert_eq!(w.client.finalize(&id), Verdict::ExpiredUnverified);
    assert_eq!(w.token.balance(&agent), 1000 * XLM);
    assert_eq!(w.token.balance(&challenger), 1000 * XLM);
    assert_eq!(w.token.balance(&w.client.address), 600 * XLM);
    // The challenge record says how it ended, instead of looking open forever.
    let closed = w.client.get_challenge(&id).unwrap();
    assert_eq!(closed.resolution, Resolution::Expired);
    assert_eq!(closed.resolution_method, ResolutionMethod::WindowElapsed);

    // Terminal and idempotent like every other verdict; nobody is slashable.
    assert_eq!(w.client.finalize(&id), Verdict::ExpiredUnverified);
    assert_eq!(
        w.client.get_submission(&id).unwrap().resolution_method,
        ResolutionMethod::WindowElapsed
    );
    assert_eq!(w.client.try_slash(&rex, &id), Err(Ok(Error::NotSlashable)));
}

// ---- a marketplace written for v1 works against v2 unchanged ----

#[test]
fn example_marketplace_releases_a_verified_escrow_against_v2() {
    let e = Env::default();
    let w = setup(&e);
    let mkt_id = e.register(ExampleMarketplaceEscrow, (w.client.address.clone(),));
    let mkt = ExampleMarketplaceEscrowClient::new(&e, &mkt_id);

    let poster = Address::generate(&e);
    let agent = Address::generate(&e);
    fund(&w, &poster, 1000 * XLM);
    fund(&w, &agent, 1000 * XLM);
    let escrow_id = mkt.create_escrow(
        &poster,
        &agent,
        &w.token.address,
        &(1000 * XLM),
        &(1000 * XLM),
        &None,
        &(e.ledger().timestamp() + 86_400),
    );
    let submission_id = w.client.submit(
        &agent,
        &mkt.escrow_ref(&escrow_id),
        &(1000 * XLM),
        &TaskType::Deterministic,
        &BytesN::from_array(&e, &[2u8; 32]),
        &BytesN::from_array(&e, &[3u8; 32]),
        &(50 * XLM),
        &None,
    );

    // Gated on v2's finalize(): nothing is paid before the window elapses.
    assert!(mkt.try_release(&escrow_id, &submission_id).is_err());
    assert_eq!(w.token.balance(&agent), 950 * XLM);

    e.ledger().set_timestamp(e.ledger().timestamp() + 3601);
    mkt.release(&escrow_id, &submission_id);

    // The marketplace decoded v2's SubmissionRecord as Verified: the agent
    // gets its returned bond and the bounty, and the escrow is spent.
    let sub = w.client.get_submission(&submission_id).unwrap();
    assert_eq!(sub.verdict, Verdict::Verified);
    assert_eq!(w.token.balance(&agent), 950 * XLM + 50 * XLM + 1000 * XLM);
    assert_eq!(w.token.balance(&mkt_id), 0);
    assert!(mkt.get_escrow(&escrow_id).unwrap().released);
}

// ── The proof verifier, frozen at submit (#499) ─────────────────────────────

mod proof_verifier {
    use super::*;

    const ESCROW: i128 = 1000 * XLM;
    const BOND: i128 = 50 * XLM;

    fn submit_on(
        client: &EscrowGateV2Client<'_>,
        e: &Env,
        agent: &Address,
        image_id: Option<BytesN<32>>,
    ) -> Result<u64, Error> {
        match client.try_submit(
            agent,
            &BytesN::from_array(e, &[1u8; 32]),
            &ESCROW,
            &TaskType::Deterministic,
            &BytesN::from_array(e, &[2u8; 32]),
            &BytesN::from_array(e, &[3u8; 32]),
            &BOND,
            &image_id,
        ) {
            Ok(Ok(id)) => Ok(id),
            Err(Ok(err)) => Err(err),
            other => panic!("unexpected result: {other:?}"),
        }
    }

    /// A reviewed program (#496) on `client`, so `submit` gets as far as the
    /// registry read.
    fn provable_on(w: &World, client: &EscrowGateV2Client<'_>) -> Option<BytesN<32>> {
        let id = BytesN::from_array(&w.e, &[7u8; 32]);
        if !client.is_task_program(&id) {
            client.register_task_program(&w.admin, &id, &soroban_sdk::symbol_short!("guest"));
        }
        Some(id)
    }

    fn provable(w: &World) -> Option<BytesN<32>> {
        provable_on(w, &w.client)
    }

    fn funded_agent(w: &World) -> Address {
        let agent = Address::generate(&w.e);
        fund(w, &agent, ESCROW);
        agent
    }

    #[test]
    fn the_constructor_stores_the_registry() {
        let e = Env::default();
        let w = setup(&e);
        assert_eq!(w.client.get_registry(), Some(w.registry.address.clone()));
    }

    #[test]
    fn a_provable_submission_freezes_the_registered_verifier() {
        let e = Env::default();
        let w = setup(&e);
        let agent = funded_agent(&w);

        let id = submit_on(&w.client, &e, &agent, provable(&w)).unwrap();

        assert_eq!(w.client.get_proof_verifier(&id), Some(w.verifier.clone()));
    }

    #[test]
    fn a_later_registry_change_does_not_move_a_frozen_verifier() {
        let e = Env::default();
        let w = setup(&e);
        let agent = funded_agent(&w);
        let first = submit_on(&w.client, &e, &agent, provable(&w)).unwrap();

        // Deregistering leaves the submission's verifier as it was.
        w.registry.deregister_verifier(&w.admin, &RISC0_GROTH16);
        assert_eq!(
            w.client.get_proof_verifier(&first),
            Some(w.verifier.clone())
        );

        // So does replacing the entry, while a new submission takes the new one.
        let replacement = Address::generate(&e);
        w.registry
            .register_verifier(&w.admin, &RISC0_GROTH16, &replacement);
        assert_eq!(
            w.client.get_proof_verifier(&first),
            Some(w.verifier.clone())
        );

        fund(&w, &agent, ESCROW);
        let second = submit_on(&w.client, &e, &agent, provable(&w)).unwrap();
        assert_eq!(w.client.get_proof_verifier(&second), Some(replacement));
    }

    #[test]
    fn a_provable_submission_with_no_registered_verifier_is_refused_and_moves_nothing() {
        let e = Env::default();
        let w = setup(&e);
        let agent = funded_agent(&w);
        w.registry.deregister_verifier(&w.admin, &RISC0_GROTH16);

        assert_eq!(
            submit_on(&w.client, &e, &agent, provable(&w)),
            Err(Error::VerifierNotRegistered)
        );
        assert_eq!(w.token.balance(&agent), ESCROW);
        assert_eq!(w.token.balance(&w.client.address), 0);
        assert!(w.client.get_submission(&1).is_none());
        assert_eq!(w.client.get_proof_verifier(&1), None);
    }

    #[test]
    fn a_submission_without_an_image_id_never_calls_the_registry() {
        let e = Env::default();
        let w = setup(&e);
        // A gate whose "registry" is not a contract at all: any call into it
        // would fail the invocation.
        let not_a_contract = Address::generate(&e);
        let id = e.register(
            EscrowGateV2,
            (
                w.admin.clone(),
                w.token.address.clone(),
                default_config(),
                not_a_contract,
            ),
        );
        let gate = EscrowGateV2Client::new(&e, &id);
        let agent = funded_agent(&w);

        let submission = submit_on(&gate, &e, &agent, None).unwrap();
        assert_eq!(gate.get_proof_verifier(&submission), None);

        // The control: a provable submission on the same gate does call it.
        fund(&w, &agent, ESCROW);
        let attempt = gate.try_submit(
            &agent,
            &BytesN::from_array(&e, &[1u8; 32]),
            &ESCROW,
            &TaskType::Deterministic,
            &BytesN::from_array(&e, &[2u8; 32]),
            &BytesN::from_array(&e, &[3u8; 32]),
            &BOND,
            &provable_on(&w, &gate),
        );
        // Not a contract error from the gate: the call into the registry fails.
        assert!(
            matches!(attempt, Err(Err(_))),
            "a provable submit must read the registry: {attempt:?}"
        );
    }
}

// ── The task program's image ID (#495) ──────────────────────────────────────

mod program_commitment {
    use super::*;
    use crate::events::{ProgramCommitted, SubmissionCreated};
    use soroban_sdk::events::Event as _;
    use soroban_sdk::testutils::Events as _;
    use soroban_sdk::xdr::ToXdr as _;

    const ESCROW: i128 = 1000 * XLM;
    const BOND: i128 = 50 * XLM;

    pub(super) fn image(w: &World, byte: u8) -> BytesN<32> {
        BytesN::from_array(&w.e, &[byte; 32])
    }

    /// An image the admin has registered (#496), so `submit` accepts it.
    pub(super) fn registered(w: &World, byte: u8) -> BytesN<32> {
        let id = image(w, byte);
        w.client
            .register_task_program(&w.admin, &id, &soroban_sdk::symbol_short!("guest"));
        id
    }

    pub(super) fn submit_with(
        w: &World,
        agent: &Address,
        task_type: TaskType,
        image_id: Option<BytesN<32>>,
    ) -> Result<u64, Error> {
        match w.client.try_submit(
            agent,
            &BytesN::from_array(&w.e, &[1u8; 32]),
            &ESCROW,
            &task_type,
            &BytesN::from_array(&w.e, &[2u8; 32]),
            &BytesN::from_array(&w.e, &[3u8; 32]),
            &BOND,
            &image_id,
        ) {
            Ok(Ok(id)) => Ok(id),
            Err(Ok(err)) => Err(err),
            other => panic!("unexpected result: {other:?}"),
        }
    }

    pub(super) fn funded_agent(w: &World) -> Address {
        let agent = Address::generate(&w.e);
        fund(w, &agent, ESCROW);
        agent
    }

    /// The contract's events from the last call, as XDR.
    pub(super) fn last_events(w: &World) -> std::vec::Vec<soroban_sdk::xdr::ContractEvent> {
        w.e.events().all().events().to_vec()
    }

    #[test]
    fn get_image_id_returns_exactly_what_submit_committed() {
        let e = Env::default();
        let w = setup(&e);
        let agent = funded_agent(&w);

        let id = submit_with(
            &w,
            &agent,
            TaskType::Deterministic,
            Some(registered(&w, 0xab)),
        )
        .unwrap();

        assert_eq!(w.client.get_image_id(&id), Some(image(&w, 0xab)));
    }

    #[test]
    fn program_committed_is_published_once_right_after_submission_created() {
        let e = Env::default();
        let w = setup(&e);
        let agent = funded_agent(&w);

        let id = submit_with(
            &w,
            &agent,
            TaskType::Deterministic,
            Some(registered(&w, 0xab)),
        )
        .unwrap();

        let events = last_events(&w);
        let created = SubmissionCreated {
            submission_id: id,
            agent: agent.clone(),
            escrow_ref: BytesN::from_array(&e, &[1u8; 32]),
            escrow_value: ESCROW,
            bond: BOND,
        }
        .to_xdr(&e, &w.client.address);
        let committed = ProgramCommitted {
            submission_id: id,
            image_id: image(&w, 0xab),
        }
        .to_xdr(&e, &w.client.address);

        let created_at = events
            .iter()
            .position(|ev| *ev == created)
            .expect("SubmissionCreated");
        let committed_at: std::vec::Vec<usize> = events
            .iter()
            .enumerate()
            .filter(|(_, ev)| **ev == committed)
            .map(|(i, _)| i)
            .collect();
        assert_eq!(
            committed_at,
            std::vec![created_at + 1],
            "exactly once, right after"
        );
    }

    #[test]
    fn no_image_id_stores_nothing_and_publishes_no_program_committed() {
        let e = Env::default();
        let w = setup(&e);
        let agent = funded_agent(&w);

        let id = submit_with(&w, &agent, TaskType::Deterministic, None).unwrap();

        assert_eq!(w.client.get_image_id(&id), None);
        let committed_topic = ProgramCommitted {
            submission_id: id,
            image_id: image(&w, 0),
        }
        .to_xdr(&e, &w.client.address);
        // Same topics as any ProgramCommitted for this id; none was published.
        let topics = |ev: &soroban_sdk::xdr::ContractEvent| match &ev.body {
            soroban_sdk::xdr::ContractEventBody::V0(v0) => v0.topics.clone(),
        };
        assert!(last_events(&w)
            .iter()
            .all(|ev| topics(ev) != topics(&committed_topic)));
    }

    #[test]
    fn a_retrieval_submission_with_an_image_id_is_refused_before_the_bond_moves() {
        let e = Env::default();
        let w = setup(&e);
        let agent = funded_agent(&w);

        assert_eq!(
            submit_with(&w, &agent, TaskType::Retrieval, Some(image(&w, 0xab))),
            Err(Error::ImageNotAllowedForTask)
        );
        assert_eq!(w.token.balance(&agent), ESCROW, "no bond taken");
        assert_eq!(w.token.balance(&w.client.address), 0);
        assert!(
            w.client.get_submission(&1).is_none(),
            "no submission recorded"
        );

        // Without an image ID, retrieval work is submitted as before.
        let id = submit_with(&w, &agent, TaskType::Retrieval, None).unwrap();
        assert_eq!(w.client.get_image_id(&id), None);
        assert_eq!(w.token.balance(&agent), ESCROW - BOND);
    }

    #[test]
    fn the_submission_record_is_the_same_with_or_without_an_image_id() {
        let e = Env::default();
        let w = setup(&e);
        let agent = funded_agent(&w);
        fund(&w, &agent, ESCROW);

        let with = submit_with(
            &w,
            &agent,
            TaskType::Deterministic,
            Some(registered(&w, 0xab)),
        )
        .unwrap();
        let without = submit_with(&w, &agent, TaskType::Deterministic, None).unwrap();

        let mut a = w.client.get_submission(&with).unwrap();
        let b = w.client.get_submission(&without).unwrap();
        a.id = b.id;
        // SubmissionRecord has no PartialEq; its encoding compares every field.
        assert_eq!(
            a.to_xdr(&e),
            b.to_xdr(&e),
            "the image ID lives only under its own key"
        );
    }

    #[test]
    fn each_submission_keeps_its_own_image_id() {
        let e = Env::default();
        let w = setup(&e);
        let agent = funded_agent(&w);
        fund(&w, &agent, ESCROW);

        let first = submit_with(
            &w,
            &agent,
            TaskType::Deterministic,
            Some(registered(&w, 0x01)),
        )
        .unwrap();
        let second = submit_with(
            &w,
            &agent,
            TaskType::Deterministic,
            Some(registered(&w, 0x02)),
        )
        .unwrap();

        assert_eq!(w.client.get_image_id(&first), Some(image(&w, 0x01)));
        assert_eq!(w.client.get_image_id(&second), Some(image(&w, 0x02)));
        assert_eq!(w.client.get_image_id(&99), None);
    }
}

// ── Reviewed task programs (#496) ───────────────────────────────────────────

mod task_programs {
    use super::program_commitment::{funded_agent, image, last_events, registered, submit_with};
    use super::*;
    use crate::events::{TaskProgramRegistered, TaskProgramRetired};
    use soroban_sdk::{events::Event as _, symbol_short};

    const ESCROW: i128 = 1000 * XLM;

    #[test]
    fn only_the_admin_can_register_or_retire_a_program() {
        let e = Env::default();
        let w = setup(&e);
        let stranger = Address::generate(&e);

        assert_eq!(
            w.client
                .try_register_task_program(&stranger, &image(&w, 1), &symbol_short!("guest")),
            Err(Ok(Error::NotAdmin))
        );
        assert!(!w.client.is_task_program(&image(&w, 1)));

        let id = registered(&w, 1);
        assert_eq!(
            w.client.try_retire_task_program(&stranger, &id),
            Err(Ok(Error::NotAdmin))
        );
        assert!(w.client.is_task_program(&id));
    }

    #[test]
    fn registering_publishes_task_program_registered_and_a_duplicate_is_refused() {
        let e = Env::default();
        let w = setup(&e);
        let id = image(&w, 1);

        w.client
            .register_task_program(&w.admin, &id, &symbol_short!("valuation"));

        // Read before any other call: events are those of the last invocation.
        let event = TaskProgramRegistered {
            image_id: id.clone(),
            name: symbol_short!("valuation"),
        }
        .to_xdr(&e, &w.client.address);
        assert_eq!(last_events(&w), std::vec![event]);
        assert!(w.client.is_task_program(&id));

        assert_eq!(
            w.client
                .try_register_task_program(&w.admin, &id, &symbol_short!("again")),
            Err(Ok(Error::ImageAlreadyRegistered))
        );
    }

    #[test]
    fn retiring_publishes_task_program_retired_and_is_permanent() {
        let e = Env::default();
        let w = setup(&e);
        let id = registered(&w, 1);

        w.client.retire_task_program(&w.admin, &id);

        let event = TaskProgramRetired {
            image_id: id.clone(),
        }
        .to_xdr(&e, &w.client.address);
        assert_eq!(last_events(&w), std::vec![event]);
        assert!(!w.client.is_task_program(&id));

        // Retired twice, or never registered: nothing active to retire.
        assert_eq!(
            w.client.try_retire_task_program(&w.admin, &id),
            Err(Ok(Error::ImageNotRegistered))
        );
        assert_eq!(
            w.client.try_retire_task_program(&w.admin, &image(&w, 9)),
            Err(Ok(Error::ImageNotRegistered))
        );
        // And it cannot be registered back.
        assert_eq!(
            w.client
                .try_register_task_program(&w.admin, &id, &symbol_short!("guest")),
            Err(Ok(Error::ImageAlreadyRegistered))
        );
    }

    #[test]
    fn submit_refuses_an_unregistered_program_and_moves_nothing() {
        let e = Env::default();
        let w = setup(&e);
        let agent = funded_agent(&w);

        assert_eq!(
            submit_with(&w, &agent, TaskType::Deterministic, Some(image(&w, 7))),
            Err(Error::ImageNotRegistered)
        );
        assert_eq!(w.token.balance(&agent), ESCROW);
        assert_eq!(w.token.balance(&w.client.address), 0);
        assert!(w.client.get_submission(&1).is_none());
    }

    #[test]
    fn submit_refuses_a_retired_program_and_moves_nothing() {
        let e = Env::default();
        let w = setup(&e);
        let agent = funded_agent(&w);
        let id = registered(&w, 1);
        w.client.retire_task_program(&w.admin, &id);

        assert_eq!(
            submit_with(&w, &agent, TaskType::Deterministic, Some(id)),
            Err(Error::ImageNotRegistered)
        );
        assert_eq!(w.token.balance(&agent), ESCROW);
        assert!(w.client.get_submission(&1).is_none());

        // Submissions without a program are unaffected by the list.
        assert!(submit_with(&w, &agent, TaskType::Deterministic, None).is_ok());
    }

    #[test]
    fn retiring_a_program_leaves_existing_submissions_committed_to_it() {
        let e = Env::default();
        let w = setup(&e);
        let agent = funded_agent(&w);
        let id = registered(&w, 1);
        let submission =
            submit_with(&w, &agent, TaskType::Deterministic, Some(id.clone())).unwrap();

        w.client.retire_task_program(&w.admin, &id);

        assert_eq!(w.client.get_image_id(&submission), Some(id));
        assert!(w.client.get_submission(&submission).is_some());
    }
}

// ── The proof journal (#497) ─────────────────────────────────────────────────

mod journal {
    use crate::journal::{decode, digest, Journal, JOURNAL_LEN, JOURNAL_VERSION};
    use soroban_sdk::{Bytes, BytesN, Env};
    use verity_common::Error;

    /// A journal laid out as `prover/JOURNAL.md` fixes it: version, input hash, output hash.
    fn journal_bytes(e: &Env, version: [u8; 4], input: u8, output: u8) -> Bytes {
        let mut raw = [0u8; 68];
        raw[0..4].copy_from_slice(&version);
        raw[4..36].fill(input);
        raw[36..68].fill(output);
        Bytes::from_slice(e, &raw)
    }

    fn hex32(e: &Env, hex: &str) -> BytesN<32> {
        let mut out = [0u8; 32];
        for (i, byte) in out.iter_mut().enumerate() {
            *byte = u8::from_str_radix(&hex[2 * i..2 * i + 2], 16).unwrap();
        }
        BytesN::from_array(e, &out)
    }

    /// The guest and the contract cannot drift: these are the prover's own
    /// golden vectors (`prover/core/tests/journal_vectors.json`, #517), which
    /// the prover's `journal_vectors_match` checks against `encode_journal`.
    #[test]
    fn every_golden_vector_from_the_prover_decodes_to_its_fields_and_digest() {
        let e = Env::default();
        let file: serde_json::Value = serde_json::from_str(include_str!(
            "../../../prover/core/tests/journal_vectors.json"
        ))
        .unwrap();
        let vectors = file.as_array().unwrap();
        let zero = BytesN::from_array(&e, &[0u8; 32]);
        let mut no_output = 0;
        for v in vectors {
            let field = |key: &str| v[key].as_str().unwrap();
            let hex = field("journal");
            let raw: std::vec::Vec<u8> = (0..hex.len())
                .step_by(2)
                .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap())
                .collect();
            let bytes = Bytes::from_slice(&e, &raw);
            let output_hash = hex32(&e, field("output_hash"));
            if output_hash == zero {
                no_output += 1;
            }

            assert_eq!(
                decode(&e, &bytes),
                Ok(Journal {
                    version: JOURNAL_VERSION,
                    input_hash: hex32(&e, field("input_hash")),
                    output_hash,
                }),
                "{hex}"
            );
            assert_eq!(
                digest(&e, &bytes),
                hex32(&e, field("journal_sha256")),
                "{hex}"
            );
        }
        // Both cases the prover fixes: a real output, and "no output".
        assert!(vectors.len() >= 2);
        assert_eq!(no_output, 1);
    }

    #[test]
    fn a_version_1_journal_decodes_to_its_fields_and_digest() {
        let e = Env::default();
        let bytes = journal_bytes(&e, [0, 0, 0, 1], 0x11, 0x22);

        assert_eq!(
            decode(&e, &bytes),
            Ok(Journal {
                version: JOURNAL_VERSION,
                input_hash: BytesN::from_array(&e, &[0x11; 32]),
                output_hash: BytesN::from_array(&e, &[0x22; 32]),
            })
        );
        // Computed outside the contract (node:crypto) over the same 68 bytes.
        assert_eq!(
            digest(&e, &bytes),
            hex32(
                &e,
                "22892f9a092fc1bf62fdfc5b81b1c7a2c207e5d9d636216b3ac5ec49f2481cb4"
            )
        );
    }

    #[test]
    fn a_no_output_journal_decodes_with_a_zero_output_hash() {
        let e = Env::default();
        let bytes = journal_bytes(&e, [0, 0, 0, 1], 0x11, 0x00);

        let journal = decode(&e, &bytes).unwrap();
        assert_eq!(journal.output_hash, BytesN::from_array(&e, &[0u8; 32]));
        assert_eq!(journal.input_hash, BytesN::from_array(&e, &[0x11; 32]));
        assert_eq!(
            digest(&e, &bytes),
            hex32(
                &e,
                "0cf1c69cb7184fde6ddafe45c8fd63cd884c3caa8c2018b1b3198e018567e7b9"
            )
        );
    }

    #[test]
    fn any_length_but_68_is_malformed() {
        let e = Env::default();
        for len in [0u32, 1, 4, 36, 67, 69, 100, 1000] {
            // A valid version prefix, so only the length is wrong.
            let mut raw = std::vec![0u8; len as usize];
            if len >= 4 {
                raw[3] = 1;
            }
            assert_eq!(
                decode(&e, &Bytes::from_slice(&e, &raw)),
                Err(Error::JournalMalformed),
                "{len} bytes"
            );
        }
    }

    #[test]
    fn decode_never_panics_on_any_length_up_to_1000() {
        let e = Env::default();
        for len in 0..=1000u32 {
            let raw: std::vec::Vec<u8> = (0..len).map(|i| (i * 31 % 256) as u8).collect();
            let result = decode(&e, &Bytes::from_slice(&e, &raw));
            if len == JOURNAL_LEN {
                // These bytes start 00 1f 3e 5d: a version, but not 1.
                assert_eq!(result, Err(Error::JournalVersionUnsupported));
            } else {
                assert_eq!(result, Err(Error::JournalMalformed), "{len} bytes");
            }
        }
    }

    #[test]
    fn any_version_but_1_is_unsupported() {
        let e = Env::default();
        for version in [
            [0, 0, 0, 0],
            [0, 0, 0, 2],
            [0xff, 0xff, 0xff, 0xff],
            // 1 written little-endian is 16777216 big-endian: still not version 1.
            [1, 0, 0, 0],
        ] {
            assert_eq!(
                decode(&e, &journal_bytes(&e, version, 0x11, 0x22)),
                Err(Error::JournalVersionUnsupported),
                "{version:?}"
            );
        }
    }

    #[test]
    fn a_short_journal_is_malformed_whatever_its_version_says() {
        let e = Env::default();
        let mut raw = [0u8; 67];
        raw[3] = 2;
        assert_eq!(
            decode(&e, &Bytes::from_slice(&e, &raw)),
            Err(Error::JournalMalformed)
        );
        assert_eq!(JOURNAL_LEN, 68);
    }
}

// ── The verifier call (#498) ────────────────────────────────────────────────

mod verifier_call {
    use super::mock_verifier::{valid_seal, MockRiscZeroVerifier};
    use crate::verifier::verify_receipt;
    use soroban_sdk::{testutils::Address as _, Address, BytesN, Env};
    use verity_common::Error;

    #[test]
    fn only_a_valid_seal_for_this_program_and_journal_is_accepted() {
        let e = Env::default();
        let verifier = e.register(MockRiscZeroVerifier, ());
        let gate = e.register(MockRiscZeroVerifier, ());
        let image = BytesN::from_array(&e, &[1u8; 32]);
        let digest = BytesN::from_array(&e, &[2u8; 32]);
        let other = BytesN::from_array(&e, &[3u8; 32]);
        let seal = valid_seal(&e, &image, &digest);
        let wrong_seal = valid_seal(&e, &other, &digest);

        e.as_contract(&gate, || {
            let check = |s, i, d| verify_receipt(&e, &verifier, s, i, d);
            assert_eq!(check(&seal, &image, &digest), Ok(()));
            assert_eq!(
                check(&wrong_seal, &image, &digest),
                Err(Error::ProofRejected)
            );
            assert_eq!(check(&seal, &other, &digest), Err(Error::ProofRejected));
            assert_eq!(check(&seal, &image, &other), Err(Error::ProofRejected));
        });
    }

    #[test]
    fn an_address_with_no_contract_is_a_rejection_not_a_trap() {
        let e = Env::default();
        let gate = e.register(MockRiscZeroVerifier, ());
        let nobody = Address::generate(&e);
        let word = BytesN::from_array(&e, &[1u8; 32]);
        let seal = valid_seal(&e, &word, &word);

        e.as_contract(&gate, || {
            assert_eq!(
                verify_receipt(&e, &nobody, &seal, &word, &word),
                Err(Error::ProofRejected)
            );
        });
    }
}

// ── Slashing after a proof settles (#502) ───────────────────────────────────

#[test]
fn a_proof_verdict_slashes_only_the_voters_it_shows_wrong() {
    let e = Env::default();
    let w = setup(&e);
    let id = submit_default(&w, &Address::generate(&e));
    let (matched, mismatched) = (Address::generate(&e), Address::generate(&e));
    for (rex, hash, vote) in [(&matched, 3u8, true), (&mismatched, 9u8, false)] {
        register_rex(&w, rex);
        w.client
            .attest_replay(rex, &id, &BytesN::from_array(&e, &[hash; 32]), &vote);
    }

    // No entrypoint settles by proof yet, so record the verdict directly.
    e.as_contract(&w.client.address, || {
        let mut sub = crate::storage::get_submission(&e, id).unwrap();
        sub.finalized = true;
        sub.verdict = Verdict::Verified;
        sub.resolution_method = ResolutionMethod::ZkProof;
        crate::storage::set_submission(&e, id, &sub);
    });

    assert!(w.client.try_slash(&matched, &id).is_err());
    let taken = w.client.slash(&mismatched, &id);
    assert!(taken > 0);
    assert_eq!(
        w.client.reexecutor_info(&mismatched).unwrap().stake_amount,
        600 * XLM - taken
    );
}
