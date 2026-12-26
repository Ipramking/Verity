#![cfg(test)]
//! Stateful property test over the whole EscrowGate lifecycle.
//!
//! Each case builds a gate with 3-8 re-executors, then applies a random
//! sequence of 20-80 actions over 1-4 submissions: `submit`,
//! `register_reexecutor`, `withdraw_stake`, `attest_replay`, `open_challenge`,
//! `resolve_challenge`, `finalize`, `release_attestation_lock`, `slash`,
//! `claim_voter_reward`, `update_config` and time advances. Every action goes
//! through the `try_` client, so a refused call is allowed and the host rolls
//! it back. The only shadow state is which submission ids exist, so that
//! actions pick plausible arguments. The contract stays the oracle for
//! outcomes, and the invariants are checked against its reads after every step:
//!
//! 1. Conservation: the gate's token balance is exactly every re-executor's
//!    stake, plus the agent and challenger bonds of every unfinalized
//!    submission, plus what every reward pool still holds (pool minus what was
//!    paid from it).
//! 2. Finality: once finalized, a submission's verdict and method never
//!    change, and a later `finalize` moves no tokens. A submission's
//!    snapshotted config never changes either, whatever `update_config` does.
//! 3. No early verify: a submission finalized `Verified` before its window
//!    ended had a bonded match supermajority, and a `Slashed` one always had a
//!    bonded mismatch supermajority (checked by an independent reference rule).
//! 4. Slash discipline: a re-executor's stake goes down only through its own
//!    `withdraw_stake`, or through one slash, of exactly the snapshotted share,
//!    on a vote that a consensus proved wrong. It goes up only through its own
//!    `register_reexecutor`.
//! 5. Refusals are no-ops: an `Err` leaves the whole ledger as it was, every
//!    token balance, stake and record included (compared entry by entry, so
//!    this needs no extra contract calls).
//!
//! 64 cases by default. For a deep run:
//!
//! ```text
//! PROPTEST_CASES=5000 cargo test --locked --release -p escrow-gate proptest_lifecycle
//! ```

use crate::{storage, EscrowGate, EscrowGateClient};
use proptest::prelude::*;
use soroban_sdk::{
    testutils::{Address as _, Ledger as _},
    token,
    xdr::{LedgerEntry, LedgerKey},
    Address, BytesN, Env,
};
use verity_common::{ConfigRecord, ResolutionMethod, TaskType, Verdict};

const XLM: i128 = 10_000_000;
const FUNDS: i128 = 1_000_000 * XLM;
const CLAIMED: [u8; 32] = [3u8; 32];
const OTHER: [u8; 32] = [9u8; 32];

fn base_config() -> ConfigRecord {
    ConfigRecord {
        min_stake_floor: 50 * XLM,
        quorum_min_reexecutors: 2,
        quorum_supermajority_bps: 6600,
        agent_bond_min_bps: 500,
        challenger_bond_min_bps: 500,
        window_tier_small_ceiling: 1000 * XLM,
        window_tier_small_s: 3600,
        window_tier_large_s: 7200,
        slash_split_challenger_bps: 2000,
        reexecutor_slash_bps: 1000,
        voter_reward_bps: 1000,
        reexecutor_allowlist: false,
    }
}

/// Cases from `PROPTEST_CASES`, 64 when it is unset. `with_cases` alone
/// would ignore the variable.
fn cases() -> u32 {
    std::env::var("PROPTEST_CASES")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(64)
}

#[derive(Clone, Debug)]
enum Action {
    Submit {
        agent: u8,
        escrow_xlm: u32,
        bond_bps: u32,
    },
    Register {
        rex: u8,
        stake_xlm: u32,
    },
    Withdraw {
        rex: u8,
        amount_xlm: u32,
        all: bool,
    },
    /// `as_agent` votes as an agent instead, so voting on one's own work is
    /// tried too. `honest_hash: false` reports a hash that contradicts
    /// `matched`.
    Attest {
        rex: u8,
        sub: u8,
        matched: bool,
        honest_hash: bool,
        as_agent: bool,
    },
    /// `as_agent` challenges as an agent instead of a challenger.
    Challenge {
        who: u8,
        sub: u8,
        bond_bps: u32,
        as_agent: bool,
    },
    Resolve {
        sub: u8,
        zk: bool,
    },
    Finalize {
        sub: u8,
    },
    Release {
        sub: u8,
        rex: u8,
    },
    Slash {
        sub: u8,
        rex: u8,
    },
    Claim {
        sub: u8,
        rex: u8,
    },
    UpdateConfig {
        split_bps: u32,
        reward_bps: u32,
        slash_bps: u32,
        quorum: u32,
        supermajority_bps: u32,
        floor_xlm: u32,
    },
    Advance {
        secs: u64,
    },
}

/// Weighted so that most runs reach every outcome: votes are the commonest
/// step, time mostly moves in steps shorter than a window, few withdrawals
/// empty a stake, and calls that are always refused (an agent voting on or
/// challenging its own work, a contradicting hash) stay rare.
fn action() -> impl Strategy<Value = Action> {
    prop_oneof![
        2 => (any::<u8>(), 1u32..2000, 0u32..2000)
            .prop_map(|(agent, escrow_xlm, bond_bps)| Action::Submit { agent, escrow_xlm, bond_bps }),
        2 => (any::<u8>(), 1u32..1000).prop_map(|(rex, stake_xlm)| Action::Register { rex, stake_xlm }),
        1 => (any::<u8>(), 1u32..1000, prop::bool::weighted(0.2))
            .prop_map(|(rex, amount_xlm, all)| Action::Withdraw { rex, amount_xlm, all }),
        12 => (any::<u8>(), any::<u8>(), any::<bool>(), prop::bool::weighted(0.97), prop::bool::weighted(0.03))
            .prop_map(|(rex, sub, matched, honest_hash, as_agent)| Action::Attest { rex, sub, matched, honest_hash, as_agent }),
        3 => (any::<u8>(), any::<u8>(), 300u32..2000, prop::bool::weighted(0.05))
            .prop_map(|(who, sub, bond_bps, as_agent)| Action::Challenge { who, sub, bond_bps, as_agent }),
        3 => (any::<u8>(), prop::bool::weighted(0.1)).prop_map(|(sub, zk)| Action::Resolve { sub, zk }),
        3 => any::<u8>().prop_map(|sub| Action::Finalize { sub }),
        6 => (any::<u8>(), any::<u8>()).prop_map(|(sub, rex)| Action::Release { sub, rex }),
        2 => (any::<u8>(), any::<u8>()).prop_map(|(sub, rex)| Action::Slash { sub, rex }),
        2 => (any::<u8>(), any::<u8>()).prop_map(|(sub, rex)| Action::Claim { sub, rex }),
        1 => (0u32..=10_000, 0u32..=10_000, 0u32..=10_000, 0u32..5, 4000u32..=10_000, 0u32..100).prop_map(
            |(split_bps, reward_bps, slash_bps, quorum, supermajority_bps, floor_xlm)| Action::UpdateConfig {
                split_bps,
                reward_bps,
                slash_bps,
                quorum,
                supermajority_bps,
                floor_xlm,
            }
        ),
        3 => prop_oneof![4 => 1u64..900, 1 => 900u64..8000].prop_map(|secs| Action::Advance { secs }),
    ]
}

type Entries = Vec<(Box<LedgerKey>, (Box<LedgerEntry>, Option<u32>))>;

/// Everything the invariants read, taken after every step.
struct Observed {
    now: u64,
    gate_balance: i128,
    /// Every ledger entry: token balances, the gate's storage, TTLs.
    ledger: Entries,
    /// Each re-executor's stake (0 before it registers).
    stakes: Vec<i128>,
    subs: Vec<SubState>,
}

#[derive(Clone, Debug, PartialEq)]
struct SubState {
    id: u64,
    finalized: bool,
    verdict: Verdict,
    method: ResolutionMethod,
    submitted_at: u64,
    window_s: u64,
    bond: i128,
    challenge_bond: Option<i128>,
    match_votes: u32,
    mismatch_votes: u32,
    weight_matched: i128,
    weight_mismatched: i128,
    /// (quorum_min, supermajority, split, challenger_bond_min, slash, reward)
    cfg: (u32, u32, u32, u32, u32, u32),
    pool: i128,
    /// Per re-executor: (recorded vote, reward paid, slashed), read once the
    /// submission is finalized (none of them can be set before).
    votes: Vec<(Option<bool>, i128, bool)>,
}

struct Run {
    e: Env,
    gate: Address,
    token: Address,
    treasury: Address,
    rexes: Vec<Address>,
    agents: Vec<Address>,
    challengers: Vec<Address>,
    subs: Vec<u64>,
    max_subs: usize,
}

impl Run {
    fn new(stakes: &[u32], max_subs: usize) -> Run {
        let e = Env::default();
        e.mock_all_auths();
        e.ledger().set_timestamp(1_000_000);
        let admin = Address::generate(&e);
        let sac = e.register_stellar_asset_contract_v2(admin.clone());
        let mint = token::StellarAssetClient::new(&e, &sac.address());
        let gate = e.register(EscrowGate, (admin.clone(), sac.address(), base_config()));
        let actors = |n: usize| -> Vec<Address> {
            (0..n)
                .map(|_| {
                    let a = Address::generate(&e);
                    mint.mint(&a, &FUNDS);
                    a
                })
                .collect()
        };
        let rexes = actors(stakes.len());
        let agents = actors(2);
        let challengers = actors(2);
        let run = Run {
            e: e.clone(),
            gate,
            token: sac.address(),
            // The constructor makes the admin the treasury.
            treasury: admin,
            rexes,
            agents,
            challengers,
            subs: Vec::new(),
            max_subs,
        };
        for (rex, stake) in run.rexes.iter().zip(stakes) {
            run.client()
                .register_reexecutor(rex, &(*stake as i128 * XLM));
        }
        run
    }

    fn client(&self) -> EscrowGateClient<'_> {
        EscrowGateClient::new(&self.e, &self.gate)
    }

    fn pick<'a>(&self, list: &'a [Address], i: u8) -> &'a Address {
        &list[i as usize % list.len()]
    }

    fn sub(&self, i: u8) -> u64 {
        // About one pick in 32 names a submission that does not exist.
        match self.subs.last() {
            Some(last) if i < 8 => last + 1,
            Some(_) => self.subs[i as usize % self.subs.len()],
            None => 0,
        }
    }

    /// Reads the gate's storage directly, in one contract frame: going through
    /// the client for each read costs a full invocation.
    ///
    /// The per-voter entries (vote, reward paid, slashed) only matter once a
    /// submission is finalized, and after that only an action naming that
    /// submission can change them. They are read when it finalizes and again
    /// whenever a step targets it, and carried over from `prev` otherwise; the
    /// gate's balance is read fresh every step, so a token moved behind a
    /// carried-over entry still breaks conservation.
    fn observe(&self, prev: Option<&Observed>, touched: Option<u64>) -> Observed {
        let token = token::Client::new(&self.e, &self.token);
        let e = &self.e;
        let (stakes, subs) = e.as_contract(&self.gate, || {
            let stakes = self
                .rexes
                .iter()
                .map(|rex| {
                    storage::get_reexecutor(e, rex)
                        .map(|i| i.stake_amount)
                        .unwrap_or(0)
                })
                .collect();
            let subs = self
                .subs
                .iter()
                .map(|&id| {
                    let r = storage::get_submission(e, id).expect("a created submission exists");
                    let carried = prev
                        .and_then(|p| p.subs.iter().find(|s| s.id == id && s.finalized))
                        .filter(|_| touched != Some(id))
                        .map(|s| s.votes.clone());
                    let votes = match (r.finalized, carried) {
                        (false, _) => vec![(None, 0, false); self.rexes.len()],
                        (true, Some(votes)) => votes,
                        (true, None) => self
                            .rexes
                            .iter()
                            .map(|rex| {
                                (
                                    storage::get_attestation(e, id, rex),
                                    storage::get_reward_paid(e, id, rex),
                                    storage::is_slashed(e, id, rex),
                                )
                            })
                            .collect(),
                    };
                    SubState {
                        id,
                        finalized: r.finalized,
                        verdict: r.verdict,
                        method: r.resolution_method,
                        submitted_at: r.submitted_at,
                        window_s: r.challenge_window_s,
                        bond: r.bond_amount,
                        // Only an unfinalized submission still holds a challenge bond.
                        challenge_bond: if r.finalized {
                            None
                        } else {
                            storage::get_challenge(e, id).map(|c| c.bond)
                        },
                        match_votes: r.match_votes,
                        mismatch_votes: r.mismatch_votes,
                        weight_matched: r.bonded_weight_matched,
                        weight_mismatched: r.bonded_weight_mismatched,
                        cfg: (
                            r.cfg_quorum_min_reexecutors,
                            r.cfg_quorum_supermajority_bps,
                            r.cfg_slash_split_challenger_bps,
                            r.cfg_challenger_bond_min_bps,
                            r.cfg_reexecutor_slash_bps,
                            r.cfg_voter_reward_bps,
                        ),
                        // Set aside only when a submission finalizes, or by a slash after.
                        pool: if r.finalized {
                            storage::get_reward_pool(e, id)
                        } else {
                            0
                        },
                        votes,
                    }
                })
                .collect();
            (stakes, subs)
        });
        Observed {
            now: e.ledger().timestamp(),
            gate_balance: token.balance(&self.gate),
            ledger: e.to_ledger_snapshot().ledger_entries,
            stakes,
            subs,
        }
    }

    /// Applies one action and says whether the contract accepted it.
    fn apply(&mut self, action: &Action) -> bool {
        let c = self.client();
        match *action {
            Action::Submit {
                agent,
                escrow_xlm,
                bond_bps,
            } => {
                if self.subs.len() >= self.max_subs {
                    return false;
                }
                let escrow = escrow_xlm as i128 * XLM;
                let bond = escrow * bond_bps as i128 / 10_000;
                let res = c.try_submit(
                    self.pick(&self.agents, agent),
                    &BytesN::from_array(&self.e, &[1u8; 32]),
                    &escrow,
                    &TaskType::Deterministic,
                    &BytesN::from_array(&self.e, &[2u8; 32]),
                    &BytesN::from_array(&self.e, &CLAIMED),
                    &bond,
                );
                match res {
                    Ok(Ok(id)) => {
                        self.subs.push(id);
                        true
                    }
                    _ => false,
                }
            }
            Action::Register { rex, stake_xlm } => c
                .try_register_reexecutor(self.pick(&self.rexes, rex), &(stake_xlm as i128 * XLM))
                .is_ok(),
            Action::Withdraw {
                rex,
                amount_xlm,
                all,
            } => {
                let rex = self.pick(&self.rexes, rex);
                let amount = if all {
                    c.reexecutor_info(rex).map(|i| i.stake_amount).unwrap_or(0)
                } else {
                    amount_xlm as i128 * XLM
                };
                c.try_withdraw_stake(rex, &amount).is_ok()
            }
            Action::Attest {
                rex,
                sub,
                matched,
                honest_hash,
                as_agent,
            } => {
                let hash = if matched == honest_hash {
                    CLAIMED
                } else {
                    OTHER
                };
                let voter = if as_agent {
                    self.pick(&self.agents, rex)
                } else {
                    self.pick(&self.rexes, rex)
                };
                c.try_attest_replay(
                    voter,
                    &self.sub(sub),
                    &BytesN::from_array(&self.e, &hash),
                    &matched,
                )
                .is_ok()
            }
            Action::Challenge {
                who,
                sub,
                bond_bps,
                as_agent,
            } => {
                let id = self.sub(sub);
                let escrow = c.get_submission(&id).map(|s| s.escrow_value).unwrap_or(XLM);
                let bond = escrow * bond_bps as i128 / 10_000;
                let challenger = if as_agent {
                    self.pick(&self.agents, who)
                } else {
                    self.pick(&self.challengers, who)
                };
                c.try_open_challenge(challenger, &id, &bond).is_ok()
            }
            Action::Resolve { sub, zk } => {
                let method = if zk {
                    ResolutionMethod::ZkProof
                } else {
                    ResolutionMethod::ReexecutionConsensus
                };
                c.try_resolve_challenge(&self.sub(sub), &method).is_ok()
            }
            Action::Finalize { sub } => c.try_finalize(&self.sub(sub)).is_ok(),
            Action::Release { sub, rex } => c
                .try_release_attestation_lock(&self.sub(sub), self.pick(&self.rexes, rex))
                .is_ok(),
            Action::Slash { sub, rex } => c
                .try_slash(self.pick(&self.rexes, rex), &self.sub(sub))
                .is_ok(),
            Action::Claim { sub, rex } => c
                .try_claim_voter_reward(&self.sub(sub), self.pick(&self.rexes, rex))
                .is_ok(),
            Action::UpdateConfig {
                split_bps,
                reward_bps,
                slash_bps,
                quorum,
                supermajority_bps,
                floor_xlm,
            } => {
                let cfg = ConfigRecord {
                    slash_split_challenger_bps: split_bps,
                    voter_reward_bps: reward_bps,
                    reexecutor_slash_bps: slash_bps,
                    quorum_min_reexecutors: quorum,
                    quorum_supermajority_bps: supermajority_bps,
                    min_stake_floor: floor_xlm as i128 * XLM,
                    ..base_config()
                };
                c.try_update_config(&self.treasury, &cfg).is_ok()
            }
            Action::Advance { secs } => {
                self.e
                    .ledger()
                    .set_timestamp(self.e.ledger().timestamp() + secs);
                true
            }
        }
    }

    fn rex_index(&self, i: u8) -> usize {
        i as usize % self.rexes.len()
    }
}

/// The bonded-supermajority rule, written apart from `consensus_outcome`.
fn reference_consensus(s: &SubState) -> Option<Verdict> {
    let (quorum, supermajority, ..) = s.cfg;
    if s.match_votes + s.mismatch_votes < quorum {
        return None;
    }
    let total = s.weight_matched + s.weight_mismatched;
    if total <= 0 {
        return None;
    }
    if s.weight_matched * 10_000 >= total * supermajority as i128 {
        return Some(Verdict::Verified);
    }
    if s.weight_mismatched * 10_000 >= total * supermajority as i128 {
        return Some(Verdict::Slashed);
    }
    None
}

/// The first ledger entry that differs, briefly, or None when they are equal.
fn ledger_diff(before: &Entries, after: &Entries) -> Option<String> {
    if before == after {
        return None;
    }
    let brief = |x: &dyn std::fmt::Debug| format!("{x:?}").chars().take(400).collect::<String>();
    if before.len() != after.len() {
        return Some(format!("{} entries became {}", before.len(), after.len()));
    }
    before
        .iter()
        .zip(after)
        .find(|(b, a)| b != a)
        .map(|(b, a)| format!("{} became {}", brief(b), brief(a)))
}

fn check(step: usize, action: &Action, ok: bool, before: &Observed, after: &Observed, run: &Run) {
    let at = || format!("step {step}, {action:?} (accepted: {ok})");

    // 1. Conservation.
    let stakes: i128 = after.stakes.iter().sum();
    let bonds: i128 = after
        .subs
        .iter()
        .filter(|s| !s.finalized)
        .map(|s| s.bond + s.challenge_bond.unwrap_or(0))
        .sum();
    let mut pools = 0i128;
    for s in &after.subs {
        let paid: i128 = s.votes.iter().map(|v| v.1).sum();
        assert!(
            s.pool >= paid,
            "{}: submission {} paid {paid} from a pool of {}",
            at(),
            s.id,
            s.pool
        );
        pools += s.pool - paid;
    }
    assert_eq!(
        after.gate_balance,
        stakes + bonds + pools,
        "{}: the gate holds {} but stakes {stakes} + unsettled bonds {bonds} + reward pools {pools} = {}",
        at(),
        after.gate_balance,
        stakes + bonds + pools
    );

    // 5. Refusals are no-ops.
    if !ok {
        if let Some(diff) = ledger_diff(&before.ledger, &after.ledger) {
            panic!("{}: a refused call changed the ledger: {diff}", at());
        }
    }

    // Submissions are only ever appended, so zip pairs each one with itself
    // and skips one created by this step.
    for (b, a) in before.subs.iter().zip(&after.subs) {
        // 2. Finality, and the config snapshot.
        assert_eq!(
            a.cfg,
            b.cfg,
            "{}: submission {}'s config snapshot changed",
            at(),
            a.id
        );
        if b.finalized {
            assert!(
                a.finalized,
                "{}: submission {} was un-finalized",
                at(),
                a.id
            );
            assert_eq!(
                (a.verdict, a.method),
                (b.verdict, b.method),
                "{}: submission {} changed after finality",
                at(),
                a.id
            );
        }
        // 3. No early verify, and no slash without a mismatch consensus.
        if a.finalized && !b.finalized {
            let window_end = a.submitted_at + a.window_s;
            if a.verdict == Verdict::Verified && after.now < window_end {
                assert_eq!(
                    reference_consensus(a),
                    Some(Verdict::Verified),
                    "{}: submission {} verified before its window ended without a match supermajority",
                    at(),
                    a.id
                );
            }
            if a.verdict == Verdict::Slashed {
                assert_eq!(
                    reference_consensus(a),
                    Some(Verdict::Slashed),
                    "{}: submission {} slashed without a mismatch supermajority",
                    at(),
                    a.id
                );
            }
        }
    }
    if let Action::Finalize { sub } = *action {
        let id = run.sub(sub);
        if before.subs.iter().any(|s| s.id == id && s.finalized) {
            // A pure read: no token moves, nothing is written.
            if let Some(diff) = ledger_diff(&before.ledger, &after.ledger) {
                panic!("{}: a repeat finalize changed the ledger: {diff}", at());
            }
        }
    }

    // 4. Slash discipline.
    for (i, (b, a)) in before.stakes.iter().zip(&after.stakes).enumerate() {
        if a > b {
            match *action {
                Action::Register { rex, stake_xlm } if ok && run.rex_index(rex) == i => {
                    assert_eq!(
                        a - b,
                        stake_xlm as i128 * XLM,
                        "{}: re-executor {i} gained the wrong stake",
                        at()
                    );
                }
                _ => panic!(
                    "{}: re-executor {i}'s stake rose from {b} to {a} without registering",
                    at()
                ),
            }
        }
        if a < b {
            match *action {
                Action::Withdraw {
                    rex,
                    amount_xlm,
                    all,
                } if ok && run.rex_index(rex) == i => {
                    let amount = if all { *b } else { amount_xlm as i128 * XLM };
                    assert_eq!(
                        b - a,
                        amount,
                        "{}: re-executor {i} withdrew the wrong amount",
                        at()
                    );
                }
                Action::Slash { sub, rex } | Action::Release { sub, rex }
                    if ok && run.rex_index(rex) == i =>
                {
                    let id = run.sub(sub);
                    let (sb, sa) = (
                        before
                            .subs
                            .iter()
                            .find(|s| s.id == id)
                            .expect("the slashed submission exists"),
                        after
                            .subs
                            .iter()
                            .find(|s| s.id == id)
                            .expect("the slashed submission exists"),
                    );
                    let (vote, _, slashed_before) = sb.votes[i];
                    let wrong = match (sa.verdict, sa.method) {
                        (Verdict::Verified, ResolutionMethod::ReexecutionConsensus) => Some(false),
                        (Verdict::Slashed, ResolutionMethod::ReexecutionConsensus) => Some(true),
                        _ => None,
                    };
                    assert!(
                        sa.finalized,
                        "{}: re-executor {i} slashed on an unfinalized submission",
                        at()
                    );
                    assert!(
                        wrong.is_some() && vote == wrong,
                        "{}: re-executor {i} slashed for vote {vote:?} on a {:?} by {:?}",
                        at(),
                        sa.verdict,
                        sa.method
                    );
                    assert!(!slashed_before && sa.votes[i].2, "{}: re-executor {i}'s vote was slashed again, or is not recorded as slashed", at());
                    assert_eq!(
                        b - a,
                        b * sa.cfg.4 as i128 / 10_000,
                        "{}: re-executor {i} lost the wrong amount",
                        at()
                    );
                }
                _ => panic!(
                    "{}: re-executor {i}'s stake fell from {b} to {a} with no withdrawal or slash",
                    at()
                ),
            }
        }
    }
}

fn run_lifecycle(stakes: Vec<u32>, max_subs: usize, actions: Vec<Action>) {
    let mut run = Run::new(&stakes, max_subs);
    // Every case starts with one submission, so the first votes have a target.
    run.apply(&Action::Submit {
        agent: 0,
        escrow_xlm: 500,
        bond_bps: 1000,
    });
    let mut before = run.observe(None, None);
    check(
        0,
        &Action::Advance { secs: 0 },
        true,
        &before,
        &before,
        &run,
    );
    for (step, action) in actions.iter().enumerate() {
        let touched = match *action {
            Action::Attest { sub, .. }
            | Action::Challenge { sub, .. }
            | Action::Resolve { sub, .. }
            | Action::Finalize { sub }
            | Action::Release { sub, .. }
            | Action::Slash { sub, .. }
            | Action::Claim { sub, .. } => Some(run.sub(sub)),
            _ => None,
        };
        let ok = run.apply(action);
        let after = run.observe(Some(&before), touched);
        check(step + 1, action, ok, &before, &after, &run);
        before = after;
    }
}

proptest! {
    #![proptest_config(ProptestConfig { cases: cases(), ..ProptestConfig::default() })]

    #[test]
    fn proptest_lifecycle_every_token_is_accounted_for(
        stakes in prop::collection::vec(1u32..1000, 3..=8),
        max_subs in 1usize..=4,
        actions in prop::collection::vec(action(), 20..=80),
    ) {
        run_lifecycle(stakes, max_subs, actions);
    }
}
