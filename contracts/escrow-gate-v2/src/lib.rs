//! EscrowGate v2: a separate deployment from EscrowGate v1
//! (`contracts/escrow-gate`), not an upgrade of it. It starts as a copy of v1
//! at commit 02538bac6e53ef0a4e6bbefc6e2bbd922dfe55df, with the same entrypoints, storage and events,
//! and the same `verity_common` types, so a marketplace that reads v1's
//! `get_submission` and calls its `finalize` works against v2 unchanged. The
//! v2 features (proof-settled challenges) land on top of this copy one at a
//! time; v1 is left as it is.
//!
//! # Timing of a provable submission (#509)
//!
//! A submission that committed an `image_id` is *provable*. On one, a vote must
//! not shut the door on a proof, so three of v1's rules change. W is the
//! submission's `challenge_window_s`:
//!
//! - `finalize` does not settle on a consensus before the window ends, at
//!   `submitted_at + W`. It then uses the consensus, or the default, as in v1.
//! - `open_challenge` is accepted although the votes already decide the
//!   submission: a proof can contradict them.
//! - `resolve_challenge` by consensus is refused (`ProofPeriodOpen`) during the
//!   proof period, which ends at `opened_at + W`. `resolve_challenge_with_proof`
//!   works from the opening of the challenge until the submission is finalized.
//!
//! A submission without an `image_id` follows v1's rules exactly.
//!
//! **Worst case: 2W, as in v1.** A challenge opens before `submitted_at + W`, and
//! its proof period ends before `submitted_at + 2W`. That is also when an
//! unresolved challenge expires, so the expiry window *is* the proof period and
//! does not follow it. From then on anyone can settle the submission: with
//! `resolve_challenge` if there is a consensus, with `finalize` if there is none.
//! With the longest window (`MAX_WINDOW_S`, 7 days) 2W is 14 days, which fits:
//!
//! - the storage TTL, `BUMP_TO` in storage.rs: about 28.9 days at 5 s a ledger;
//! - the example marketplace's `REFUND_GRACE_S`: exactly two such windows.
//!
//! The grace has no room to spare. An expiry window *after* the proof period would
//! make it 3W, 21 days: still inside the TTL, but `REFUND_GRACE_S` would have to
//! grow to three windows, or a poster could take a refund during a live dispute.
// Tests link std (needed by proptest and the std::vec::Vec used in the
// proptest model harness); the actual deployed contract build stays no_std.
#![cfg_attr(not(test), no_std)]
// submit()'s 8 scalar args mirror the PRD §8 entrypoint signature (plus the
// escrow_value this design adds) — a Soroban contract entrypoint, not an
// internal API a caller would otherwise want bundled into a struct.
#![allow(clippy::too_many_arguments)]

mod events;
pub mod journal;
mod storage;
mod verifier;

/// The one ZkVerifierRegistry call v2 makes (#499): which contract verifies a
/// proof system. Made at `submit`, and only for a provable submission.
#[soroban_sdk::contractclient(name = "VerifierRegistryClient")]
pub trait VerifierRegistry {
    fn get_verifier(e: Env, proof_system: soroban_sdk::Symbol) -> Option<Address>;
}

/// The registry name of the RISC Zero Groth16 verifier.
pub const RISC0_GROTH16: soroban_sdk::Symbol = soroban_sdk::symbol_short!("risc0_g16");

use events::{
    AdminChanged, AdminProposed, AttestationLockReleased, BondSettled, ChallengeExpired,
    ChallengeOpened, ChallengeProven, ChallengeResolved, ConfigUpdated, Finalized,
    ProgramCommitted, ReexecutorApprovalChanged, ReexecutorRegistered, ReexecutorStakeWithdrawn,
    ReplayAttested, Slashed, SubmissionCreated, TaskProgramRegistered, TaskProgramRetired,
    TreasuryChanged, VoterRewarded,
};
use soroban_sdk::{contract, contractimpl, panic_with_error, Address, Bytes, BytesN, Env, Symbol};
pub use storage::ProofRecord;
use verity_common::{
    ChallengeRecord, ConfigRecord, Error, ReexecutorInfo, Resolution, ResolutionMethod,
    SubmissionRecord, TaskType, Verdict,
};

const MAX_BPS: i128 = 10_000;

// Maximum allowed challenge window (7 days).
// Reasoning: the longest a submission legitimately lives is its window plus,
// if challenged late, one further window for challenge expiry (~2x window = 14 days),
// well inside the ~28.9 day (500,000 ledgers) persistent storage extension (`BUMP_TO` in storage.rs).
pub const MAX_WINDOW_S: u64 = 7 * 24 * 60 * 60; // 604_800

fn checked_bps(value: i128, bps: u32) -> Result<i128, Error> {
    let product = value.checked_mul(bps as i128).ok_or(Error::Overflow)?;
    product.checked_div(MAX_BPS).ok_or(Error::Overflow)
}

fn validate_config(cfg: &ConfigRecord) -> Result<(), Error> {
    if cfg.quorum_supermajority_bps < ConfigRecord::MIN_SUPERMAJORITY_BPS
        || cfg.quorum_supermajority_bps > ConfigRecord::MAX_BPS
    {
        return Err(Error::InvalidConfig);
    }
    if cfg.window_tier_small_s < ConfigRecord::MIN_WINDOW_S
        || cfg.window_tier_small_s > MAX_WINDOW_S
        || cfg.window_tier_large_s < ConfigRecord::MIN_WINDOW_S
        || cfg.window_tier_large_s > MAX_WINDOW_S
    {
        return Err(Error::InvalidConfig);
    }
    // The tiers exist so that a larger escrow can be challenged for longer.
    // With the small window the longer one, submit() would give a small job
    // more time than a large one. Equal windows are fine: one window for
    // every escrow, as the dev deployment has.
    if cfg.window_tier_small_s > cfg.window_tier_large_s {
        return Err(Error::InvalidConfig);
    }
    if cfg.agent_bond_min_bps == 0 || cfg.agent_bond_min_bps > ConfigRecord::MAX_BPS {
        return Err(Error::InvalidConfig);
    }
    if cfg.challenger_bond_min_bps == 0 || cfg.challenger_bond_min_bps > ConfigRecord::MAX_BPS {
        return Err(Error::InvalidConfig);
    }
    if cfg.slash_split_challenger_bps > ConfigRecord::MAX_BPS {
        return Err(Error::InvalidConfig);
    }
    if cfg.reexecutor_slash_bps > ConfigRecord::MAX_BPS {
        return Err(Error::InvalidConfig);
    }
    // The challenger's share and the voters' share come out of the same
    // forfeited amount, so together they cannot be more than all of it.
    // u64, so that two values near u32::MAX cannot wrap past the check.
    if cfg.slash_split_challenger_bps as u64 + cfg.voter_reward_bps as u64
        > ConfigRecord::MAX_BPS as u64
    {
        return Err(Error::InvalidConfig);
    }
    if cfg.quorum_min_reexecutors == 0 {
        return Err(Error::InvalidConfig);
    }
    if cfg.window_tier_small_ceiling < 0 {
        return Err(Error::InvalidConfig);
    }
    // A floor of zero (or less) would keep a re-executor that has withdrawn all
    // of its stake "active", and its votes would still count toward the quorum.
    if cfg.min_stake_floor <= 0 {
        return Err(Error::InvalidConfig);
    }
    Ok(())
}

/// Whether a proof can settle this submission: it committed an `image_id` at
/// `submit`. Only such a submission departs from v1's timing (#509).
fn is_provable(e: &Env, id: u64) -> bool {
    storage::get_image_id(e, id).is_some()
}

/// Supermajority check on already-tallied bonded vote weight. Returns the
/// implied terminal verdict once BOTH a minimum voter count and a bonded
/// supermajority in one direction are reached; None while the outcome is
/// still contested or under-quorate.
fn consensus_outcome(sub: &SubmissionRecord) -> Result<Option<Verdict>, Error> {
    let total_votes = sub.match_votes + sub.mismatch_votes;
    if total_votes < sub.cfg_quorum_min_reexecutors {
        return Ok(None);
    }
    let total_weight = sub
        .bonded_weight_matched
        .checked_add(sub.bonded_weight_mismatched)
        .ok_or(Error::Overflow)?;
    if total_weight <= 0 {
        return Ok(None);
    }
    let rhs = total_weight
        .checked_mul(sub.cfg_quorum_supermajority_bps as i128)
        .ok_or(Error::Overflow)?;
    let match_lhs = sub
        .bonded_weight_matched
        .checked_mul(MAX_BPS)
        .ok_or(Error::Overflow)?;
    if match_lhs >= rhs {
        return Ok(Some(Verdict::Verified));
    }
    let mismatch_lhs = sub
        .bonded_weight_mismatched
        .checked_mul(MAX_BPS)
        .ok_or(Error::Overflow)?;
    if mismatch_lhs >= rhs {
        return Ok(Some(Verdict::Slashed));
    }
    Ok(None)
}

/// Sets aside cfg_voter_reward_bps of an amount that was just forfeited, for
/// the re-executors who voted with the consensus, and returns that share so
/// the caller pays out only the rest. Nothing is set aside unless a bonded
/// consensus set the verdict: a window that merely elapsed was settled by
/// nobody's vote, so nobody is paid for one.
fn set_aside_reward(e: &Env, sub: &SubmissionRecord, forfeited: i128) -> Result<i128, Error> {
    if sub.resolution_method != ResolutionMethod::ReexecutionConsensus {
        return Ok(0);
    }
    let share = checked_bps(forfeited, sub.cfg_voter_reward_bps)?;
    if share <= 0 {
        return Ok(0);
    }
    let pool = storage::get_reward_pool(e, sub.id)
        .checked_add(share)
        .ok_or(Error::Overflow)?;
    storage::set_reward_pool(e, sub.id, pool);
    Ok(share)
}

/// Pays `reexecutor` whatever it is owed from the submission's reward pool
/// and has not drawn yet, and returns the amount. A voter is owed
/// `pool * its vote's weight / the winning side's weight`, rounded down, where
/// the weight is the stake the vote was tallied with. The winning weights add
/// up to the winning side's total, so the payments can never add up to more
/// than the pool; what rounding leaves over stays in the contract.
///
/// The pool can grow after a voter was first paid, when a wrong voter is
/// slashed later, so the amount already drawn is recorded and only the
/// difference is paid. One voter per call: nothing here loops over voters.
fn pay_voter_reward(
    e: &Env,
    sub: &SubmissionRecord,
    reexecutor: &Address,
    recorded_vote: bool,
) -> Result<i128, Error> {
    // wrong_vote() is None unless a consensus finalized the submission.
    if wrong_vote(sub) != Some(!recorded_vote) {
        return Ok(0);
    }
    let winning_weight = if recorded_vote {
        sub.bonded_weight_matched
    } else {
        sub.bonded_weight_mismatched
    };
    let weight = storage::get_vote_weight(e, sub.id, reexecutor);
    let pool = storage::get_reward_pool(e, sub.id);
    if winning_weight <= 0 || weight <= 0 || pool <= 0 {
        return Ok(0);
    }
    let owed = pool
        .checked_mul(weight)
        .ok_or(Error::Overflow)?
        .checked_div(winning_weight)
        .ok_or(Error::Overflow)?;
    let paid = storage::get_reward_paid(e, sub.id, reexecutor);
    let due = owed.checked_sub(paid).ok_or(Error::Overflow)?;
    if due <= 0 {
        return Ok(0);
    }
    storage::set_reward_paid(e, sub.id, reexecutor, owed);
    let bond_asset = storage::get_bond_asset(e).ok_or(Error::NotInitialized)?;
    soroban_sdk::token::TokenClient::new(e, &bond_asset).transfer(
        &e.current_contract_address(),
        reexecutor.clone(),
        &due,
    );
    VoterRewarded {
        submission_id: sub.id,
        reexecutor: reexecutor.clone(),
        amount: due,
    }
    .publish(e);
    Ok(due)
}

/// Moves every bond this submission holds to where the terminal verdict says
/// it belongs. After this runs the contract custodies nothing for the
/// submission but its reward pool: both the agent's bond and (if a challenge
/// was opened) the challenger's bond have been paid out, less the share of a
/// forfeited bond that a consensus verdict sets aside for the winning voters.
///
/// - Verified: the agent's bond is returned. A challenger who disputed it
///   and lost forfeits their bond to the agent they wrongly accused — that
///   forfeit is what makes a frivolous challenge cost something.
/// - Slashed: the agent's bond is forfeited. A prevailing challenger gets
///   their own bond back plus slash_split_challenger_bps of the agent's; the
///   rest (or all of it, absent a challenger) goes to the treasury.
/// - ExpiredUnverified: nothing was established either way — an unresolved
///   challenge, or a window that closed without quorum while a re-executor
///   had reported a mismatch — so nobody was proven wrong and every bond
///   goes back to its owner.
///
/// Returns (to_agent, to_challenger, to_treasury).
fn settle(e: &Env, sub: &SubmissionRecord) -> Result<(i128, i128, i128), Error> {
    let bond_asset = storage::get_bond_asset(e).ok_or(Error::NotInitialized)?;
    let token = soroban_sdk::token::TokenClient::new(e, &bond_asset);
    let contract_address = e.current_contract_address();
    let challenge = storage::get_challenge(e, sub.id);
    let mut to_agent = 0i128;
    let mut to_challenger = 0i128;
    let mut to_treasury = 0i128;
    let pay = |to: &Address, amount: i128| {
        if amount > 0 {
            token.transfer(&contract_address, to.clone(), &amount);
        }
    };
    match sub.verdict {
        Verdict::Verified => {
            let forfeited = challenge.as_ref().map(|c| c.bond).unwrap_or(0);
            let reward = set_aside_reward(e, sub, forfeited)?;
            let total = sub
                .bond_amount
                .checked_add(forfeited)
                .ok_or(Error::Overflow)?
                .checked_sub(reward)
                .ok_or(Error::Overflow)?;
            to_agent = total;
            pay(&sub.agent, total);
        }
        Verdict::Slashed => {
            let treasury = storage::get_treasury(e).ok_or(Error::NotInitialized)?;
            let reward = set_aside_reward(e, sub, sub.bond_amount)?;
            if let Some(chal) = challenge {
                let challenger_share =
                    checked_bps(sub.bond_amount, sub.cfg_slash_split_challenger_bps)?;
                let remainder = sub
                    .bond_amount
                    .checked_sub(challenger_share)
                    .ok_or(Error::Overflow)?
                    .checked_sub(reward)
                    .ok_or(Error::Overflow)?;
                to_challenger = chal
                    .bond
                    .checked_add(challenger_share)
                    .ok_or(Error::Overflow)?;
                to_treasury = remainder;
                pay(&chal.challenger, to_challenger);
                pay(&treasury, remainder);
            } else {
                to_treasury = sub.bond_amount.checked_sub(reward).ok_or(Error::Overflow)?;
                pay(&treasury, to_treasury);
            }
        }
        Verdict::ExpiredUnverified => {
            to_agent = sub.bond_amount;
            pay(&sub.agent, sub.bond_amount);
            if let Some(chal) = challenge {
                to_challenger = chal.bond;
                pay(&chal.challenger, chal.bond);
            }
        }
        _ => {}
    }
    Ok((to_agent, to_challenger, to_treasury))
}

/// Which side of a consensus verdict was proven wrong: `Some(true)` means the
/// "matched" voters were wrong (the submission was slashed), `Some(false)`
/// the "mismatch" voters. `None` whenever no bonded consensus established the
/// verdict — a window that merely elapsed proves nobody wrong, so nobody is
/// slashable for it. Also accepts `ResolutionMethod::ZkProof`: `Verified`
/// means the mismatch voters were wrong, and `Slashed` means the match voters
/// were wrong.
fn wrong_vote(sub: &SubmissionRecord) -> Option<bool> {
    if !sub.finalized
        || !matches!(
            sub.resolution_method,
            ResolutionMethod::ReexecutionConsensus | ResolutionMethod::ZkProof
        )
    {
        return None;
    }
    match sub.verdict {
        Verdict::Verified => Some(false),
        Verdict::Slashed => Some(true),
        _ => None,
    }
}

/// Forfeits cfg_reexecutor_slash_bps of `info`'s stake and pays it out. The
/// amount is fixed by the config snapshotted at submit() time, never by the
/// caller. The caller persists `info` and has already checked that this
/// re-executor's recorded vote is on the wrong side and not yet slashed.
/// Returns the amount forfeited; 0 means slashing is disabled and nothing
/// was recorded.
fn apply_slash(
    e: &Env,
    sub: &SubmissionRecord,
    reexecutor: &Address,
    info: &mut ReexecutorInfo,
) -> Result<i128, Error> {
    let amount = checked_bps(info.stake_amount, sub.cfg_reexecutor_slash_bps)?;
    if amount <= 0 {
        return Ok(0);
    }
    let cfg = storage::get_config(e).ok_or(Error::NotInitialized)?;
    info.stake_amount = info
        .stake_amount
        .checked_sub(amount)
        .ok_or(Error::Overflow)?;
    info.active = info.stake_amount >= cfg.min_stake_floor;
    storage::mark_slashed(e, sub.id, reexecutor);

    let bond_asset = storage::get_bond_asset(e).ok_or(Error::NotInitialized)?;
    let token = soroban_sdk::token::TokenClient::new(e, &bond_asset);
    let contract_address = e.current_contract_address();
    let treasury = storage::get_treasury(e).ok_or(Error::NotInitialized)?;
    // Only a challenger whose challenge was upheld earns a share; one who
    // lost has no claim on the stake of the voters who disagreed with them.
    let prevailing_challenger = storage::get_challenge(e, sub.id)
        .filter(|chal| chal.resolution == Resolution::Upheld)
        .map(|chal| chal.challenger);
    let challenger_share = match &prevailing_challenger {
        Some(_) => checked_bps(amount, sub.cfg_slash_split_challenger_bps)?,
        None => 0,
    };
    let reward = set_aside_reward(e, sub, amount)?;
    let remainder = amount
        .checked_sub(challenger_share)
        .ok_or(Error::Overflow)?
        .checked_sub(reward)
        .ok_or(Error::Overflow)?;
    if let Some(challenger) = prevailing_challenger {
        if challenger_share > 0 {
            token.transfer(&contract_address, challenger, &challenger_share);
        }
    }
    if remainder > 0 {
        token.transfer(&contract_address, treasury, &remainder);
    }

    Slashed {
        submission_id: sub.id,
        reexecutor: reexecutor.clone(),
        amount,
        to_challenger: challenger_share,
        to_treasury: remainder,
    }
    .publish(e);
    Ok(amount)
}

/// Authenticates `admin` and checks that it is the stored admin.
fn require_admin(e: &Env, admin: &Address) -> Result<(), Error> {
    let stored_admin = storage::get_admin(e).ok_or(Error::NotInitialized)?;
    admin.require_auth();
    if admin != &stored_admin {
        return Err(Error::NotAdmin);
    }
    Ok(())
}

#[contract]
pub struct EscrowGateV2;

#[contractimpl]
impl EscrowGateV2 {
    /// Runs once, atomically with deployment, so there is no window in which
    /// somebody other than the deployer can claim the admin role.
    /// `registry` is the ZkVerifierRegistry a provable submission reads its
    /// proof verifier from (#499).
    pub fn __constructor(
        e: Env,
        admin: Address,
        bond_asset: Address,
        config: ConfigRecord,
        registry: Address,
    ) {
        if let Err(err) = validate_config(&config) {
            panic_with_error!(&e, err);
        }
        storage::set_admin(&e, &admin);
        storage::set_treasury(&e, &admin);
        storage::set_bond_asset(&e, &bond_asset);
        storage::set_registry(&e, &registry);
        storage::set_config(&e, &config);
        ConfigUpdated { config }.publish(&e);
    }

    /// Admin-gated, additive capability change only (which knobs future
    /// submissions use) — never a per-submission or per-dispute override.
    /// Every SubmissionRecord snapshots the config values that govern it at
    /// submit() time, so this can never retroactively change an in-flight
    /// submission's rules.
    pub fn update_config(e: Env, admin: Address, config: ConfigRecord) -> Result<(), Error> {
        let stored_admin = storage::get_admin(&e).ok_or(Error::NotInitialized)?;
        admin.require_auth();
        if admin != stored_admin {
            return Err(Error::NotAdmin);
        }
        validate_config(&config)?;
        storage::set_config(&e, &config);
        storage::bump_instance(&e);
        ConfigUpdated { config }.publish(&e);
        Ok(())
    }

    /// Admin-gated membership of the voter set, consulted by attest_replay
    /// while ConfigRecord::reexecutor_allowlist is on. This is a real admin
    /// power: the admin decides who may vote. It exists because bonded
    /// consensus is only as strong as the cost of the bond, and on a network
    /// where stake is free an open voter set can be captured for nothing.
    /// It never decides an individual verdict — every verdict still comes
    /// from the votes the approved set casts.
    pub fn set_reexecutor_approved(
        e: Env,
        admin: Address,
        reexecutor: Address,
        approved: bool,
    ) -> Result<(), Error> {
        let stored_admin = storage::get_admin(&e).ok_or(Error::NotInitialized)?;
        admin.require_auth();
        if admin != stored_admin {
            return Err(Error::NotAdmin);
        }
        let mut info =
            storage::get_reexecutor(&e, &reexecutor).ok_or(Error::ReexecutorNotActive)?;
        info.approved = approved;
        storage::set_reexecutor(&e, &reexecutor, &info);
        storage::bump_instance(&e);

        ReexecutorApprovalChanged {
            reexecutor,
            approved,
        }
        .publish(&e);
        Ok(())
    }

    /// Adds a reviewed task program that new submissions may commit to
    /// (#496). Without this list an agent could commit a program that ignores
    /// its input and always returns the claimed output, and a proof of that
    /// program would "prove" a lie.
    ///
    /// Like the re-executor allowlist, this power is additive and never
    /// decides a verdict: it only gates which programs *new* submissions may
    /// commit to. An id that is registered, or was retired, is refused with
    /// `ImageAlreadyRegistered`, so a retired program cannot quietly come
    /// back; a rebuilt program has a new image ID anyway.
    pub fn register_task_program(
        e: Env,
        admin: Address,
        image_id: BytesN<32>,
        name: Symbol,
    ) -> Result<(), Error> {
        require_admin(&e, &admin)?;
        if storage::get_task_program(&e, &image_id).is_some() {
            return Err(Error::ImageAlreadyRegistered);
        }
        storage::set_task_program(&e, &image_id, true);
        storage::bump_instance(&e);

        TaskProgramRegistered { image_id, name }.publish(&e);
        Ok(())
    }

    /// Stops new submissions from committing to `image_id`. A submission that
    /// already committed to it keeps its `image_id` and can still be settled
    /// by proof: that path reads the submission's committed id, never this
    /// list, so retiring changes no in-flight dispute.
    pub fn retire_task_program(e: Env, admin: Address, image_id: BytesN<32>) -> Result<(), Error> {
        require_admin(&e, &admin)?;
        if storage::get_task_program(&e, &image_id) != Some(true) {
            return Err(Error::ImageNotRegistered);
        }
        storage::set_task_program(&e, &image_id, false);
        storage::bump_instance(&e);

        TaskProgramRetired { image_id }.publish(&e);
        Ok(())
    }

    /// Whether new submissions may commit to `image_id`: registered and not retired.
    pub fn is_task_program(e: Env, image_id: BytesN<32>) -> bool {
        storage::get_task_program(&e, &image_id) == Some(true)
    }

    /// First half of handing the admin role to another address. Nothing
    /// changes hands until that address calls `accept_admin`, so a mistyped
    /// address cannot take the role: it can only fail to accept. A later
    /// proposal replaces this one.
    ///
    /// Like every admin entrypoint, this reads and writes no submission,
    /// challenge or vote. Whoever holds the role, it decides no verdict.
    pub fn propose_admin(e: Env, admin: Address, new_admin: Address) -> Result<(), Error> {
        require_admin(&e, &admin)?;
        storage::set_pending_admin(&e, &new_admin);
        storage::bump_instance(&e);

        AdminProposed {
            proposed_admin: new_admin,
            admin,
        }
        .publish(&e);
        Ok(())
    }

    /// Second half: the proposed address takes the role. Only that address
    /// can call this and it has to sign, which shows its key is held before
    /// the old admin gives the role up. The treasury does not move with the
    /// role: forfeits keep going where they went until `set_treasury`.
    pub fn accept_admin(e: Env, new_admin: Address) -> Result<(), Error> {
        let old_admin = storage::get_admin(&e).ok_or(Error::NotInitialized)?;
        let pending = storage::get_pending_admin(&e).ok_or(Error::NoPendingAdmin)?;
        new_admin.require_auth();
        if new_admin != pending {
            return Err(Error::NotPendingAdmin);
        }
        storage::set_admin(&e, &new_admin);
        storage::clear_pending_admin(&e);
        storage::bump_instance(&e);

        AdminChanged {
            new_admin,
            old_admin,
        }
        .publish(&e);
        Ok(())
    }

    /// Admin-gated: the account forfeited agent bonds and slashed stake are
    /// paid to from now on, submissions already in flight included. It
    /// changes who receives the treasury's share and nothing else: no
    /// verdict, no amount, and no payment already made. The account must be
    /// able to receive the bond asset, because a settlement that cannot pay
    /// it fails.
    pub fn set_treasury(e: Env, admin: Address, treasury: Address) -> Result<(), Error> {
        require_admin(&e, &admin)?;
        let old_treasury = storage::get_treasury(&e).ok_or(Error::NotInitialized)?;
        storage::set_treasury(&e, &treasury);
        storage::bump_instance(&e);

        TreasuryChanged {
            new_treasury: treasury,
            old_treasury,
        }
        .publish(&e);
        Ok(())
    }

    pub fn submit(
        e: Env,
        agent: Address,
        escrow_ref: BytesN<32>,
        escrow_value: i128,
        task_type: TaskType,
        input_hash: BytesN<32>,
        output_hash: BytesN<32>,
        bond: i128,
        // The RISC Zero image ID of the Rust task program that produced the
        // output, so a dispute can later be settled by a proof of *that*
        // program and no other (#495). Taken as the 32 bytes the verifier
        // expects, in the byte order `prover/JOURNAL.md` documents, and stored
        // as given. `None` keeps the submission on the optimistic path only.
        image_id: Option<BytesN<32>>,
    ) -> Result<u64, Error> {
        agent.require_auth();
        if escrow_value <= 0 {
            return Err(Error::InvalidEscrowValue);
        }
        // All zeros is what a re-executor reports when it could not produce
        // an output at all; a claim of it would make that honest "no output"
        // vote indistinguishable from agreement with the claim.
        if output_hash == BytesN::from_array(&e, &[0u8; 32]) {
            return Err(Error::InvalidOutputHash);
        }
        // v1 only covers deterministic-replayable and statistically
        // spot-checkable retrieval tasks (PRD §5/§3 scope). Open-ended/
        // subjective tasks have no on-chain verification path in Phase 1.
        if matches!(task_type, TaskType::Unverifiable) {
            return Err(Error::InvalidTaskType);
        }
        // Retrieval work depends on a live web response, which no program run
        // can reproduce, so it stays optimistic. Checked before any token moves.
        if image_id.is_some() && matches!(task_type, TaskType::Retrieval) {
            return Err(Error::ImageNotAllowedForTask);
        }
        // Only a reviewed program may be committed to (#496). Also before any
        // token moves.
        if let Some(image_id) = &image_id {
            if storage::get_task_program(&e, image_id) != Some(true) {
                return Err(Error::ImageNotRegistered);
            }
        }
        let cfg = storage::get_config(&e).ok_or(Error::NotInitialized)?;
        let bond_asset = storage::get_bond_asset(&e).ok_or(Error::NotInitialized)?;

        // The proportional minimum rounds down to zero for a tiny
        // escrow_value; a submission with nothing at stake is not bonded.
        let min_bond = checked_bps(escrow_value, cfg.agent_bond_min_bps)?;
        if bond <= 0 || bond < min_bond {
            return Err(Error::BondTooLow);
        }

        // Freeze the proof verifier now (#499): the dispute later uses this
        // address, never a fresh registry read, so a registry admin cannot
        // swap in a verifier that accepts anything. Only a provable submission
        // reads the registry, and before any token moves.
        let proof_verifier = match &image_id {
            Some(_) => {
                let registry = storage::get_registry(&e).ok_or(Error::NotInitialized)?;
                Some(
                    VerifierRegistryClient::new(&e, &registry)
                        .get_verifier(&RISC0_GROTH16)
                        .ok_or(Error::VerifierNotRegistered)?,
                )
            }
            None => None,
        };

        let contract_address = e.current_contract_address();
        let token = soroban_sdk::token::TokenClient::new(&e, &bond_asset);
        token.transfer(&agent, contract_address, &bond);
        storage::bump_instance(&e);

        let window_s = if escrow_value < cfg.window_tier_small_ceiling {
            cfg.window_tier_small_s
        } else {
            cfg.window_tier_large_s
        };

        let id = storage::next_submission_id(&e);
        let record = SubmissionRecord {
            id,
            agent: agent.clone(),
            escrow_ref: escrow_ref.clone(),
            escrow_value,
            task_type,
            input_hash,
            claimed_output_hash: output_hash,
            bond_amount: bond,
            submitted_at: e.ledger().timestamp(),
            challenge_window_s: window_s,
            verdict: Verdict::Pending,
            finalized: false,
            match_votes: 0,
            mismatch_votes: 0,
            bonded_weight_matched: 0,
            bonded_weight_mismatched: 0,
            resolution_method: ResolutionMethod::None,
            cfg_quorum_min_reexecutors: cfg.quorum_min_reexecutors,
            cfg_quorum_supermajority_bps: cfg.quorum_supermajority_bps,
            cfg_slash_split_challenger_bps: cfg.slash_split_challenger_bps,
            cfg_challenger_bond_min_bps: cfg.challenger_bond_min_bps,
            cfg_reexecutor_slash_bps: cfg.reexecutor_slash_bps,
            cfg_voter_reward_bps: cfg.voter_reward_bps,
        };
        storage::set_submission(&e, id, &record);

        SubmissionCreated {
            submission_id: id,
            agent,
            escrow_ref,
            escrow_value,
            bond,
        }
        .publish(&e);

        if let Some(image_id) = image_id {
            // `submit` is the only writer: a fresh id has no image yet, and
            // nothing else ever sets one, so the commitment is fixed for good.
            storage::set_image_id(&e, id, &image_id);
            ProgramCommitted {
                submission_id: id,
                image_id,
            }
            .publish(&e);
        }
        if let Some(verifier) = proof_verifier {
            storage::set_proof_verifier(&e, id, &verifier);
        }

        Ok(id)
    }

    /// Also serves as a stake top-up for an already-registered reexecutor.
    pub fn register_reexecutor(
        e: Env,
        reexecutor: Address,
        stake_amount: i128,
    ) -> Result<(), Error> {
        reexecutor.require_auth();
        if stake_amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        let cfg = storage::get_config(&e).ok_or(Error::NotInitialized)?;
        let bond_asset = storage::get_bond_asset(&e).ok_or(Error::NotInitialized)?;

        let existing = storage::get_reexecutor(&e, &reexecutor);
        let (prior_stake, joined_at, open_attestations, approved) = match &existing {
            Some(info) => (
                info.stake_amount,
                info.joined_at,
                info.open_attestations,
                info.approved,
            ),
            None => (0, e.ledger().timestamp(), 0, false),
        };
        let new_stake = prior_stake
            .checked_add(stake_amount)
            .ok_or(Error::Overflow)?;

        let contract_address = e.current_contract_address();
        let token = soroban_sdk::token::TokenClient::new(&e, &bond_asset);
        token.transfer(&reexecutor, contract_address, &stake_amount);

        let info = ReexecutorInfo {
            stake_amount: new_stake,
            active: new_stake >= cfg.min_stake_floor,
            joined_at,
            open_attestations,
            approved,
        };
        storage::set_reexecutor(&e, &reexecutor, &info);
        storage::bump_instance(&e);

        ReexecutorRegistered {
            reexecutor,
            stake_amount: new_stake,
            active: info.active,
        }
        .publish(&e);
        Ok(())
    }

    /// Blocked entirely while any of this reexecutor's attestations sit on a
    /// not-yet-finalized submission — see release_attestation_lock. A vote is
    /// weighted by the full stake at the moment it is cast, but a slash takes a
    /// share of the stake at slash time, so any stake allowed to leave before
    /// then would be weight that was never at risk. A reexecutor with zero
    /// open attestations may withdraw in full, deactivating themselves.
    pub fn withdraw_stake(e: Env, reexecutor: Address, amount: i128) -> Result<(), Error> {
        reexecutor.require_auth();
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        let cfg = storage::get_config(&e).ok_or(Error::NotInitialized)?;
        let bond_asset = storage::get_bond_asset(&e).ok_or(Error::NotInitialized)?;
        let mut info =
            storage::get_reexecutor(&e, &reexecutor).ok_or(Error::ReexecutorNotActive)?;

        let new_stake = info
            .stake_amount
            .checked_sub(amount)
            .ok_or(Error::Overflow)?;
        if new_stake < 0 {
            return Err(Error::InvalidAmount);
        }
        if info.open_attestations > 0 {
            return Err(Error::StakeLockedByOpenAttestation);
        }

        info.stake_amount = new_stake;
        info.active = new_stake >= cfg.min_stake_floor;
        storage::set_reexecutor(&e, &reexecutor, &info);
        storage::bump_instance(&e);

        let contract_address = e.current_contract_address();
        let token = soroban_sdk::token::TokenClient::new(&e, &bond_asset);
        token.transfer(&contract_address, reexecutor.clone(), &amount);

        ReexecutorStakeWithdrawn {
            reexecutor,
            new_stake,
            active: info.active,
        }
        .publish(&e);
        Ok(())
    }

    pub fn reexecutor_info(e: Env, reexecutor: Address) -> Option<ReexecutorInfo> {
        storage::get_reexecutor(&e, &reexecutor)
    }

    /// Any account with sufficient active stake may attest on any submission
    /// (off-chain assignment/scheduling is the backend's job, not an on-chain
    /// gate) — unless ConfigRecord::reexecutor_allowlist is on, in which case
    /// the admin must also have approved the account. One vote per
    /// (submission, reexecutor), enforced by the ReplayAttestation storage
    /// guard. Records the raw output hash alongside the vote for later
    /// off-chain audit; the contract itself only trusts the boolean `matched`
    /// claim plus bonded-majority economics.
    pub fn attest_replay(
        e: Env,
        reexecutor: Address,
        submission_id: u64,
        output_hash: BytesN<32>,
        matched: bool,
    ) -> Result<(), Error> {
        reexecutor.require_auth();
        let mut info =
            storage::get_reexecutor(&e, &reexecutor).ok_or(Error::ReexecutorNotActive)?;
        let cfg = storage::get_config(&e).ok_or(Error::NotInitialized)?;
        if !info.active || info.stake_amount < cfg.min_stake_floor {
            return Err(Error::ReexecutorNotActive);
        }
        if cfg.reexecutor_allowlist && !info.approved {
            return Err(Error::ReexecutorNotApproved);
        }
        if storage::get_attestation(&e, submission_id, &reexecutor).is_some() {
            return Err(Error::AlreadyAttested);
        }
        let mut sub =
            storage::get_submission(&e, submission_id).ok_or(Error::SubmissionNotFound)?;
        if sub.finalized {
            return Err(Error::ChallengeWindowClosed);
        }
        // With no challenge open, the verdict of a window is settled the moment
        // the window closes: finalize() only reads the tally, whenever somebody
        // calls it. A vote accepted after that would change a verdict that was
        // already decided, and the outcome would depend on who reached the
        // chain first. The deadline second is closed, as it is for
        // open_challenge and finalize.
        //
        // A challenged submission is the exception: resolve_challenge needs a
        // consensus, and that may only form after the window, so votes on it
        // are accepted until it is finalized.
        if storage::get_challenge(&e, submission_id).is_none()
            && e.ledger().timestamp() >= sub.submitted_at.saturating_add(sub.challenge_window_s)
        {
            return Err(Error::ChallengeWindowClosed);
        }
        // The agent being checked cannot vote on its own work.
        if reexecutor == sub.agent {
            return Err(Error::AgentCannotAttest);
        }
        // `matched` is the tally's only input, but the hash it was derived
        // from is public: a vote claiming a match must report the claimed
        // hash, and one claiming a mismatch must report a different one.
        if matched != (output_hash == sub.claimed_output_hash) {
            return Err(Error::VoteContradictsHash);
        }

        storage::mark_attested(&e, submission_id, &reexecutor, matched);
        // The stake this vote is tallied with below. A reward is shared by
        // this weight, not by whatever the stake is when it is paid.
        storage::set_vote_weight(&e, submission_id, &reexecutor, info.stake_amount);
        info.open_attestations = info.open_attestations.saturating_add(1);
        storage::set_reexecutor(&e, &reexecutor, &info);
        storage::bump_instance(&e);

        if matched {
            sub.match_votes += 1;
            sub.bonded_weight_matched = sub
                .bonded_weight_matched
                .checked_add(info.stake_amount)
                .ok_or(Error::Overflow)?;
        } else {
            sub.mismatch_votes += 1;
            sub.bonded_weight_mismatched = sub
                .bonded_weight_mismatched
                .checked_add(info.stake_amount)
                .ok_or(Error::Overflow)?;
        }
        storage::set_submission(&e, submission_id, &sub);

        ReplayAttested {
            submission_id,
            reexecutor,
            output_hash,
            matched,
        }
        .publish(&e);
        Ok(())
    }

    /// Attester with zero open (unresolved) attestations already withdraws
    /// freely; this permissionless bookkeeping call unlocks the counter once
    /// a given submission this reexecutor voted on has been finalized, without
    /// requiring the contract to enumerate all of a submission's attesters.
    ///
    /// A vote the verdict proved wrong is slashed here, before the lock comes
    /// off. The lock is the only thing keeping that stake in the contract, so
    /// releasing it first would let the voter withdraw ahead of the slash.
    pub fn release_attestation_lock(
        e: Env,
        submission_id: u64,
        reexecutor: Address,
    ) -> Result<(), Error> {
        let sub = storage::get_submission(&e, submission_id).ok_or(Error::SubmissionNotFound)?;
        if !sub.finalized {
            return Err(Error::SubmissionNotFinalized);
        }
        let recorded_vote = storage::get_attestation(&e, submission_id, &reexecutor)
            .ok_or(Error::PartyNotOnWrongSide)?;
        if storage::is_released(&e, submission_id, &reexecutor) {
            return Err(Error::AttestationAlreadyReleased);
        }
        let mut info =
            storage::get_reexecutor(&e, &reexecutor).ok_or(Error::ReexecutorNotActive)?;
        if wrong_vote(&sub) == Some(recorded_vote)
            && !storage::is_slashed(&e, submission_id, &reexecutor)
        {
            apply_slash(&e, &sub, &reexecutor, &mut info)?;
        }
        // A vote on the winning side of a consensus is paid its share of the
        // pool as it stands. claim_voter_reward() pays what is added later.
        pay_voter_reward(&e, &sub, &reexecutor, recorded_vote)?;
        info.open_attestations = info.open_attestations.saturating_sub(1);
        storage::set_reexecutor(&e, &reexecutor, &info);
        storage::mark_released(&e, submission_id, &reexecutor);
        storage::bump_instance(&e);
        AttestationLockReleased {
            submission_id,
            reexecutor,
            open_attestations: info.open_attestations,
        }
        .publish(&e);
        Ok(())
    }

    /// Bond-proportional, snapshotted at submit() time (invariant 5).
    pub fn open_challenge(
        e: Env,
        challenger: Address,
        submission_id: u64,
        bond: i128,
    ) -> Result<(), Error> {
        Self::open_challenge_inner(&e, challenger, submission_id, bond)
    }

    /// Everything open_challenge() does, the challenger's authorization
    /// included. Not an entrypoint: challenge_with_proof() shares it, so the
    /// two cannot disagree on who may challenge or when.
    fn open_challenge_inner(
        e: &Env,
        challenger: Address,
        submission_id: u64,
        bond: i128,
    ) -> Result<(), Error> {
        challenger.require_auth();
        let sub = storage::get_submission(e, submission_id).ok_or(Error::SubmissionNotFound)?;
        // The agent may not challenge its own submission, as it may not vote on
        // it (AgentCannotAttest). On a slash the challenger is paid a share of
        // the forfeited bond, so a self-challenge would hand part of that bond
        // back to the party that forfeited it, and it would take the one
        // challenge slot from an honest challenger. Only this address is
        // refused: another address the agent controls looks like anyone else.
        if challenger == sub.agent {
            return Err(Error::AgentCannotChallenge);
        }
        if sub.finalized {
            return Err(Error::ChallengeWindowClosed);
        }
        let now = e.ledger().timestamp();
        if now >= sub.submitted_at.saturating_add(sub.challenge_window_s) {
            return Err(Error::ChallengeWindowClosed);
        }
        if storage::get_challenge(e, submission_id).is_some() {
            return Err(Error::ChallengeAlreadyOpen);
        }
        // A challenge is a bet against an outcome that is still open. Once the
        // bonded votes already decide the submission, in either direction, a
        // challenger adds no information and takes no risk: after a mismatch
        // consensus they would collect the challenger's share of a slash that
        // was already certain. finalize() settles such a submission as it is.
        //
        // This is checked when the challenge is opened and not again: votes
        // cast afterwards still count, and may form the consensus that
        // resolve_challenge needs.
        //
        // A provable submission is still open to a challenge: there the votes
        // are not the last word, because a proof can contradict them (#509).
        if !is_provable(&e, submission_id) && consensus_outcome(&sub)?.is_some() {
            return Err(Error::ConsensusAlreadyReached);
        }
        let min_bond = checked_bps(sub.escrow_value, sub.cfg_challenger_bond_min_bps)?;
        // Mirrors submit(): the proportional minimum rounds down to zero for
        // a tiny escrow, and a challenge with nothing at stake is free.
        if bond <= 0 || bond < min_bond {
            return Err(Error::BondTooLow);
        }

        let bond_asset = storage::get_bond_asset(e).ok_or(Error::NotInitialized)?;
        let token = soroban_sdk::token::TokenClient::new(e, &bond_asset);
        token.transfer(&challenger, e.current_contract_address(), &bond);
        storage::bump_instance(e);

        let chal = ChallengeRecord {
            challenger: challenger.clone(),
            bond,
            opened_at: now,
            resolution: Resolution::None,
            resolution_method: ResolutionMethod::None,
        };
        storage::set_challenge(e, submission_id, &chal);

        ChallengeOpened {
            submission_id,
            challenger,
            bond,
        }
        .publish(e);
        Ok(())
    }

    /// Permissionless — every precondition is read from already-committed
    /// on-chain state (the bonded attestation tally), never from caller
    /// identity (invariant 2). Delegates the actual verdict-setting and fund
    /// movement to finalize(), which is the single idempotent writer of
    /// terminal state (invariant 3).
    ///
    /// Only re-execution consensus resolves a challenge here. `ZkProof` is
    /// refused: this entrypoint carries no proof. A proof arrives through
    /// resolve_challenge_with_proof(), which does.
    ///
    /// On a provable submission consensus has to wait for the proof period, one
    /// challenge window from the opening of the challenge (`ProofPeriodOpen`).
    pub fn resolve_challenge(
        e: Env,
        submission_id: u64,
        method: ResolutionMethod,
    ) -> Result<Verdict, Error> {
        let sub = storage::get_submission(&e, submission_id).ok_or(Error::SubmissionNotFound)?;
        let mut chal = storage::get_challenge(&e, submission_id).ok_or(Error::ChallengeNotFound)?;
        if chal.resolution != Resolution::None {
            return Err(Error::ChallengeAlreadyResolved);
        }

        // A proof takes time to make, and votes are quicker. Give it the first
        // claim, or a voting bloc could settle the challenge before anyone can
        // prove it wrong (#509). The period ends when finalize() may expire the
        // challenge, so it does not make a dispute longer than v1's.
        if method == ResolutionMethod::ReexecutionConsensus
            && is_provable(&e, submission_id)
            && e.ledger().timestamp() < chal.opened_at.saturating_add(sub.challenge_window_s)
        {
            return Err(Error::ProofPeriodOpen);
        }

        let resolution = match method {
            ResolutionMethod::ReexecutionConsensus => match consensus_outcome(&sub)? {
                Some(Verdict::Verified) => Resolution::Rejected,
                Some(Verdict::Slashed) => Resolution::Upheld,
                _ => return Err(Error::InsufficientConsensus),
            },
            _ => return Err(Error::InvalidResolutionMethod),
        };

        chal.resolution = resolution;
        chal.resolution_method = method;
        storage::set_challenge(&e, submission_id, &chal);

        ChallengeResolved {
            submission_id,
            resolution,
            method,
        }
        .publish(&e);

        Self::finalize(e, submission_id)
    }

    /// Settles an open challenge with a RISC Zero proof instead of a vote.
    /// Permissionless: the program (`image_id`), the input and the verifier
    /// were all fixed at submit(), so neither the caller, the admin nor the
    /// voters choose the outcome. A proof is accepted until the submission is
    /// finalized.
    ///
    /// `seal` is what the verifier takes (selector, then proof) and `journal`
    /// is the guest's 68 raw bytes. Cheap checks run first, and nothing is
    /// written until the verifier has accepted.
    ///
    /// A proven output that differs from the claim upholds the challenge; that
    /// includes "no output", which is all zeroes and never a valid claim.
    /// Reusing a proof on another submission with the same program and input
    /// is harmless, because it proves the same output.
    pub fn resolve_challenge_with_proof(
        e: Env,
        submission_id: u64,
        seal: Bytes,
        journal: Bytes,
    ) -> Result<Verdict, Error> {
        Self::resolve_with_proof_inner(e, submission_id, seal, journal)
    }

    /// Opens a challenge and settles it with a proof in one call, for a
    /// challenger who already holds the proof. It is open_challenge() followed
    /// by resolve_challenge_with_proof(), with the same checks, records,
    /// payments and events. Any error undoes the whole call: the bond stays
    /// with the challenger, no challenge is stored and no event is published.
    ///
    /// The bond is really at stake: a valid proof of the output the agent
    /// claimed verifies the agent, and the bond goes to them.
    ///
    /// A proof does not name its challenger. Whoever sees this call before it
    /// lands can copy the proof, challenge first and collect the challenger's
    /// share. Calling open_challenge() first takes the only challenge slot
    /// before the proof is shown, at the cost of a second transaction.
    pub fn challenge_with_proof(
        e: Env,
        challenger: Address,
        submission_id: u64,
        bond: i128,
        seal: Bytes,
        journal: Bytes,
    ) -> Result<Verdict, Error> {
        Self::open_challenge_inner(&e, challenger, submission_id, bond)?;
        Self::resolve_with_proof_inner(e, submission_id, seal, journal)
    }

    /// Everything resolve_challenge_with_proof() does. Not an entrypoint.
    fn resolve_with_proof_inner(
        e: Env,
        submission_id: u64,
        seal: Bytes,
        journal: Bytes,
    ) -> Result<Verdict, Error> {
        let sub = storage::get_submission(&e, submission_id).ok_or(Error::SubmissionNotFound)?;
        let mut chal = storage::get_challenge(&e, submission_id).ok_or(Error::ChallengeNotFound)?;
        if chal.resolution != Resolution::None {
            return Err(Error::ChallengeAlreadyResolved);
        }
        if sub.finalized {
            return Err(Error::ChallengeWindowClosed);
        }
        let image_id = storage::get_image_id(&e, submission_id).ok_or(Error::NotProofEligible)?;
        let verifier =
            storage::get_proof_verifier(&e, submission_id).ok_or(Error::VerifierNotRegistered)?;

        let proven = journal::decode(&e, &journal)?;
        if proven.input_hash != sub.input_hash {
            return Err(Error::JournalInputMismatch);
        }
        let digest = journal::digest(&e, &journal);
        verifier::verify_receipt(&e, &verifier, &seal, &image_id, &digest)?;

        let upheld = proven.output_hash != sub.claimed_output_hash;
        let resolution = if upheld {
            Resolution::Upheld
        } else {
            Resolution::Rejected
        };
        chal.resolution = resolution;
        chal.resolution_method = ResolutionMethod::ZkProof;
        storage::set_challenge(&e, submission_id, &chal);

        let proof = ProofRecord {
            image_id,
            journal_digest: digest,
            proven_output_hash: proven.output_hash,
            claimed_output_hash: sub.claimed_output_hash,
            verifier,
            upheld,
            verified_at: e.ledger().timestamp(),
        };
        storage::set_proof(&e, submission_id, &proof);
        ChallengeProven {
            submission_id,
            image_id: proof.image_id,
            journal_digest: proof.journal_digest,
            proven_output_hash: proof.proven_output_hash,
            claimed_output_hash: proof.claimed_output_hash,
            upheld,
        }
        .publish(&e);
        ChallengeResolved {
            submission_id,
            resolution,
            method: ResolutionMethod::ZkProof,
        }
        .publish(&e);

        Self::finalize(e, submission_id)
    }

    /// The sole writer of terminal submission state and the sole mover of the
    /// agent's bond. Idempotent: a repeat call after finalized=true is a pure
    /// read with zero storage writes and zero token transfers (invariant 3).
    /// Only ever auto-verifies before the window closes when a bonded
    /// consensus majority already exists and no challenge is open
    /// (invariant 1), and never for a provable submission: its consensus waits
    /// for the window to end, so that a proof can still contradict it (#509).
    ///
    /// Absent both a challenge and a consensus, a window-elapsed submission
    /// defaults to Verified per the PRD's optimistic-verification design (no
    /// challenge => no proof of fraud) — unless a re-executor reported a
    /// mismatch, in which case the work was contested without being settled
    /// and it expires as ExpiredUnverified instead. Either way the verdict is
    /// recorded as WindowElapsed, never as a consensus that did not happen.
    ///
    /// A challenge that nobody can resolve — re-executors never reached a
    /// bonded consensus within one further challenge window of it being
    /// opened — expires as ExpiredUnverified and releases both bonds, rather
    /// than freezing the agent's and challenger's funds forever. While a
    /// consensus does exist, the only way out is resolve_challenge().
    pub fn finalize(e: Env, submission_id: u64) -> Result<Verdict, Error> {
        let mut sub =
            storage::get_submission(&e, submission_id).ok_or(Error::SubmissionNotFound)?;
        if sub.finalized {
            return Ok(sub.verdict);
        }

        let (verdict, method) = if let Some(mut chal) = storage::get_challenge(&e, submission_id) {
            match chal.resolution {
                Resolution::None => {
                    let deadline = chal.opened_at.saturating_add(sub.challenge_window_s);
                    if e.ledger().timestamp() < deadline || consensus_outcome(&sub)?.is_some() {
                        return Ok(Verdict::Pending);
                    }
                    // Nobody resolved it in time. The record says so before
                    // anything is settled, so get_challenge() no longer
                    // shows an open challenge on a finalized submission.
                    chal.resolution = Resolution::Expired;
                    chal.resolution_method = ResolutionMethod::WindowElapsed;
                    storage::set_challenge(&e, submission_id, &chal);
                    ChallengeExpired { submission_id }.publish(&e);
                    (Verdict::ExpiredUnverified, ResolutionMethod::WindowElapsed)
                }
                Resolution::Upheld => (Verdict::Slashed, chal.resolution_method),
                Resolution::Rejected => (Verdict::Verified, chal.resolution_method),
                // Only the branch above writes this, in the call that also
                // marks the submission finalized, so the early return has
                // already answered. The arm keeps the match total.
                Resolution::Expired => {
                    (Verdict::ExpiredUnverified, ResolutionMethod::WindowElapsed)
                }
            }
        } else {
            let now = e.ledger().timestamp();
            let window_elapsed = now >= sub.submitted_at.saturating_add(sub.challenge_window_s);
            // Settling now would end the submission before anyone could
            // challenge the votes with a proof (#509).
            if !window_elapsed && is_provable(&e, submission_id) {
                return Ok(Verdict::Pending);
            }
            match consensus_outcome(&sub)? {
                Some(v) => (v, ResolutionMethod::ReexecutionConsensus),
                None if window_elapsed && sub.mismatch_votes > 0 => {
                    (Verdict::ExpiredUnverified, ResolutionMethod::WindowElapsed)
                }
                None if window_elapsed => (Verdict::Verified, ResolutionMethod::WindowElapsed),
                None => return Ok(Verdict::Pending),
            }
        };

        sub.verdict = verdict;
        sub.finalized = true;
        sub.resolution_method = method;
        let (to_agent, to_challenger, to_treasury) = settle(&e, &sub)?;
        storage::set_submission(&e, submission_id, &sub);
        storage::bump_instance(&e);
        Finalized {
            submission_id,
            verdict: sub.verdict,
        }
        .publish(&e);
        BondSettled {
            submission_id,
            to_agent,
            to_challenger,
            to_treasury,
        }
        .publish(&e);
        Ok(sub.verdict)
    }

    /// Permissionless, and the caller chooses nothing: every check derives
    /// from already-committed on-chain state, and the amount is the
    /// cfg_reexecutor_slash_bps share snapshotted at submit() time. The
    /// submission must have been finalized by ReexecutionConsensus or by a
    /// ZkProof verdict — a verdict that merely defaulted when the window
    /// elapsed proves nobody wrong — and the target's own recorded vote
    /// (stored at attest_replay time) must be on the side that the settlement
    /// proved wrong. There is no branch here, or anywhere in this contract,
    /// where the admin's address changes the outcome (invariant 2).
    ///
    /// release_attestation_lock() applies the same slash on its own, so this
    /// entrypoint is never required — it only lets anyone slash sooner.
    pub fn slash(e: Env, reexecutor: Address, submission_id: u64) -> Result<i128, Error> {
        if storage::is_slashed(&e, submission_id, &reexecutor) {
            return Err(Error::AlreadySlashed);
        }
        // Once the attestation lock has been released the vote is settled;
        // stake deposited afterwards must never be taken for an older vote.
        if storage::is_released(&e, submission_id, &reexecutor) {
            return Err(Error::AttestationAlreadyReleased);
        }
        let sub = storage::get_submission(&e, submission_id).ok_or(Error::SubmissionNotFound)?;
        if !sub.finalized {
            return Err(Error::SubmissionNotFinalized);
        }
        let wrong = wrong_vote(&sub).ok_or(Error::NotSlashable)?;
        let recorded_vote = storage::get_attestation(&e, submission_id, &reexecutor)
            .ok_or(Error::PartyNotOnWrongSide)?;
        if recorded_vote != wrong {
            return Err(Error::PartyNotOnWrongSide);
        }

        let mut info =
            storage::get_reexecutor(&e, &reexecutor).ok_or(Error::ReexecutorNotActive)?;
        let amount = apply_slash(&e, &sub, &reexecutor, &mut info)?;
        if amount == 0 {
            return Err(Error::NotSlashable);
        }
        storage::set_reexecutor(&e, &reexecutor, &info);
        storage::bump_instance(&e);
        Ok(amount)
    }

    /// Pays a winning voter what it is owed from the reward pool and has not
    /// drawn yet, and returns the amount (0 when there is nothing to pay).
    /// release_attestation_lock() already pays the share of the pool as it
    /// stands then; this is for what a later slash of a wrong voter adds.
    /// Permissionless: the money only ever goes to the voter, and every
    /// input is state the contract already holds.
    pub fn claim_voter_reward(
        e: Env,
        submission_id: u64,
        reexecutor: Address,
    ) -> Result<i128, Error> {
        let sub = storage::get_submission(&e, submission_id).ok_or(Error::SubmissionNotFound)?;
        if !sub.finalized {
            return Err(Error::SubmissionNotFinalized);
        }
        let recorded_vote = match storage::get_attestation(&e, submission_id, &reexecutor) {
            Some(vote) => vote,
            None => return Ok(0),
        };
        let paid = pay_voter_reward(&e, &sub, &reexecutor, recorded_vote)?;
        storage::bump_instance(&e);
        Ok(paid)
    }

    /// What has been set aside for the winning voters of a submission so far.
    pub fn get_reward_pool(e: Env, id: u64) -> i128 {
        storage::get_reward_pool(&e, id)
    }

    pub fn get_submission(e: Env, id: u64) -> Option<SubmissionRecord> {
        storage::get_submission(&e, id)
    }

    /// The task program's image ID that `submit` committed, or `None` when the
    /// submission committed none (or does not exist). Read-only: nothing can
    /// change it after `submit`.
    pub fn get_image_id(e: Env, id: u64) -> Option<BytesN<32>> {
        storage::get_image_id(&e, id)
    }

    /// The verifier contract frozen for a provable submission at `submit`
    /// (#499), or `None` if it committed no `image_id`. A dispute on that
    /// submission is verified by this address, whatever the registry says now.
    pub fn get_proof_verifier(e: Env, id: u64) -> Option<Address> {
        storage::get_proof_verifier(&e, id)
    }

    pub fn get_challenge(e: Env, id: u64) -> Option<ChallengeRecord> {
        storage::get_challenge(&e, id)
    }

    /// The proof that settled the submission's challenge (#500), or `None` if
    /// no proof did.
    pub fn get_proof(e: Env, id: u64) -> Option<ProofRecord> {
        storage::get_proof(&e, id)
    }

    pub fn get_config(e: Env) -> Option<ConfigRecord> {
        storage::get_config(&e)
    }

    pub fn get_admin(e: Env) -> Option<Address> {
        storage::get_admin(&e)
    }

    /// The address a `propose_admin` is waiting on, if there is one.
    pub fn get_pending_admin(e: Env) -> Option<Address> {
        storage::get_pending_admin(&e)
    }

    /// The account forfeited bonds and slashed stake are paid to.
    pub fn get_treasury(e: Env) -> Option<Address> {
        storage::get_treasury(&e)
    }

    /// The ZkVerifierRegistry set at construction (#499).
    pub fn get_registry(e: Env) -> Option<Address> {
        storage::get_registry(&e)
    }

    /// The token every bond and stake is paid in. It is set by the constructor
    /// and never changes, so a client can read it once to know which token it
    /// is about to move, and a backend can check it is configured for the
    /// same one.
    pub fn get_bond_asset(e: Env) -> Option<Address> {
        storage::get_bond_asset(&e)
    }
}

#[cfg(test)]
mod test;
