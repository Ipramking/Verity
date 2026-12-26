//! Stateful property test over the whole EscrowGate v2 lifecycle, proofs included
//! (#515). It is v1's harness (`contracts/escrow-gate/src/test/proptest_lifecycle.rs`,
//! #511), copied and extended, so read that one first.
//!
//! Each case builds a gate with 3-8 re-executors and applies 20-80 random actions
//! over 1-4 submissions. Every action goes through the `try_` client, so a refused
//! call is allowed and the host rolls it back. The shadow state is only which
//! submission ids exist and which program each one committed to.
//!
//! # Actions
//!
//! v1's: `submit`, `register_reexecutor`, `withdraw_stake`, `attest_replay`,
//! `open_challenge`, `resolve_challenge`, `finalize`, `release_attestation_lock`,
//! `slash`, `claim_voter_reward`, `update_config` and time advances.
//!
//! v2's, against the mock verifier:
//! - `SubmitProvable`: `submit` with an `image_id` (`Submit` sends none);
//! - `ResolveWithProof`: a proof of the claimed output, of another output or of no
//!   output, a seal the verifier rejects, or a valid proof about another input;
//! - `RetireTaskProgram`.
//!
//! Not covered, because they have not landed: `challenge_with_proof` (#507), a reward
//! for the prover (#503, see [`PROVER_REWARD_BPS`]), `get_proof` (#500) and the proof
//! period (#509, see [`CONSENSUS_WAITS_FOR_WINDOW`]).
//!
//! # Invariants, checked after every step
//!
//! 1. Conservation: the gate's token balance is exactly every re-executor's stake,
//!    plus the bonds of every unfinalized submission, plus what every reward pool
//!    still holds. A settlement by proof pays both bonds out in full, to exactly who
//!    the verdict says, and sets nothing aside.
//! 2. Finality: a finalized submission's verdict, method and challenge record never
//!    change, and a later `finalize` moves no tokens. The snapshotted config and the
//!    committed program never change, even once that program is retired.
//! 3. No early verify: a verdict before the window ended had a bonded supermajority
//!    or a proof, and a `Slashed` one always had one or the other.
//! 4. Slash discipline: a stake goes down only through its owner's withdrawal, or
//!    through one slash, of exactly the snapshotted share, on a vote that a consensus
//!    or a proof showed wrong. It goes up only through registering.
//! 5. Refusals are no-ops: an `Err` leaves the whole ledger as it was.
//! 6. Proofs: a proof is accepted exactly when it is valid and its submission is
//!    provable, challenged and not finalized. A submission settled by one, and no
//!    other, has `resolution_method == ZkProof`, and keeps what was proven against
//!    which program: its challenge record, `image_id` and verifier.
//! 7. No consensus finalizes a provable submission before its window ends. Off until
//!    #509: see [`CONSENSUS_WAITS_FOR_WINDOW`].
//!
//! 64 cases by default, and the test fails if any proof action never ran in them.
//! For a deep run:
//!
//! ```text
//! PROPTEST_CASES=5000 cargo test --locked --release -p escrow-gate-v2 proptest_lifecycle
//! ```

use super::mock_verifier::{valid_seal, MockRiscZeroVerifier};
use crate::{journal, storage, EscrowGateV2, EscrowGateV2Client, RISC0_GROTH16};
use proptest::{prelude::*, test_runner::TestRunner};
use soroban_sdk::{
    symbol_short,
    testutils::{Address as _, EnvTestConfig, Ledger as _},
    token,
    xdr::{LedgerEntry, LedgerKey},
    Address, Bytes, BytesN, Env,
};
use std::{cell::RefCell, collections::BTreeMap};
use verity_common::{ConfigRecord, Resolution, ResolutionMethod, TaskType, Verdict};
use zk_verifier_registry::{ZkVerifierRegistry, ZkVerifierRegistryClient};

/// The share of a forfeited bond paid to whoever sent the settling proof. Nobody is
/// paid one yet; #503 adds it, and this then has to be the share its gate is
/// deployed with.
const PROVER_REWARD_BPS: i128 = 0;

/// Whether invariant 7 is checked. The contract does not keep it yet: a consensus
/// still settles a provable submission early, as in v1. #509 changes that, and
/// `consensus_waits_for_the_window_is_up_to_date` then fails until this is `true`.
const CONSENSUS_WAITS_FOR_WINDOW: bool = false;

const XLM: i128 = 10_000_000;
const FUNDS: i128 = 1_000_000 * XLM;
const CLAIMED: [u8; 32] = [3u8; 32];
const OTHER: [u8; 32] = [9u8; 32];
const INPUT: [u8; 32] = [2u8; 32];
/// Registered when the gate is built. Retiring one is final, so there are a few.
const PROGRAMS: [[u8; 32]; 3] = [[71u8; 32], [72u8; 32], [73u8; 32]];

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
pub(super) fn cases() -> u32 {
    std::env::var("PROPTEST_CASES")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(64)
}

/// What a `ResolveWithProof` sends.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Proof {
    /// The program outputs what the agent claimed.
    Honest,
    /// The program outputs something else: the agent lied.
    Lying,
    /// The program has no output for this input, which no agent may claim.
    NoOutput,
    /// An honest journal, with a seal made for another program.
    RejectedSeal,
    /// A valid proof, about another input.
    WrongInput,
}

impl Proof {
    /// The verdict it settles with, or None when it must be refused.
    fn verdict(self) -> Option<Verdict> {
        match self {
            Proof::Honest => Some(Verdict::Verified),
            Proof::Lying | Proof::NoOutput => Some(Verdict::Slashed),
            Proof::RejectedSeal | Proof::WrongInput => None,
        }
    }
}

#[derive(Clone, Debug)]
enum Action {
    Submit {
        agent: u8,
        escrow_xlm: u32,
        bond_bps: u32,
    },
    SubmitProvable {
        agent: u8,
        escrow_xlm: u32,
        bond_bps: u32,
        program: u8,
    },
    ResolveWithProof {
        sub: u8,
        proof: Proof,
    },
    RetireTaskProgram {
        program: u8,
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
/// Submissions and challenges are commoner than in v1, as every proof needs both.
fn action() -> impl Strategy<Value = Action> {
    prop_oneof![
        1 => (any::<u8>(), 1u32..2000, 0u32..2000)
            .prop_map(|(agent, escrow_xlm, bond_bps)| Action::Submit { agent, escrow_xlm, bond_bps }),
        3 => (any::<u8>(), 1u32..2000, 0u32..2000, any::<u8>()).prop_map(
            |(agent, escrow_xlm, bond_bps, program)| Action::SubmitProvable { agent, escrow_xlm, bond_bps, program }
        ),
        6 => (any::<u8>(), proof()).prop_map(|(sub, proof)| Action::ResolveWithProof { sub, proof }),
        2 => any::<u8>().prop_map(|program| Action::RetireTaskProgram { program }),
        2 => (any::<u8>(), 1u32..1000).prop_map(|(rex, stake_xlm)| Action::Register { rex, stake_xlm }),
        1 => (any::<u8>(), 1u32..1000, prop::bool::weighted(0.2))
            .prop_map(|(rex, amount_xlm, all)| Action::Withdraw { rex, amount_xlm, all }),
        12 => (any::<u8>(), any::<u8>(), any::<bool>(), prop::bool::weighted(0.97), prop::bool::weighted(0.03))
            .prop_map(|(rex, sub, matched, honest_hash, as_agent)| Action::Attest { rex, sub, matched, honest_hash, as_agent }),
        5 => (any::<u8>(), any::<u8>(), 300u32..2000, prop::bool::weighted(0.05))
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

fn proof() -> impl Strategy<Value = Proof> {
    prop_oneof![
        2 => Just(Proof::Honest),
        2 => Just(Proof::Lying),
        2 => Just(Proof::NoOutput),
        2 => Just(Proof::RejectedSeal),
        2 => Just(Proof::WrongInput),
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
    challenge: Option<(Resolution, ResolutionMethod)>,
    image_id: Option<[u8; 32]>,
    has_verifier: bool,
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

impl SubState {
    /// Whether a valid proof settles it.
    fn is_disputed(&self) -> bool {
        !self.finalized && self.image_id.is_some() && self.challenge.is_some()
    }
}

struct Run {
    e: Env,
    gate: Address,
    token: Address,
    treasury: Address,
    rexes: Vec<Address>,
    agents: Vec<Address>,
    challengers: Vec<Address>,
    /// Every submission's id and the program it committed to.
    subs: Vec<(u64, Option<[u8; 32]>)>,
    max_subs: usize,
    /// Provable submissions with an open challenge, as of the last observation.
    disputed: Vec<u64>,
}

impl Run {
    fn new(stakes: &[u32], max_subs: usize) -> Run {
        // No snapshot file per case: a deep run would write thousands.
        let e = Env::new_with_config(EnvTestConfig {
            capture_snapshot_at_drop: false,
        });
        e.mock_all_auths();
        e.ledger().set_timestamp(1_000_000);
        let admin = Address::generate(&e);
        let sac = e.register_stellar_asset_contract_v2(admin.clone());
        let mint = token::StellarAssetClient::new(&e, &sac.address());
        let registry = e.register(ZkVerifierRegistry, (admin.clone(),));
        ZkVerifierRegistryClient::new(&e, &registry).register_verifier(
            &admin,
            &RISC0_GROTH16,
            &e.register(MockRiscZeroVerifier, ()),
        );
        let gate = e.register(
            EscrowGateV2,
            (admin.clone(), sac.address(), base_config(), registry),
        );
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
            disputed: Vec::new(),
        };
        for program in &PROGRAMS {
            run.client().register_task_program(
                &run.treasury,
                &BytesN::from_array(&e, program),
                &symbol_short!("guest"),
            );
        }
        for (rex, stake) in run.rexes.iter().zip(stakes) {
            run.client()
                .register_reexecutor(rex, &(*stake as i128 * XLM));
        }
        run
    }

    fn client(&self) -> EscrowGateV2Client<'_> {
        EscrowGateV2Client::new(&self.e, &self.gate)
    }

    fn pick<'a>(&self, list: &'a [Address], i: u8) -> &'a Address {
        &list[i as usize % list.len()]
    }

    fn sub(&self, i: u8) -> u64 {
        // About one pick in 32 names a submission that does not exist.
        match self.subs.last() {
            Some((last, _)) if i < 8 => last + 1,
            Some(_) => self.subs[i as usize % self.subs.len()].0,
            None => 0,
        }
    }

    /// The submission a proof is sent for: usually one that a proof can settle, when
    /// there is one, as most proofs would otherwise be refused before they are read.
    fn proof_sub(&self, i: u8) -> u64 {
        if i.is_multiple_of(4) || self.disputed.is_empty() {
            return self.sub(i);
        }
        self.disputed[i as usize % self.disputed.len()]
    }

    /// The program a submission committed to, from the shadow state.
    fn program(&self, id: u64) -> Option<[u8; 32]> {
        self.subs.iter().find(|s| s.0 == id).and_then(|s| s.1)
    }

    fn submit(
        &mut self,
        agent: u8,
        escrow_xlm: u32,
        bond_bps: u32,
        program: Option<[u8; 32]>,
    ) -> bool {
        if self.subs.len() >= self.max_subs {
            return false;
        }
        let escrow = escrow_xlm as i128 * XLM;
        let bond = escrow * bond_bps as i128 / 10_000;
        let res = self.client().try_submit(
            self.pick(&self.agents, agent),
            &BytesN::from_array(&self.e, &[1u8; 32]),
            &escrow,
            &TaskType::Deterministic,
            &BytesN::from_array(&self.e, &INPUT),
            &BytesN::from_array(&self.e, &CLAIMED),
            &bond,
            &program.map(|p| BytesN::from_array(&self.e, &p)),
        );
        match res {
            Ok(Ok(id)) => {
                self.subs.push((id, program));
                true
            }
            _ => false,
        }
    }

    /// The seal and journal of `proof` for submission `id`.
    fn prove(&self, id: u64, proof: Proof) -> (Bytes, Bytes) {
        let input = if proof == Proof::WrongInput {
            OTHER
        } else {
            INPUT
        };
        let output = match proof {
            Proof::Lying => OTHER,
            Proof::NoOutput => [0u8; 32],
            _ => CLAIMED,
        };
        let mut journal = Bytes::from_array(&self.e, &1u32.to_be_bytes());
        journal.extend_from_array(&input);
        journal.extend_from_array(&output);
        let program = match proof {
            Proof::RejectedSeal => [70u8; 32],
            _ => self.program(id).unwrap_or(PROGRAMS[0]),
        };
        let seal = valid_seal(
            &self.e,
            &BytesN::from_array(&self.e, &program),
            &journal::digest(&self.e, &journal),
        );
        (seal, journal)
    }

    /// The balances a settlement of `id` can pay into: agent, challenger, treasury.
    /// The challenger's is 0 when there is none.
    fn payees(&self, id: u64) -> [i128; 3] {
        let token = token::Client::new(&self.e, &self.token);
        let c = self.client();
        [
            c.get_submission(&id).map(|s| s.agent),
            c.get_challenge(&id).map(|c| c.challenger),
            Some(self.treasury.clone()),
        ]
        .map(|who| who.map_or(0, |who| token.balance(&who)))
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
                .map(|&(id, _)| {
                    let challenge = storage::get_challenge(e, id);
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
                        challenge_bond: challenge.as_ref().filter(|_| !r.finalized).map(|c| c.bond),
                        challenge: challenge.map(|c| (c.resolution, c.resolution_method)),
                        image_id: storage::get_image_id(e, id).map(|i| i.to_array()),
                        has_verifier: storage::get_proof_verifier(e, id).is_some(),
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
        match *action {
            Action::Submit {
                agent,
                escrow_xlm,
                bond_bps,
            } => return self.submit(agent, escrow_xlm, bond_bps, None),
            Action::SubmitProvable {
                agent,
                escrow_xlm,
                bond_bps,
                program,
            } => {
                let program = PROGRAMS[program as usize % PROGRAMS.len()];
                return self.submit(agent, escrow_xlm, bond_bps, Some(program));
            }
            _ => {}
        }
        let c = self.client();
        match *action {
            Action::Submit { .. } | Action::SubmitProvable { .. } => unreachable!("handled above"),
            Action::ResolveWithProof { sub, proof } => {
                let id = self.proof_sub(sub);
                let (seal, journal) = self.prove(id, proof);
                c.try_resolve_challenge_with_proof(&id, &seal, &journal)
                    .is_ok()
            }
            Action::RetireTaskProgram { program } => {
                let program = PROGRAMS[program as usize % PROGRAMS.len()];
                c.try_retire_task_program(&self.treasury, &BytesN::from_array(&self.e, &program))
                    .is_ok()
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

    // 6. Proofs: what a submission committed to and was settled by.
    for (s, (id, program)) in after.subs.iter().zip(&run.subs) {
        assert_eq!(
            (s.id, s.image_id, s.has_verifier),
            (*id, *program, program.is_some()),
            "{}: submission {id}'s program or verifier is not what it was submitted with",
            at()
        );
        if s.method == ResolutionMethod::ZkProof {
            let resolution = match s.verdict {
                Verdict::Verified => Resolution::Rejected,
                Verdict::Slashed => Resolution::Upheld,
                _ => panic!("{}: a proof settled {id} as {:?}", at(), s.verdict),
            };
            assert!(
                s.finalized && program.is_some(),
                "{}: submission {id} cannot have been settled by proof",
                at()
            );
            assert_eq!(
                s.challenge,
                Some((resolution, ResolutionMethod::ZkProof)),
                "{}: submission {id}'s record does not say what was proven",
                at()
            );
            assert_eq!(s.pool, 0, "{}: a proof paid voters on {id}", at());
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
                (a.verdict, a.method, a.challenge),
                (b.verdict, b.method, b.challenge),
                "{}: submission {} changed after finality",
                at(),
                a.id
            );
        }
        // 3. No early verify, and no slash without a mismatch consensus or a proof.
        if a.finalized && !b.finalized {
            let window_end = a.submitted_at + a.window_s;
            let by_proof = matches!(*action, Action::ResolveWithProof { sub, .. } if run.proof_sub(sub) == a.id);
            assert_eq!(
                a.method == ResolutionMethod::ZkProof,
                by_proof,
                "{}: submission {} records the wrong method, {:?}",
                at(),
                a.id,
                a.method
            );
            // 7. A proof has the whole window to contradict the voters.
            if CONSENSUS_WAITS_FOR_WINDOW
                && a.image_id.is_some()
                && a.method == ResolutionMethod::ReexecutionConsensus
            {
                assert!(
                    after.now >= window_end,
                    "{}: a consensus finalized provable submission {} before its window ended",
                    at(),
                    a.id
                );
            }
            if by_proof {
                continue;
            }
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
                        (_, ResolutionMethod::WindowElapsed | ResolutionMethod::None) => None,
                        (Verdict::Verified, _) => Some(false),
                        (Verdict::Slashed, _) => Some(true),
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

/// Invariants 1 and 6 for one `ResolveWithProof`: whether it had to be accepted, and
/// where every token then went. `paid` is what the agent, the challenger and the
/// treasury each received.
fn check_proof(
    at: &str,
    proof: Proof,
    ok: bool,
    before: &Observed,
    after: &Observed,
    id: u64,
    paid: [i128; 3],
) {
    let find = |o: &Observed| o.subs.iter().find(|s| s.id == id).cloned();
    let settles = match find(before) {
        Some(s) if s.is_disputed() => proof.verdict(),
        _ => None,
    };
    assert_eq!(
        ok,
        settles.is_some(),
        "{at}: this proof should settle {id} as {settles:?}"
    );
    let Some(verdict) = settles else { return };

    let (b, a) = (find(before).unwrap(), find(after).unwrap());
    assert!(a.finalized, "{at}: an accepted proof left {id} open");
    assert_eq!(a.verdict, verdict, "{at}: the wrong verdict for {id}");

    let (bond, challenge_bond) = (b.bond, b.challenge_bond.unwrap());
    let share = |amount: i128, bps: i128| amount * bps / 10_000;
    let (to, prover) = if verdict == Verdict::Verified {
        let prover = share(challenge_bond, PROVER_REWARD_BPS);
        ([bond + challenge_bond - prover, 0, 0], prover)
    } else {
        let prover = share(bond, PROVER_REWARD_BPS);
        let split = share(bond, b.cfg.2 as i128);
        ([0, challenge_bond + split, bond - split - prover], prover)
    };
    assert_eq!(
        paid, to,
        "{at}: {id} paid agent, challenger and treasury wrongly"
    );
    assert_eq!(
        before.gate_balance - after.gate_balance,
        to.iter().sum::<i128>() + prover,
        "{at}: the gate did not pay out exactly {id}'s two bonds"
    );
}

/// How often each thing this harness is for happened, over a whole run.
#[derive(Default)]
struct Seen(BTreeMap<&'static str, u32>);

impl Seen {
    /// What a default run must include, or it proves less than it claims. Each happens
    /// ten times or more in an average one, so missing one by chance is very unlikely.
    const REQUIRED: [&'static str; 11] = [
        "submitted without a program",
        "submitted with a program",
        "refused a retired program",
        "retired a program",
        "proof settled: honest",
        "proof settled: lying",
        "proof settled: no output",
        "proof refused: rejected seal",
        "proof refused: wrong input",
        "voter slashed by a proof",
        "consensus settled a provable submission",
    ];

    fn count(&mut self, run: &Run, action: &Action, ok: bool, before: &Observed, after: &Observed) {
        let mut hit = |what: &'static str| {
            *self.0.entry(what).or_default() += 1;
        };
        let find = |o: &Observed, id: u64| o.subs.iter().find(|s| s.id == id).cloned();
        let retired = |program: [u8; 32]| {
            !run.client()
                .is_task_program(&BytesN::from_array(&run.e, &program))
        };
        match *action {
            Action::Submit { .. } if ok => hit("submitted without a program"),
            Action::SubmitProvable { .. } if ok => hit("submitted with a program"),
            Action::SubmitProvable { program, .. }
                if before.subs.len() < run.max_subs
                    && retired(PROGRAMS[program as usize % PROGRAMS.len()]) =>
            {
                hit("refused a retired program")
            }
            Action::RetireTaskProgram { .. } if ok => hit("retired a program"),
            Action::ResolveWithProof { sub, proof } => {
                let id = run.proof_sub(sub);
                // Refused only for the proof itself: a valid one would have settled it.
                let open = find(before, id).is_some_and(|s| s.is_disputed());
                match proof {
                    _ if !open => {}
                    Proof::Honest => hit("proof settled: honest"),
                    Proof::Lying => hit("proof settled: lying"),
                    Proof::NoOutput => hit("proof settled: no output"),
                    Proof::RejectedSeal => hit("proof refused: rejected seal"),
                    Proof::WrongInput => hit("proof refused: wrong input"),
                }
                // Reported but not required: only about seven in an average run.
                if ok && run.program(id).is_some_and(retired) {
                    hit("proof settled: program retired since");
                }
            }
            Action::Slash { sub, rex } | Action::Release { sub, rex } if ok => {
                let i = run.rex_index(rex);
                let method = find(after, run.sub(sub)).map(|s| s.method);
                if after.stakes[i] < before.stakes[i] && method == Some(ResolutionMethod::ZkProof) {
                    hit("voter slashed by a proof");
                }
            }
            Action::Finalize { sub } | Action::Resolve { sub, .. } if ok => {
                let id = run.sub(sub);
                let was_open = find(before, id).is_some_and(|s| !s.finalized);
                if was_open
                    && find(after, id).is_some_and(|s| {
                        s.image_id.is_some() && s.method == ResolutionMethod::ReexecutionConsensus
                    })
                {
                    hit("consensus settled a provable submission");
                }
            }
            _ => {}
        }
    }
}

fn run_lifecycle(
    stakes: Vec<u32>,
    max_subs: usize,
    provable: bool,
    challenged: bool,
    actions: Vec<Action>,
    seen: &RefCell<Seen>,
) {
    let mut run = Run::new(&stakes, max_subs);
    // Every case starts with one submission, so the first votes have a target.
    run.submit(0, 500, 1000, provable.then_some(PROGRAMS[0]));
    // Most are challenged too, so that enough proofs have a dispute to settle.
    if challenged {
        assert!(run.apply(&Action::Challenge {
            who: 0,
            sub: 8,
            bond_bps: 1000,
            as_agent: false,
        }));
    }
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
        run.disputed = before
            .subs
            .iter()
            .filter(|s| s.is_disputed())
            .map(|s| s.id)
            .collect();
        let touched = match *action {
            Action::Attest { sub, .. }
            | Action::Challenge { sub, .. }
            | Action::Resolve { sub, .. }
            | Action::Finalize { sub }
            | Action::Release { sub, .. }
            | Action::Slash { sub, .. }
            | Action::Claim { sub, .. } => Some(run.sub(sub)),
            Action::ResolveWithProof { sub, .. } => Some(run.proof_sub(sub)),
            _ => None,
        };
        // Read only around a proof: each balance costs a full invocation.
        let proof = match *action {
            Action::ResolveWithProof { sub, proof } => {
                let id = run.proof_sub(sub);
                Some((id, proof, run.payees(id)))
            }
            _ => None,
        };
        let ok = run.apply(action);
        let after = run.observe(Some(&before), touched);
        check(step + 1, action, ok, &before, &after, &run);
        if let Some((id, proof, had)) = proof {
            let has = run.payees(id);
            let paid = [has[0] - had[0], has[1] - had[1], has[2] - had[2]];
            let at = format!("step {}, {action:?} (accepted: {ok})", step + 1);
            check_proof(&at, proof, ok, &before, &after, id, paid);
        }
        seen.borrow_mut().count(&run, action, ok, &before, &after);
        before = after;
    }
}

#[test]
fn proptest_lifecycle_every_token_is_accounted_for_with_proofs() {
    let seen = RefCell::new(Seen::default());
    let mut runner = TestRunner::new(ProptestConfig {
        cases: cases(),
        source_file: Some(file!()),
        test_name: Some(concat!(module_path!(), "::with_proofs")),
        ..ProptestConfig::default()
    });
    let result = runner.run(
        &(
            prop::collection::vec(1u32..1000, 3..=8),
            1usize..=4,
            prop::bool::weighted(0.8),
            prop::bool::weighted(0.6),
            prop::collection::vec(action(), 20..=80),
        ),
        |(stakes, max_subs, provable, challenged, actions)| {
            run_lifecycle(stakes, max_subs, provable, challenged, actions, &seen);
            Ok(())
        },
    );
    if let Err(e) = result {
        panic!("{e}\n{runner}");
    }
    let seen = seen.into_inner().0;
    println!("{seen:#?}");
    // Fewer cases than the default may miss one by chance.
    if cases() >= 64 {
        for what in Seen::REQUIRED {
            assert!(seen.contains_key(what), "never happened: {what}: {seen:?}");
        }
    }
}

/// Fails once #509 lands, so that invariant 7 gets switched on.
#[test]
fn consensus_waits_for_the_window_is_up_to_date() {
    let mut run = Run::new(&[100, 100, 100], 1);
    assert!(run.submit(0, 500, 1000, Some(PROGRAMS[0])));
    for rex in 0..3 {
        assert!(run.apply(&Action::Attest {
            rex,
            sub: 8,
            matched: true,
            honest_hash: true,
            as_agent: false,
        }));
    }
    run.apply(&Action::Finalize { sub: 8 });
    let waits = !run.observe(None, None).subs[0].finalized;
    assert_eq!(
        CONSENSUS_WAITS_FOR_WINDOW, waits,
        "set CONSENSUS_WAITS_FOR_WINDOW to {waits}"
    );
}
