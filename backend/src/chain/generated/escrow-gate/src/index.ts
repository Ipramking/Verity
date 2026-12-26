import { Buffer } from "buffer";
import { Address } from "@stellar/stellar-sdk";
import {
  AssembledTransaction,
  Client as ContractClient,
  ClientOptions as ContractClientOptions,
  MethodOptions,
  Result,
  Spec as ContractSpec,
} from "@stellar/stellar-sdk/contract";
import type {
  u32,
  i32,
  u64,
  i64,
  u128,
  i128,
  u256,
  i256,
  Option,
  Timepoint,
  Duration,
} from "@stellar/stellar-sdk/contract";
export * from "@stellar/stellar-sdk";
export * as contract from "@stellar/stellar-sdk/contract";
export * as rpc from "@stellar/stellar-sdk/rpc";

if (typeof window !== "undefined") {
  //@ts-ignore Buffer exists
  window.Buffer = window.Buffer || Buffer;
}





















export type Verdict = {tag: "Pending", values: void} | {tag: "Verified", values: void} | {tag: "Disputed", values: void} | {tag: "Slashed", values: void} | {tag: "ExpiredUnverified", values: void};

/**
 * The shape of task a submission claims to have completed.
 * `Unverifiable` is reserved: `EscrowGate::submit` rejects it with
 * `Error::InvalidTaskType`, so no submission can carry it today.
 */
export type TaskType = {tag: "Deterministic", values: void} | {tag: "Retrieval", values: void} | {tag: "Unverifiable", values: void};

export type Resolution = {tag: "None", values: void} | {tag: "Upheld", values: void} | {tag: "Rejected", values: void} | {tag: "Expired", values: void};


/**
 * One re-executor's vote on one submission, as `EscrowGate::get_vote` reads
 * it back from storage.
 */
export interface VoteRecord {
  /**
 * How it voted: `true` if its replay matched the claimed output hash.
 */
matched: boolean;
  /**
 * Its attestation lock on this submission has been released.
 */
released: boolean;
  /**
 * The voter reward it has drawn for this submission so far.
 */
reward_paid: i128;
  /**
 * It was slashed for a wrong vote on this submission.
 */
slashed: boolean;
  /**
 * The stake its vote was tallied with, fixed when it voted. A reward is
 * shared by this weight, and a later slash or top-up does not change it.
 */
weight: i128;
}


export interface ConfigRecord {
  /**
 * Minimum agent bond as bps of escrow_value, e.g. 500 = 5%.
 */
agent_bond_min_bps: u32;
  /**
 * Minimum challenger bond as bps of escrow_value.
 */
challenger_bond_min_bps: u32;
  min_stake_floor: i128;
  quorum_min_reexecutors: u32;
  /**
 * Basis points, must be in [5100, 10000] — bounds enforced at update_config time.
 */
quorum_supermajority_bps: u32;
  /**
 * When true, only re-executors the admin has approved may attest. Meant
 * for networks where stake is free (testnet), where an open voter set
 * can be captured at no cost.
 */
reexecutor_allowlist: boolean;
  /**
 * Share of a wrong-side re-executor's stake forfeited when a bonded
 * consensus proves their vote wrong. Set on-chain so the amount is never
 * a caller's choice; 0 disables re-executor slashing.
 */
reexecutor_slash_bps: u32;
  /**
 * Share of a slashed amount that goes to the prevailing challenger; the
 * remainder goes to the treasury. Fixed in practice —
 * treated as effectively immutable governance, not a per-dispute lever.
 */
slash_split_challenger_bps: u32;
  /**
 * Share of every amount forfeited on a consensus verdict (an agent's
 * bond, a losing challenger's bond, a wrong voter's slash) that is set
 * aside for the re-executors who voted on the winning side. Together
 * with slash_split_challenger_bps it may not exceed 10000; 0 pays no
 * rewards.
 */
voter_reward_bps: u32;
  window_tier_large_s: u64;
  /**
 * escrow_value strictly below this uses the "small" window tier.
 */
window_tier_small_ceiling: i128;
  window_tier_small_s: u64;
}


export interface ReexecutorInfo {
  active: boolean;
  /**
 * Set by the admin through EscrowGate::set_reexecutor_approved. Only
 * consulted while ConfigRecord::reexecutor_allowlist is on.
 */
approved: boolean;
  joined_at: u64;
  /**
 * Count of attestations this reexecutor has made on submissions that are
 * not yet finalized/resolved. Stake cannot be withdrawn below
 * min_stake_floor while this is nonzero — see EscrowGate::withdraw_stake
 * and EscrowGate::release_attestation_lock.
 */
open_attestations: u32;
  stake_amount: i128;
}


export interface ChallengeRecord {
  bond: i128;
  challenger: string;
  opened_at: u64;
  resolution: Resolution;
  resolution_method: ResolutionMethod;
}

/**
 * `ManualReview` is deliberately NOT a variant here. On-chain resolution must be
 * derivable from already-committed state (attestation tallies or a registered
 * ZK verifier's boolean result) with zero admin-discretionary paths. A
 * challenge that cannot be resolved expires on-chain as `ExpiredUnverified`.
 * 
 * `None` (rather than wrapping this in `Option<ResolutionMethod>` on the
 * containing structs) is a deliberate soroban-sdk contracttype workaround:
 * `Option<CustomEnum>` fields fail to derive their ScVal conversion in
 * soroban-sdk 27's #[contracttype] macro for simple (data-less) enums, so a
 * dedicated `None` variant is used as the "not yet set" sentinel instead.
 * 
 * `WindowElapsed` marks a verdict nobody actually established: the window
 * closed without a bonded consensus. It is kept distinct from
 * `ReexecutionConsensus` so a submission that was never replayed to quorum
 * can never be presented as one that was, and so nobody is slashed for it.
 */
export type ResolutionMethod = {tag: "None", values: void} | {tag: "ReexecutionConsensus", values: void} | {tag: "ZkProof", values: void} | {tag: "WindowElapsed", values: void};


export interface SubmissionRecord {
  agent: string;
  bond_amount: i128;
  bonded_weight_matched: i128;
  bonded_weight_mismatched: i128;
  cfg_challenger_bond_min_bps: u32;
  cfg_quorum_min_reexecutors: u32;
  cfg_quorum_supermajority_bps: u32;
  cfg_reexecutor_slash_bps: u32;
  cfg_slash_split_challenger_bps: u32;
  cfg_voter_reward_bps: u32;
  challenge_window_s: u64;
  claimed_output_hash: Buffer;
  escrow_ref: Buffer;
  escrow_value: i128;
  finalized: boolean;
  id: u64;
  input_hash: Buffer;
  match_votes: u32;
  mismatch_votes: u32;
  resolution_method: ResolutionMethod;
  submitted_at: u64;
  task_type: TaskType;
  verdict: Verdict;
}

export const Errors = {
  /**
   * Reserved: not returned by any entrypoint (each constructor runs once, at deployment).
   */
  1: {message:"AlreadyInitialized"},
  /**
   * A value a constructor stores is missing (EscrowGate's admin, config, bond asset or treasury,
   * the registry's admin, the marketplace's gate), from any entrypoint that reads it.
   */
  2: {message:"NotInitialized"},
  /**
   * Not the stored admin: EscrowGate `update_config`, `set_reexecutor_approved`,
   * `propose_admin`, `set_treasury`; registry `register_verifier`, `deregister_verifier`,
   * `propose_admin`.
   */
  3: {message:"NotAdmin"},
  /**
   * EscrowGate's constructor and `update_config`: a `ConfigRecord` field is out of range (a bps
   * over 10,000 or a required one zero, a minimum not met, window tiers out of order).
   */
  4: {message:"InvalidConfig"},
  /**
   * Checked arithmetic on an amount, share or vote weight overflowed, in any EscrowGate
   * entrypoint that changes state other than the constructor and the admin ones.
   */
  5: {message:"Overflow"},
  /**
   * An amount is zero or negative: EscrowGate `register_reexecutor` and `withdraw_stake`, the
   * marketplace's `create_escrow`. `withdraw_stake` also returns it for more than is staked.
   */
  6: {message:"InvalidAmount"},
  /**
   * `accept_admin` with no admin transfer proposed (EscrowGate and ZkVerifierRegistry).
   */
  7: {message:"NoPendingAdmin"},
  /**
   * `accept_admin` by an address other than the proposed admin (EscrowGate and
   * ZkVerifierRegistry).
   */
  8: {message:"NotPendingAdmin"},
  /**
   * No such submission: EscrowGate entrypoints taking a `submission_id` (not the getters). The
   * marketplace: an unknown escrow id, or in `release` a submission the gate lacks or that names
   * another agent or escrow.
   */
  10: {message:"SubmissionNotFound"},
  /**
   * A bond is zero or below its minimum share of `escrow_value`: the agent's in EscrowGate
   * `submit`, the challenger's in `open_challenge`.
   */
  11: {message:"BondTooLow"},
  /**
   * EscrowGate `submit` with `TaskType::Unverifiable`.
   */
  12: {message:"InvalidTaskType"},
  /**
   * `escrow_value` is zero or negative (EscrowGate `submit`, the marketplace's `create_escrow`),
   * or, in the marketplace's `release`, differs from the escrow's.
   */
  13: {message:"InvalidEscrowValue"},
  /**
   * EscrowGate `submit` with an all-zero output hash.
   */
  14: {message:"InvalidOutputHash"},
  /**
   * Not a registered re-executor: EscrowGate `set_reexecutor_approved`, `withdraw_stake`,
   * `release_attestation_lock`, `slash`; `attest_replay` also when inactive or below the floor.
   */
  20: {message:"ReexecutorNotActive"},
  /**
   * Reserved: not returned by any entrypoint.
   */
  21: {message:"StakeBelowFloor"},
  /**
   * EscrowGate `withdraw_stake` while the re-executor has attestations whose lock is not yet
   * released.
   */
  22: {message:"StakeLockedByOpenAttestation"},
  /**
   * EscrowGate `attest_replay` by a re-executor that has already voted on this submission.
   */
  23: {message:"AlreadyAttested"},
  /**
   * Reserved: not returned by any entrypoint.
   */
  24: {message:"ReexecutorAlreadyRegistered"},
  /**
   * EscrowGate `release_attestation_lock` or `slash` when the re-executor's lock on this
   * submission is already released.
   */
  25: {message:"AttestationAlreadyReleased"},
  /**
   * The submission is not finalized yet: EscrowGate `release_attestation_lock`, `slash`,
   * `claim_voter_reward`.
   */
  26: {message:"SubmissionNotFinalized"},
  /**
   * EscrowGate `attest_replay` while `reexecutor_allowlist` is on and the re-executor is not
   * approved.
   */
  27: {message:"ReexecutorNotApproved"},
  /**
   * EscrowGate `attest_replay` whose `matched` disagrees with whether `output_hash` equals the
   * claimed output hash.
   */
  28: {message:"VoteContradictsHash"},
  /**
   * EscrowGate `attest_replay` by the submission's own agent.
   */
  29: {message:"AgentCannotAttest"},
  /**
   * EscrowGate `open_challenge` on a submission that already has a challenge.
   */
  30: {message:"ChallengeAlreadyOpen"},
  /**
   * EscrowGate `resolve_challenge` on a submission with no challenge.
   */
  31: {message:"ChallengeNotFound"},
  /**
   * Too late, in two situations: the submission is finalized (EscrowGate `attest_replay`,
   * `open_challenge`) or its window is over (`open_challenge`; `attest_replay` if unchallenged).
   */
  32: {message:"ChallengeWindowClosed"},
  /**
   * ExampleMarketplaceEscrow `release` while the gate's verdict is still `Pending` or
   * `Disputed`.
   */
  33: {message:"ChallengeWindowNotElapsed"},
  /**
   * Reserved: not returned by any entrypoint.
   */
  34: {message:"NoUnresolvedChallenge"},
  /**
   * EscrowGate `resolve_challenge` on a challenge that is already resolved.
   */
  35: {message:"ChallengeAlreadyResolved"},
  /**
   * EscrowGate `open_challenge` by the submission's own agent.
   */
  36: {message:"AgentCannotChallenge"},
  /**
   * ExampleMarketplaceEscrow `create_escrow` with a deadline at or before the current ledger
   * time.
   */
  37: {message:"DeadlineInThePast"},
  /**
   * ExampleMarketplaceEscrow `refund_expired` before the escrow's deadline plus its grace
   * period.
   */
  38: {message:"DeadlineNotElapsed"},
  /**
   * ExampleMarketplaceEscrow `refund_expired` on an escrow already paid out or refunded.
   */
  39: {message:"AlreadyReleased"},
  /**
   * Reserved: not returned by any entrypoint.
   */
  40: {message:"NotUpheldResolution"},
  /**
   * EscrowGate `slash` of a re-executor already slashed on this submission.
   */
  41: {message:"AlreadySlashed"},
  /**
   * Not slashable, in two situations: the re-executor never voted on this submission (EscrowGate
   * `slash`, `release_attestation_lock`), or voted with the outcome (`slash`).
   */
  42: {message:"PartyNotOnWrongSide"},
  /**
   * EscrowGate `resolve_challenge` by re-execution consensus when no bonded supermajority has
   * formed.
   */
  44: {message:"InsufficientConsensus"},
  /**
   * EscrowGate `resolve_challenge` with a method other than `ReexecutionConsensus` (v1 refuses
   * `ZkProof`).
   */
  45: {message:"InvalidResolutionMethod"},
  /**
   * EscrowGate `slash` when the verdict has no wrong side (neither `Verified` nor `Slashed`), or
   * the slash would take nothing.
   */
  46: {message:"NotSlashable"},
  /**
   * EscrowGate `open_challenge` after the re-executors have already reached a consensus.
   */
  47: {message:"ConsensusAlreadyReached"},
  /**
   * ZkVerifierRegistry `deregister_verifier` or `verify_proof` for a proof system with no
   * verifier.
   */
  50: {message:"VerifierNotRegistered"},
  /**
   * ZkVerifierRegistry `register_verifier` for a proof system that already has one.
   */
  51: {message:"VerifierAlreadyRegistered"},
  /**
   * EscrowGate v2 `resolve_challenge_with_proof` with a proof the verifier does not accept.
   */
  52: {message:"ProofRejected"},
  /**
   * The escrow pins an input (`input_hash` on `EscrowRecord`), and the
   * submission was made on a different one.
   */
  61: {message:"EscrowInputMismatch"},
  /**
   * `submit` names an `image_id` the admin has not registered.
   */
  70: {message:"ImageNotRegistered"},
  /**
   * An `image_id` is given for a `Retrieval` task.
   */
  71: {message:"ImageNotAllowedForTask"},
  /**
   * A proof is offered for a submission that committed no `image_id`.
   */
  72: {message:"NotProofEligible"},
  /**
   * The journal bytes have the wrong length or shape.
   */
  73: {message:"JournalMalformed"},
  /**
   * The journal's format version is not one the contract knows.
   */
  74: {message:"JournalVersionUnsupported"},
  /**
   * The journal's input hash differs from the submission's `input_hash`.
   */
  75: {message:"JournalInputMismatch"},
  /**
   * The admin registers an `image_id` twice.
   */
  76: {message:"ImageAlreadyRegistered"},
  /**
   * `resolve_challenge` by re-execution consensus on a provable submission,
   * before a proof has had one challenge window from the challenge's opening.
   */
  77: {message:"ProofPeriodOpen"},
  60: {message:"EscrowNotFound"}
}

export interface Client {
  /**
   * Construct and simulate a slash transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Permissionless, and the caller chooses nothing: every check derives
   * from already-committed on-chain state, and the amount is the
   * cfg_reexecutor_slash_bps share snapshotted at submit() time. The
   * submission must have been finalized by a bonded consensus — a verdict
   * that merely defaulted when the window elapsed proves nobody wrong — and
   * the target's own recorded vote (stored at attest_replay time) must be
   * on the side that consensus proved wrong. There is no branch here, or
   * anywhere in this contract, where the admin's address changes the
   * outcome (invariant 2).
   * 
   * release_attestation_lock() applies the same slash on its own, so this
   * entrypoint is never required — it only lets anyone slash sooner.
   */
  slash: ({reexecutor, submission_id}: {reexecutor: string, submission_id: u64}, options?: MethodOptions) => Promise<AssembledTransaction<Result<i128>>>

  /**
   * Construct and simulate a submit transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  submit: ({agent, escrow_ref, escrow_value, task_type, input_hash, output_hash, bond}: {agent: string, escrow_ref: Buffer, escrow_value: i128, task_type: TaskType, input_hash: Buffer, output_hash: Buffer, bond: i128}, options?: MethodOptions) => Promise<AssembledTransaction<Result<u64>>>

  /**
   * Construct and simulate a finalize transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The sole writer of terminal submission state and the sole mover of the
   * agent's bond. Idempotent: a repeat call after finalized=true is a pure
   * read with zero storage writes and zero token transfers (invariant 3).
   * Only ever auto-verifies before the window closes when a bonded
   * consensus majority already exists and no challenge is open
   * (invariant 1).
   * 
   * Absent both a challenge and a consensus, a window-elapsed submission
   * defaults to Verified per the PRD's optimistic-verification design (no
   * challenge => no proof of fraud) — unless a re-executor reported a
   * mismatch, in which case the work was contested without being settled
   * and it expires as ExpiredUnverified instead. Either way the verdict is
   * recorded as WindowElapsed, never as a consensus that did not happen.
   * 
   * A challenge that nobody can resolve — re-executors never reached a
   * bonded consensus within one further challenge window of it being
   * opened — expires as ExpiredUnverified and releases both bonds, rather
   * than freezing the agent's and challenger's funds fo
   */
  finalize: ({submission_id}: {submission_id: u64}, options?: MethodOptions) => Promise<AssembledTransaction<Result<Verdict>>>

  /**
   * Construct and simulate a get_vote transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * `reexecutor`'s vote on submission `submission_id`, or `None` if it never
   * voted on it: how it voted, the weight it was tallied with, whether its
   * lock is released and it was slashed, and the reward it has drawn.
   * Read-only, and needs no auth.
   */
  get_vote: ({submission_id, reexecutor}: {submission_id: u64, reexecutor: string}, options?: MethodOptions) => Promise<AssembledTransaction<Option<VoteRecord>>>

  /**
   * Construct and simulate a get_admin transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  get_admin: (options?: MethodOptions) => Promise<AssembledTransaction<Option<string>>>

  /**
   * Construct and simulate a get_config transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  get_config: (options?: MethodOptions) => Promise<AssembledTransaction<Option<ConfigRecord>>>

  /**
   * Construct and simulate a accept_admin transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Second half: the proposed address takes the role. Only that address
   * can call this and it has to sign, which shows its key is held before
   * the old admin gives the role up. The treasury does not move with the
   * role: forfeits keep going where they went until `set_treasury`.
   */
  accept_admin: ({new_admin}: {new_admin: string}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a get_treasury transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The account forfeited bonds and slashed stake are paid to.
   */
  get_treasury: (options?: MethodOptions) => Promise<AssembledTransaction<Option<string>>>

  /**
   * Construct and simulate a set_treasury transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Admin-gated: the account forfeited agent bonds and slashed stake are
   * paid to from now on, submissions already in flight included. It
   * changes who receives the treasury's share and nothing else: no
   * verdict, no amount, and no payment already made. The account must be
   * able to receive the bond asset, because a settlement that cannot pay
   * it fails.
   */
  set_treasury: ({admin, treasury}: {admin: string, treasury: string}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a attest_replay transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Any account with sufficient active stake may attest on any submission
   * (off-chain assignment/scheduling is the backend's job, not an on-chain
   * gate) — unless ConfigRecord::reexecutor_allowlist is on, in which case
   * the admin must also have approved the account. One vote per
   * (submission, reexecutor), enforced by the ReplayAttestation storage
   * guard. Records the raw output hash alongside the vote for later
   * off-chain audit; the contract itself only trusts the boolean `matched`
   * claim plus bonded-majority economics.
   */
  attest_replay: ({reexecutor, submission_id, output_hash, matched}: {reexecutor: string, submission_id: u64, output_hash: Buffer, matched: boolean}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a get_challenge transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  get_challenge: ({id}: {id: u64}, options?: MethodOptions) => Promise<AssembledTransaction<Option<ChallengeRecord>>>

  /**
   * Construct and simulate a propose_admin transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * First half of handing the admin role to another address. Nothing
   * changes hands until that address calls `accept_admin`, so a mistyped
   * address cannot take the role: it can only fail to accept. A later
   * proposal replaces this one.
   * 
   * Like every admin entrypoint, this reads and writes no submission,
   * challenge or vote. Whoever holds the role, it decides no verdict.
   */
  propose_admin: ({admin, new_admin}: {admin: string, new_admin: string}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a update_config transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Admin-gated, additive capability change only (which knobs future
   * submissions use) — never a per-submission or per-dispute override.
   * Every SubmissionRecord snapshots the config values that govern it at
   * submit() time, so this can never retroactively change an in-flight
   * submission's rules.
   */
  update_config: ({admin, config}: {admin: string, config: ConfigRecord}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a get_bond_asset transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The token every bond and stake is paid in. It is set by the constructor
   * and never changes, so a client can read it once to know which token it
   * is about to move, and a backend can check it is configured for the
   * same one.
   */
  get_bond_asset: (options?: MethodOptions) => Promise<AssembledTransaction<Option<string>>>

  /**
   * Construct and simulate a get_submission transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  get_submission: ({id}: {id: u64}, options?: MethodOptions) => Promise<AssembledTransaction<Option<SubmissionRecord>>>

  /**
   * Construct and simulate a open_challenge transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Bond-proportional, snapshotted at submit() time (invariant 5).
   */
  open_challenge: ({challenger, submission_id, bond}: {challenger: string, submission_id: u64, bond: i128}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a withdraw_stake transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Blocked entirely while any of this reexecutor's attestations sit on a
   * not-yet-finalized submission — see release_attestation_lock. A vote is
   * weighted by the full stake at the moment it is cast, but a slash takes a
   * share of the stake at slash time, so any stake allowed to leave before
   * then would be weight that was never at risk. A reexecutor with zero
   * open attestations may withdraw in full, deactivating themselves.
   */
  withdraw_stake: ({reexecutor, amount}: {reexecutor: string, amount: i128}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a get_reward_pool transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * What has been set aside for the winning voters of a submission so far.
   */
  get_reward_pool: ({id}: {id: u64}, options?: MethodOptions) => Promise<AssembledTransaction<i128>>

  /**
   * Construct and simulate a reexecutor_info transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  reexecutor_info: ({reexecutor}: {reexecutor: string}, options?: MethodOptions) => Promise<AssembledTransaction<Option<ReexecutorInfo>>>

  /**
   * Construct and simulate a get_pending_admin transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The address a `propose_admin` is waiting on, if there is one.
   */
  get_pending_admin: (options?: MethodOptions) => Promise<AssembledTransaction<Option<string>>>

  /**
   * Construct and simulate a resolve_challenge transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Permissionless — every precondition is read from already-committed
   * on-chain state (the bonded attestation tally), never from caller
   * identity (invariant 2). Delegates the actual verdict-setting and fund
   * movement to finalize(), which is the single idempotent writer of
   * terminal state (invariant 3).
   * 
   * Re-execution consensus is the only way to resolve a challenge in
   * Phase 1. `ZkProof` is rejected outright: this entrypoint carries no
   * proof, so honouring it would mean taking a registry's word for a proof
   * nobody supplied — and whoever administers that registry could then
   * decide any challenge (invariant 4).
   */
  resolve_challenge: ({submission_id, method}: {submission_id: u64, method: ResolutionMethod}, options?: MethodOptions) => Promise<AssembledTransaction<Result<Verdict>>>

  /**
   * Construct and simulate a claim_voter_reward transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Pays a winning voter what it is owed from the reward pool and has not
   * drawn yet, and returns the amount (0 when there is nothing to pay).
   * release_attestation_lock() already pays the share of the pool as it
   * stands then; this is for what a later slash of a wrong voter adds.
   * Permissionless: the money only ever goes to the voter, and every
   * input is state the contract already holds.
   */
  claim_voter_reward: ({submission_id, reexecutor}: {submission_id: u64, reexecutor: string}, options?: MethodOptions) => Promise<AssembledTransaction<Result<i128>>>

  /**
   * Construct and simulate a register_reexecutor transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Also serves as a stake top-up for an already-registered reexecutor.
   */
  register_reexecutor: ({reexecutor, stake_amount}: {reexecutor: string, stake_amount: i128}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a set_reexecutor_approved transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Admin-gated membership of the voter set, consulted by attest_replay
   * while ConfigRecord::reexecutor_allowlist is on. This is a real admin
   * power: the admin decides who may vote. It exists because bonded
   * consensus is only as strong as the cost of the bond, and on a network
   * where stake is free an open voter set can be captured for nothing.
   * It never decides an individual verdict — every verdict still comes
   * from the votes the approved set casts.
   */
  set_reexecutor_approved: ({admin, reexecutor, approved}: {admin: string, reexecutor: string, approved: boolean}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a release_attestation_lock transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Attester with zero open (unresolved) attestations already withdraws
   * freely; this permissionless bookkeeping call unlocks the counter once
   * a given submission this reexecutor voted on has been finalized, without
   * requiring the contract to enumerate all of a submission's attesters.
   * 
   * A vote the verdict proved wrong is slashed here, before the lock comes
   * off. The lock is the only thing keeping that stake in the contract, so
   * releasing it first would let the voter withdraw ahead of the slash.
   */
  release_attestation_lock: ({submission_id, reexecutor}: {submission_id: u64, reexecutor: string}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

}
export class Client extends ContractClient {
  static async deploy<T = Client>(
        /** Constructor/Initialization Args for the contract's `__constructor` method */
        {admin, bond_asset, config}: {admin: string, bond_asset: string, config: ConfigRecord},
    /** Options for initializing a Client as well as for calling a method, with extras specific to deploying. */
    options: MethodOptions &
      Omit<ContractClientOptions, "contractId"> & {
        /** The hash of the Wasm blob, which must already be installed on-chain. */
        wasmHash: Buffer | string;
        /** Salt used to generate the contract's ID. Passed through to {@link Operation.createCustomContract}. Default: random. */
        salt?: Buffer | Uint8Array;
        /** The format used to decode `wasmHash`, if it's provided as a string. */
        format?: "hex" | "base64";
      }
  ): Promise<AssembledTransaction<T>> {
    return ContractClient.deploy({admin, bond_asset, config}, options)
  }
  constructor(public readonly options: ContractClientOptions) {
    super(
      new ContractSpec([ "AAAAAAAAAsBQZXJtaXNzaW9ubGVzcywgYW5kIHRoZSBjYWxsZXIgY2hvb3NlcyBub3RoaW5nOiBldmVyeSBjaGVjayBkZXJpdmVzCmZyb20gYWxyZWFkeS1jb21taXR0ZWQgb24tY2hhaW4gc3RhdGUsIGFuZCB0aGUgYW1vdW50IGlzIHRoZQpjZmdfcmVleGVjdXRvcl9zbGFzaF9icHMgc2hhcmUgc25hcHNob3R0ZWQgYXQgc3VibWl0KCkgdGltZS4gVGhlCnN1Ym1pc3Npb24gbXVzdCBoYXZlIGJlZW4gZmluYWxpemVkIGJ5IGEgYm9uZGVkIGNvbnNlbnN1cyDigJQgYSB2ZXJkaWN0CnRoYXQgbWVyZWx5IGRlZmF1bHRlZCB3aGVuIHRoZSB3aW5kb3cgZWxhcHNlZCBwcm92ZXMgbm9ib2R5IHdyb25nIOKAlCBhbmQKdGhlIHRhcmdldCdzIG93biByZWNvcmRlZCB2b3RlIChzdG9yZWQgYXQgYXR0ZXN0X3JlcGxheSB0aW1lKSBtdXN0IGJlCm9uIHRoZSBzaWRlIHRoYXQgY29uc2Vuc3VzIHByb3ZlZCB3cm9uZy4gVGhlcmUgaXMgbm8gYnJhbmNoIGhlcmUsIG9yCmFueXdoZXJlIGluIHRoaXMgY29udHJhY3QsIHdoZXJlIHRoZSBhZG1pbidzIGFkZHJlc3MgY2hhbmdlcyB0aGUKb3V0Y29tZSAoaW52YXJpYW50IDIpLgoKcmVsZWFzZV9hdHRlc3RhdGlvbl9sb2NrKCkgYXBwbGllcyB0aGUgc2FtZSBzbGFzaCBvbiBpdHMgb3duLCBzbyB0aGlzCmVudHJ5cG9pbnQgaXMgbmV2ZXIgcmVxdWlyZWQg4oCUIGl0IG9ubHkgbGV0cyBhbnlvbmUgc2xhc2ggc29vbmVyLgAAAAVzbGFzaAAAAAAAAAIAAAAAAAAACnJlZXhlY3V0b3IAAAAAABMAAAAAAAAADXN1Ym1pc3Npb25faWQAAAAAAAAGAAAAAQAAA+kAAAALAAAH0AAAAAVFcnJvcgAAAA==",
        "AAAAAAAAAAAAAAAGc3VibWl0AAAAAAAHAAAAAAAAAAVhZ2VudAAAAAAAABMAAAAAAAAACmVzY3Jvd19yZWYAAAAAA+4AAAAgAAAAAAAAAAxlc2Nyb3dfdmFsdWUAAAALAAAAAAAAAAl0YXNrX3R5cGUAAAAAAAfQAAAACFRhc2tUeXBlAAAAAAAAAAppbnB1dF9oYXNoAAAAAAPuAAAAIAAAAAAAAAALb3V0cHV0X2hhc2gAAAAD7gAAACAAAAAAAAAABGJvbmQAAAALAAAAAQAAA+kAAAAGAAAH0AAAAAVFcnJvcgAAAA==",
        "AAAAAAAABABUaGUgc29sZSB3cml0ZXIgb2YgdGVybWluYWwgc3VibWlzc2lvbiBzdGF0ZSBhbmQgdGhlIHNvbGUgbW92ZXIgb2YgdGhlCmFnZW50J3MgYm9uZC4gSWRlbXBvdGVudDogYSByZXBlYXQgY2FsbCBhZnRlciBmaW5hbGl6ZWQ9dHJ1ZSBpcyBhIHB1cmUKcmVhZCB3aXRoIHplcm8gc3RvcmFnZSB3cml0ZXMgYW5kIHplcm8gdG9rZW4gdHJhbnNmZXJzIChpbnZhcmlhbnQgMykuCk9ubHkgZXZlciBhdXRvLXZlcmlmaWVzIGJlZm9yZSB0aGUgd2luZG93IGNsb3NlcyB3aGVuIGEgYm9uZGVkCmNvbnNlbnN1cyBtYWpvcml0eSBhbHJlYWR5IGV4aXN0cyBhbmQgbm8gY2hhbGxlbmdlIGlzIG9wZW4KKGludmFyaWFudCAxKS4KCkFic2VudCBib3RoIGEgY2hhbGxlbmdlIGFuZCBhIGNvbnNlbnN1cywgYSB3aW5kb3ctZWxhcHNlZCBzdWJtaXNzaW9uCmRlZmF1bHRzIHRvIFZlcmlmaWVkIHBlciB0aGUgUFJEJ3Mgb3B0aW1pc3RpYy12ZXJpZmljYXRpb24gZGVzaWduIChubwpjaGFsbGVuZ2UgPT4gbm8gcHJvb2Ygb2YgZnJhdWQpIOKAlCB1bmxlc3MgYSByZS1leGVjdXRvciByZXBvcnRlZCBhCm1pc21hdGNoLCBpbiB3aGljaCBjYXNlIHRoZSB3b3JrIHdhcyBjb250ZXN0ZWQgd2l0aG91dCBiZWluZyBzZXR0bGVkCmFuZCBpdCBleHBpcmVzIGFzIEV4cGlyZWRVbnZlcmlmaWVkIGluc3RlYWQuIEVpdGhlciB3YXkgdGhlIHZlcmRpY3QgaXMKcmVjb3JkZWQgYXMgV2luZG93RWxhcHNlZCwgbmV2ZXIgYXMgYSBjb25zZW5zdXMgdGhhdCBkaWQgbm90IGhhcHBlbi4KCkEgY2hhbGxlbmdlIHRoYXQgbm9ib2R5IGNhbiByZXNvbHZlIOKAlCByZS1leGVjdXRvcnMgbmV2ZXIgcmVhY2hlZCBhCmJvbmRlZCBjb25zZW5zdXMgd2l0aGluIG9uZSBmdXJ0aGVyIGNoYWxsZW5nZSB3aW5kb3cgb2YgaXQgYmVpbmcKb3BlbmVkIOKAlCBleHBpcmVzIGFzIEV4cGlyZWRVbnZlcmlmaWVkIGFuZCByZWxlYXNlcyBib3RoIGJvbmRzLCByYXRoZXIKdGhhbiBmcmVlemluZyB0aGUgYWdlbnQncyBhbmQgY2hhbGxlbmdlcidzIGZ1bmRzIGZvAAAACGZpbmFsaXplAAAAAQAAAAAAAAANc3VibWlzc2lvbl9pZAAAAAAAAAYAAAABAAAD6QAAB9AAAAAHVmVyZGljdAAAAAfQAAAABUVycm9yAAAA",
        "AAAAAAAAAO9gcmVleGVjdXRvcmAncyB2b3RlIG9uIHN1Ym1pc3Npb24gYHN1Ym1pc3Npb25faWRgLCBvciBgTm9uZWAgaWYgaXQgbmV2ZXIKdm90ZWQgb24gaXQ6IGhvdyBpdCB2b3RlZCwgdGhlIHdlaWdodCBpdCB3YXMgdGFsbGllZCB3aXRoLCB3aGV0aGVyIGl0cwpsb2NrIGlzIHJlbGVhc2VkIGFuZCBpdCB3YXMgc2xhc2hlZCwgYW5kIHRoZSByZXdhcmQgaXQgaGFzIGRyYXduLgpSZWFkLW9ubHksIGFuZCBuZWVkcyBubyBhdXRoLgAAAAAIZ2V0X3ZvdGUAAAACAAAAAAAAAA1zdWJtaXNzaW9uX2lkAAAAAAAABgAAAAAAAAAKcmVleGVjdXRvcgAAAAAAEwAAAAEAAAPoAAAH0AAAAApWb3RlUmVjb3JkAAA=",
        "AAAAAAAAAAAAAAAJZ2V0X2FkbWluAAAAAAAAAAAAAAEAAAPoAAAAEw==",
        "AAAAAAAAAAAAAAAKZ2V0X2NvbmZpZwAAAAAAAAAAAAEAAAPoAAAH0AAAAAxDb25maWdSZWNvcmQ=",
        "AAAAAAAAAQ1TZWNvbmQgaGFsZjogdGhlIHByb3Bvc2VkIGFkZHJlc3MgdGFrZXMgdGhlIHJvbGUuIE9ubHkgdGhhdCBhZGRyZXNzCmNhbiBjYWxsIHRoaXMgYW5kIGl0IGhhcyB0byBzaWduLCB3aGljaCBzaG93cyBpdHMga2V5IGlzIGhlbGQgYmVmb3JlCnRoZSBvbGQgYWRtaW4gZ2l2ZXMgdGhlIHJvbGUgdXAuIFRoZSB0cmVhc3VyeSBkb2VzIG5vdCBtb3ZlIHdpdGggdGhlCnJvbGU6IGZvcmZlaXRzIGtlZXAgZ29pbmcgd2hlcmUgdGhleSB3ZW50IHVudGlsIGBzZXRfdHJlYXN1cnlgLgAAAAAAAAxhY2NlcHRfYWRtaW4AAAABAAAAAAAAAAluZXdfYWRtaW4AAAAAAAATAAAAAQAAA+kAAAACAAAH0AAAAAVFcnJvcgAAAA==",
        "AAAAAAAAADpUaGUgYWNjb3VudCBmb3JmZWl0ZWQgYm9uZHMgYW5kIHNsYXNoZWQgc3Rha2UgYXJlIHBhaWQgdG8uAAAAAAAMZ2V0X3RyZWFzdXJ5AAAAAAAAAAEAAAPoAAAAEw==",
        "AAAAAAAAAVdBZG1pbi1nYXRlZDogdGhlIGFjY291bnQgZm9yZmVpdGVkIGFnZW50IGJvbmRzIGFuZCBzbGFzaGVkIHN0YWtlIGFyZQpwYWlkIHRvIGZyb20gbm93IG9uLCBzdWJtaXNzaW9ucyBhbHJlYWR5IGluIGZsaWdodCBpbmNsdWRlZC4gSXQKY2hhbmdlcyB3aG8gcmVjZWl2ZXMgdGhlIHRyZWFzdXJ5J3Mgc2hhcmUgYW5kIG5vdGhpbmcgZWxzZTogbm8KdmVyZGljdCwgbm8gYW1vdW50LCBhbmQgbm8gcGF5bWVudCBhbHJlYWR5IG1hZGUuIFRoZSBhY2NvdW50IG11c3QgYmUKYWJsZSB0byByZWNlaXZlIHRoZSBib25kIGFzc2V0LCBiZWNhdXNlIGEgc2V0dGxlbWVudCB0aGF0IGNhbm5vdCBwYXkKaXQgZmFpbHMuAAAAAAxzZXRfdHJlYXN1cnkAAAACAAAAAAAAAAVhZG1pbgAAAAAAABMAAAAAAAAACHRyZWFzdXJ5AAAAEwAAAAEAAAPpAAAAAgAAB9AAAAAFRXJyb3IAAAA=",
        "AAAAAAAAAIBSdW5zIG9uY2UsIGF0b21pY2FsbHkgd2l0aCBkZXBsb3ltZW50LCBzbyB0aGVyZSBpcyBubyB3aW5kb3cgaW4gd2hpY2gKc29tZWJvZHkgb3RoZXIgdGhhbiB0aGUgZGVwbG95ZXIgY2FuIGNsYWltIHRoZSBhZG1pbiByb2xlLgAAAA1fX2NvbnN0cnVjdG9yAAAAAAAAAwAAAAAAAAAFYWRtaW4AAAAAAAATAAAAAAAAAApib25kX2Fzc2V0AAAAAAATAAAAAAAAAAZjb25maWcAAAAAB9AAAAAMQ29uZmlnUmVjb3JkAAAAAA==",
        "AAAAAAAAAgJBbnkgYWNjb3VudCB3aXRoIHN1ZmZpY2llbnQgYWN0aXZlIHN0YWtlIG1heSBhdHRlc3Qgb24gYW55IHN1Ym1pc3Npb24KKG9mZi1jaGFpbiBhc3NpZ25tZW50L3NjaGVkdWxpbmcgaXMgdGhlIGJhY2tlbmQncyBqb2IsIG5vdCBhbiBvbi1jaGFpbgpnYXRlKSDigJQgdW5sZXNzIENvbmZpZ1JlY29yZDo6cmVleGVjdXRvcl9hbGxvd2xpc3QgaXMgb24sIGluIHdoaWNoIGNhc2UKdGhlIGFkbWluIG11c3QgYWxzbyBoYXZlIGFwcHJvdmVkIHRoZSBhY2NvdW50LiBPbmUgdm90ZSBwZXIKKHN1Ym1pc3Npb24sIHJlZXhlY3V0b3IpLCBlbmZvcmNlZCBieSB0aGUgUmVwbGF5QXR0ZXN0YXRpb24gc3RvcmFnZQpndWFyZC4gUmVjb3JkcyB0aGUgcmF3IG91dHB1dCBoYXNoIGFsb25nc2lkZSB0aGUgdm90ZSBmb3IgbGF0ZXIKb2ZmLWNoYWluIGF1ZGl0OyB0aGUgY29udHJhY3QgaXRzZWxmIG9ubHkgdHJ1c3RzIHRoZSBib29sZWFuIGBtYXRjaGVkYApjbGFpbSBwbHVzIGJvbmRlZC1tYWpvcml0eSBlY29ub21pY3MuAAAAAAANYXR0ZXN0X3JlcGxheQAAAAAAAAQAAAAAAAAACnJlZXhlY3V0b3IAAAAAABMAAAAAAAAADXN1Ym1pc3Npb25faWQAAAAAAAAGAAAAAAAAAAtvdXRwdXRfaGFzaAAAAAPuAAAAIAAAAAAAAAAHbWF0Y2hlZAAAAAABAAAAAQAAA+kAAAACAAAH0AAAAAVFcnJvcgAAAA==",
        "AAAAAAAAAAAAAAANZ2V0X2NoYWxsZW5nZQAAAAAAAAEAAAAAAAAAAmlkAAAAAAAGAAAAAQAAA+gAAAfQAAAAD0NoYWxsZW5nZVJlY29yZAA=",
        "AAAAAAAAAWhGaXJzdCBoYWxmIG9mIGhhbmRpbmcgdGhlIGFkbWluIHJvbGUgdG8gYW5vdGhlciBhZGRyZXNzLiBOb3RoaW5nCmNoYW5nZXMgaGFuZHMgdW50aWwgdGhhdCBhZGRyZXNzIGNhbGxzIGBhY2NlcHRfYWRtaW5gLCBzbyBhIG1pc3R5cGVkCmFkZHJlc3MgY2Fubm90IHRha2UgdGhlIHJvbGU6IGl0IGNhbiBvbmx5IGZhaWwgdG8gYWNjZXB0LiBBIGxhdGVyCnByb3Bvc2FsIHJlcGxhY2VzIHRoaXMgb25lLgoKTGlrZSBldmVyeSBhZG1pbiBlbnRyeXBvaW50LCB0aGlzIHJlYWRzIGFuZCB3cml0ZXMgbm8gc3VibWlzc2lvbiwKY2hhbGxlbmdlIG9yIHZvdGUuIFdob2V2ZXIgaG9sZHMgdGhlIHJvbGUsIGl0IGRlY2lkZXMgbm8gdmVyZGljdC4AAAANcHJvcG9zZV9hZG1pbgAAAAAAAAIAAAAAAAAABWFkbWluAAAAAAAAEwAAAAAAAAAJbmV3X2FkbWluAAAAAAAAEwAAAAEAAAPpAAAAAgAAB9AAAAAFRXJyb3IAAAA=",
        "AAAAAAAAASFBZG1pbi1nYXRlZCwgYWRkaXRpdmUgY2FwYWJpbGl0eSBjaGFuZ2Ugb25seSAod2hpY2gga25vYnMgZnV0dXJlCnN1Ym1pc3Npb25zIHVzZSkg4oCUIG5ldmVyIGEgcGVyLXN1Ym1pc3Npb24gb3IgcGVyLWRpc3B1dGUgb3ZlcnJpZGUuCkV2ZXJ5IFN1Ym1pc3Npb25SZWNvcmQgc25hcHNob3RzIHRoZSBjb25maWcgdmFsdWVzIHRoYXQgZ292ZXJuIGl0IGF0CnN1Ym1pdCgpIHRpbWUsIHNvIHRoaXMgY2FuIG5ldmVyIHJldHJvYWN0aXZlbHkgY2hhbmdlIGFuIGluLWZsaWdodApzdWJtaXNzaW9uJ3MgcnVsZXMuAAAAAAAADXVwZGF0ZV9jb25maWcAAAAAAAACAAAAAAAAAAVhZG1pbgAAAAAAABMAAAAAAAAABmNvbmZpZwAAAAAH0AAAAAxDb25maWdSZWNvcmQAAAABAAAD6QAAAAIAAAfQAAAABUVycm9yAAAA",
        "AAAAAAAAANtUaGUgdG9rZW4gZXZlcnkgYm9uZCBhbmQgc3Rha2UgaXMgcGFpZCBpbi4gSXQgaXMgc2V0IGJ5IHRoZSBjb25zdHJ1Y3RvcgphbmQgbmV2ZXIgY2hhbmdlcywgc28gYSBjbGllbnQgY2FuIHJlYWQgaXQgb25jZSB0byBrbm93IHdoaWNoIHRva2VuIGl0CmlzIGFib3V0IHRvIG1vdmUsIGFuZCBhIGJhY2tlbmQgY2FuIGNoZWNrIGl0IGlzIGNvbmZpZ3VyZWQgZm9yIHRoZQpzYW1lIG9uZS4AAAAADmdldF9ib25kX2Fzc2V0AAAAAAAAAAAAAQAAA+gAAAAT",
        "AAAAAAAAAAAAAAAOZ2V0X3N1Ym1pc3Npb24AAAAAAAEAAAAAAAAAAmlkAAAAAAAGAAAAAQAAA+gAAAfQAAAAEFN1Ym1pc3Npb25SZWNvcmQ=",
        "AAAAAAAAAD5Cb25kLXByb3BvcnRpb25hbCwgc25hcHNob3R0ZWQgYXQgc3VibWl0KCkgdGltZSAoaW52YXJpYW50IDUpLgAAAAAADm9wZW5fY2hhbGxlbmdlAAAAAAADAAAAAAAAAApjaGFsbGVuZ2VyAAAAAAATAAAAAAAAAA1zdWJtaXNzaW9uX2lkAAAAAAAABgAAAAAAAAAEYm9uZAAAAAsAAAABAAAD6QAAAAIAAAfQAAAABUVycm9yAAAA",
        "AAAAAAAAAaNCbG9ja2VkIGVudGlyZWx5IHdoaWxlIGFueSBvZiB0aGlzIHJlZXhlY3V0b3IncyBhdHRlc3RhdGlvbnMgc2l0IG9uIGEKbm90LXlldC1maW5hbGl6ZWQgc3VibWlzc2lvbiDigJQgc2VlIHJlbGVhc2VfYXR0ZXN0YXRpb25fbG9jay4gQSB2b3RlIGlzCndlaWdodGVkIGJ5IHRoZSBmdWxsIHN0YWtlIGF0IHRoZSBtb21lbnQgaXQgaXMgY2FzdCwgYnV0IGEgc2xhc2ggdGFrZXMgYQpzaGFyZSBvZiB0aGUgc3Rha2UgYXQgc2xhc2ggdGltZSwgc28gYW55IHN0YWtlIGFsbG93ZWQgdG8gbGVhdmUgYmVmb3JlCnRoZW4gd291bGQgYmUgd2VpZ2h0IHRoYXQgd2FzIG5ldmVyIGF0IHJpc2suIEEgcmVleGVjdXRvciB3aXRoIHplcm8Kb3BlbiBhdHRlc3RhdGlvbnMgbWF5IHdpdGhkcmF3IGluIGZ1bGwsIGRlYWN0aXZhdGluZyB0aGVtc2VsdmVzLgAAAAAOd2l0aGRyYXdfc3Rha2UAAAAAAAIAAAAAAAAACnJlZXhlY3V0b3IAAAAAABMAAAAAAAAABmFtb3VudAAAAAAACwAAAAEAAAPpAAAAAgAAB9AAAAAFRXJyb3IAAAA=",
        "AAAAAAAAAEZXaGF0IGhhcyBiZWVuIHNldCBhc2lkZSBmb3IgdGhlIHdpbm5pbmcgdm90ZXJzIG9mIGEgc3VibWlzc2lvbiBzbyBmYXIuAAAAAAAPZ2V0X3Jld2FyZF9wb29sAAAAAAEAAAAAAAAAAmlkAAAAAAAGAAAAAQAAAAs=",
        "AAAAAAAAAAAAAAAPcmVleGVjdXRvcl9pbmZvAAAAAAEAAAAAAAAACnJlZXhlY3V0b3IAAAAAABMAAAABAAAD6AAAB9AAAAAOUmVleGVjdXRvckluZm8AAA==",
        "AAAAAAAAAD1UaGUgYWRkcmVzcyBhIGBwcm9wb3NlX2FkbWluYCBpcyB3YWl0aW5nIG9uLCBpZiB0aGVyZSBpcyBvbmUuAAAAAAAAEWdldF9wZW5kaW5nX2FkbWluAAAAAAAAAAAAAAEAAAPoAAAAEw==",
        "AAAAAAAAAmBQZXJtaXNzaW9ubGVzcyDigJQgZXZlcnkgcHJlY29uZGl0aW9uIGlzIHJlYWQgZnJvbSBhbHJlYWR5LWNvbW1pdHRlZApvbi1jaGFpbiBzdGF0ZSAodGhlIGJvbmRlZCBhdHRlc3RhdGlvbiB0YWxseSksIG5ldmVyIGZyb20gY2FsbGVyCmlkZW50aXR5IChpbnZhcmlhbnQgMikuIERlbGVnYXRlcyB0aGUgYWN0dWFsIHZlcmRpY3Qtc2V0dGluZyBhbmQgZnVuZAptb3ZlbWVudCB0byBmaW5hbGl6ZSgpLCB3aGljaCBpcyB0aGUgc2luZ2xlIGlkZW1wb3RlbnQgd3JpdGVyIG9mCnRlcm1pbmFsIHN0YXRlIChpbnZhcmlhbnQgMykuCgpSZS1leGVjdXRpb24gY29uc2Vuc3VzIGlzIHRoZSBvbmx5IHdheSB0byByZXNvbHZlIGEgY2hhbGxlbmdlIGluClBoYXNlIDEuIGBaa1Byb29mYCBpcyByZWplY3RlZCBvdXRyaWdodDogdGhpcyBlbnRyeXBvaW50IGNhcnJpZXMgbm8KcHJvb2YsIHNvIGhvbm91cmluZyBpdCB3b3VsZCBtZWFuIHRha2luZyBhIHJlZ2lzdHJ5J3Mgd29yZCBmb3IgYSBwcm9vZgpub2JvZHkgc3VwcGxpZWQg4oCUIGFuZCB3aG9ldmVyIGFkbWluaXN0ZXJzIHRoYXQgcmVnaXN0cnkgY291bGQgdGhlbgpkZWNpZGUgYW55IGNoYWxsZW5nZSAoaW52YXJpYW50IDQpLgAAABFyZXNvbHZlX2NoYWxsZW5nZQAAAAAAAAIAAAAAAAAADXN1Ym1pc3Npb25faWQAAAAAAAAGAAAAAAAAAAZtZXRob2QAAAAAB9AAAAAQUmVzb2x1dGlvbk1ldGhvZAAAAAEAAAPpAAAH0AAAAAdWZXJkaWN0AAAAB9AAAAAFRXJyb3IAAAA=",
        "AAAAAAAAAXxQYXlzIGEgd2lubmluZyB2b3RlciB3aGF0IGl0IGlzIG93ZWQgZnJvbSB0aGUgcmV3YXJkIHBvb2wgYW5kIGhhcyBub3QKZHJhd24geWV0LCBhbmQgcmV0dXJucyB0aGUgYW1vdW50ICgwIHdoZW4gdGhlcmUgaXMgbm90aGluZyB0byBwYXkpLgpyZWxlYXNlX2F0dGVzdGF0aW9uX2xvY2soKSBhbHJlYWR5IHBheXMgdGhlIHNoYXJlIG9mIHRoZSBwb29sIGFzIGl0CnN0YW5kcyB0aGVuOyB0aGlzIGlzIGZvciB3aGF0IGEgbGF0ZXIgc2xhc2ggb2YgYSB3cm9uZyB2b3RlciBhZGRzLgpQZXJtaXNzaW9ubGVzczogdGhlIG1vbmV5IG9ubHkgZXZlciBnb2VzIHRvIHRoZSB2b3RlciwgYW5kIGV2ZXJ5CmlucHV0IGlzIHN0YXRlIHRoZSBjb250cmFjdCBhbHJlYWR5IGhvbGRzLgAAABJjbGFpbV92b3Rlcl9yZXdhcmQAAAAAAAIAAAAAAAAADXN1Ym1pc3Npb25faWQAAAAAAAAGAAAAAAAAAApyZWV4ZWN1dG9yAAAAAAATAAAAAQAAA+kAAAALAAAH0AAAAAVFcnJvcgAAAA==",
        "AAAAAAAAAENBbHNvIHNlcnZlcyBhcyBhIHN0YWtlIHRvcC11cCBmb3IgYW4gYWxyZWFkeS1yZWdpc3RlcmVkIHJlZXhlY3V0b3IuAAAAABNyZWdpc3Rlcl9yZWV4ZWN1dG9yAAAAAAIAAAAAAAAACnJlZXhlY3V0b3IAAAAAABMAAAAAAAAADHN0YWtlX2Ftb3VudAAAAAsAAAABAAAD6QAAAAIAAAfQAAAABUVycm9yAAAA",
        "AAAAAAAAAb1BZG1pbi1nYXRlZCBtZW1iZXJzaGlwIG9mIHRoZSB2b3RlciBzZXQsIGNvbnN1bHRlZCBieSBhdHRlc3RfcmVwbGF5CndoaWxlIENvbmZpZ1JlY29yZDo6cmVleGVjdXRvcl9hbGxvd2xpc3QgaXMgb24uIFRoaXMgaXMgYSByZWFsIGFkbWluCnBvd2VyOiB0aGUgYWRtaW4gZGVjaWRlcyB3aG8gbWF5IHZvdGUuIEl0IGV4aXN0cyBiZWNhdXNlIGJvbmRlZApjb25zZW5zdXMgaXMgb25seSBhcyBzdHJvbmcgYXMgdGhlIGNvc3Qgb2YgdGhlIGJvbmQsIGFuZCBvbiBhIG5ldHdvcmsKd2hlcmUgc3Rha2UgaXMgZnJlZSBhbiBvcGVuIHZvdGVyIHNldCBjYW4gYmUgY2FwdHVyZWQgZm9yIG5vdGhpbmcuCkl0IG5ldmVyIGRlY2lkZXMgYW4gaW5kaXZpZHVhbCB2ZXJkaWN0IOKAlCBldmVyeSB2ZXJkaWN0IHN0aWxsIGNvbWVzCmZyb20gdGhlIHZvdGVzIHRoZSBhcHByb3ZlZCBzZXQgY2FzdHMuAAAAAAAAF3NldF9yZWV4ZWN1dG9yX2FwcHJvdmVkAAAAAAMAAAAAAAAABWFkbWluAAAAAAAAEwAAAAAAAAAKcmVleGVjdXRvcgAAAAAAEwAAAAAAAAAIYXBwcm92ZWQAAAABAAAAAQAAA+kAAAACAAAH0AAAAAVFcnJvcgAAAA==",
        "AAAAAAAAAelBdHRlc3RlciB3aXRoIHplcm8gb3BlbiAodW5yZXNvbHZlZCkgYXR0ZXN0YXRpb25zIGFscmVhZHkgd2l0aGRyYXdzCmZyZWVseTsgdGhpcyBwZXJtaXNzaW9ubGVzcyBib29ra2VlcGluZyBjYWxsIHVubG9ja3MgdGhlIGNvdW50ZXIgb25jZQphIGdpdmVuIHN1Ym1pc3Npb24gdGhpcyByZWV4ZWN1dG9yIHZvdGVkIG9uIGhhcyBiZWVuIGZpbmFsaXplZCwgd2l0aG91dApyZXF1aXJpbmcgdGhlIGNvbnRyYWN0IHRvIGVudW1lcmF0ZSBhbGwgb2YgYSBzdWJtaXNzaW9uJ3MgYXR0ZXN0ZXJzLgoKQSB2b3RlIHRoZSB2ZXJkaWN0IHByb3ZlZCB3cm9uZyBpcyBzbGFzaGVkIGhlcmUsIGJlZm9yZSB0aGUgbG9jayBjb21lcwpvZmYuIFRoZSBsb2NrIGlzIHRoZSBvbmx5IHRoaW5nIGtlZXBpbmcgdGhhdCBzdGFrZSBpbiB0aGUgY29udHJhY3QsIHNvCnJlbGVhc2luZyBpdCBmaXJzdCB3b3VsZCBsZXQgdGhlIHZvdGVyIHdpdGhkcmF3IGFoZWFkIG9mIHRoZSBzbGFzaC4AAAAAAAAYcmVsZWFzZV9hdHRlc3RhdGlvbl9sb2NrAAAAAgAAAAAAAAANc3VibWlzc2lvbl9pZAAAAAAAAAYAAAAAAAAACnJlZXhlY3V0b3IAAAAAABMAAAABAAAD6QAAAAIAAAfQAAAABUVycm9yAAAA",
        "AAAABQAAAAAAAAAAAAAAB1NsYXNoZWQAAAAAAQAAAAdzbGFzaGVkAAAAAAUAAAAAAAAADXN1Ym1pc3Npb25faWQAAAAAAAAGAAAAAQAAAAAAAAAKcmVleGVjdXRvcgAAAAAAEwAAAAAAAAAAAAAABmFtb3VudAAAAAAACwAAAAAAAAAAAAAADXRvX2NoYWxsZW5nZXIAAAAAAAALAAAAAAAAAAAAAAALdG9fdHJlYXN1cnkAAAAACwAAAAAAAAAC",
        "AAAABQAAAAAAAAAAAAAACUZpbmFsaXplZAAAAAAAAAEAAAAJZmluYWxpemVkAAAAAAAAAgAAAAAAAAANc3VibWlzc2lvbl9pZAAAAAAAAAYAAAABAAAAAAAAAAd2ZXJkaWN0AAAAB9AAAAAHVmVyZGljdAAAAAAAAAAAAg==",
        "AAAABQAAAQxXaGF0IGZpbmFsaXplKCkgcGFpZCBvdXQgb2YgdGhlIHN1Ym1pc3Npb24ncyBib25kcywgcHVibGlzaGVkIG9uY2UgZXZlbgp3aGVuIHNvbWUgYW1vdW50cyBhcmUgemVyby4gYHRvX3RyZWFzdXJ5YCBnb2VzIHRvIHRoZSB0cmVhc3VyeSBhZGRyZXNzLgpBIHNoYXJlIHNldCBhc2lkZSBmb3Igd2lubmluZyB2b3RlcnMgaXMgaW4gbm9uZSBvZiB0aGUgdGhyZWU7IGl0IGxlYXZlcwp0aGUgY29udHJhY3QgbGF0ZXIgYW5kIGlzIHJlcG9ydGVkIGJ5IFZvdGVyUmV3YXJkZWQuAAAAAAAAAAtCb25kU2V0dGxlZAAAAAABAAAADGJvbmRfc2V0dGxlZAAAAAQAAAAAAAAADXN1Ym1pc3Npb25faWQAAAAAAAAGAAAAAQAAAAAAAAAIdG9fYWdlbnQAAAALAAAAAAAAAAAAAAANdG9fY2hhbGxlbmdlcgAAAAAAAAsAAAAAAAAAAAAAAAt0b190cmVhc3VyeQAAAAALAAAAAAAAAAI=",
        "AAAABQAAAAAAAAAAAAAADEFkbWluQ2hhbmdlZAAAAAEAAAANYWRtaW5fY2hhbmdlZAAAAAAAAAIAAAAAAAAACW5ld19hZG1pbgAAAAAAABMAAAABAAAAAAAAAAlvbGRfYWRtaW4AAAAAAAATAAAAAAAAAAI=",
        "AAAABQAAAAAAAAAAAAAADUFkbWluUHJvcG9zZWQAAAAAAAABAAAADmFkbWluX3Byb3Bvc2VkAAAAAAACAAAAAAAAAA5wcm9wb3NlZF9hZG1pbgAAAAAAEwAAAAEAAAAAAAAABWFkbWluAAAAAAAAEwAAAAAAAAAC",
        "AAAABQAAAGdUaGUgY29uZmlnIGZ1dHVyZSBzdWJtaXNzaW9ucyB3aWxsIHNuYXBzaG90LiBQdWJsaXNoZWQgYnkgdGhlIGNvbnN0cnVjdG9yCmFuZCBieSBldmVyeSB1cGRhdGVfY29uZmlnKCkuAAAAAAAAAAANQ29uZmlnVXBkYXRlZAAAAAAAAAEAAAAOY29uZmlnX3VwZGF0ZWQAAAAAAAEAAAAAAAAABmNvbmZpZwAAAAAH0AAAAAxDb25maWdSZWNvcmQAAAAAAAAAAg==",
        "AAAABQAAANRBIHJlLWV4ZWN1dG9yIHRoYXQgdm90ZWQgd2l0aCB0aGUgY29uc2Vuc3VzIHdhcyBwYWlkIGl0cyBzaGFyZSBvZiB0aGUKc3VibWlzc2lvbidzIHJld2FyZCBwb29sLiBgYW1vdW50YCBpcyB3aGF0IHRoaXMgcGF5bWVudCBtb3ZlZDsgYSB2b3RlcgpjYW4gYmUgcGFpZCBtb3JlIHRoYW4gb25jZSB3aGVuIHRoZSBwb29sIGdyb3dzIGFmdGVyIGl0cyBmaXJzdCBwYXltZW50LgAAAAAAAAANVm90ZXJSZXdhcmRlZAAAAAAAAAEAAAAOdm90ZXJfcmV3YXJkZWQAAAAAAAMAAAAAAAAADXN1Ym1pc3Npb25faWQAAAAAAAAGAAAAAQAAAAAAAAAKcmVleGVjdXRvcgAAAAAAEwAAAAAAAAAAAAAABmFtb3VudAAAAAAACwAAAAAAAAAC",
        "AAAABQAAAAAAAAAAAAAADlJlcGxheUF0dGVzdGVkAAAAAAABAAAAD3JlcGxheV9hdHRlc3RlZAAAAAAEAAAAAAAAAA1zdWJtaXNzaW9uX2lkAAAAAAAABgAAAAEAAAAAAAAACnJlZXhlY3V0b3IAAAAAABMAAAAAAAAAAAAAAAtvdXRwdXRfaGFzaAAAAAPuAAAAIAAAAAAAAAAAAAAAB21hdGNoZWQAAAAAAQAAAAAAAAAC",
        "AAAABQAAAAAAAAAAAAAAD0NoYWxsZW5nZU9wZW5lZAAAAAABAAAAEGNoYWxsZW5nZV9vcGVuZWQAAAADAAAAAAAAAA1zdWJtaXNzaW9uX2lkAAAAAAAABgAAAAEAAAAAAAAACmNoYWxsZW5nZXIAAAAAABMAAAAAAAAAAAAAAARib25kAAAACwAAAAAAAAAC",
        "AAAABQAAAAAAAAAAAAAAD1RyZWFzdXJ5Q2hhbmdlZAAAAAABAAAAEHRyZWFzdXJ5X2NoYW5nZWQAAAACAAAAAAAAAAxuZXdfdHJlYXN1cnkAAAATAAAAAQAAAAAAAAAMb2xkX3RyZWFzdXJ5AAAAEwAAAAAAAAAC",
        "AAAABQAAAM5UaGUgY2hhbGxlbmdlIGxhcHNlZCB3aXRoIG5vIHJlc29sdXRpb246IG5vIHF1b3J1bSByZWFjaGVkIGEgY29uc2Vuc3VzIGluCnRoZSB3aW5kb3cgYWZ0ZXIgaXQgd2FzIG9wZW5lZCwgYW5kIGJvdGggYm9uZHMgd2VyZSByZXR1cm5lZC4gYGZpbmFsaXplYApwdWJsaXNoZXMgaXQsIGJlY2F1c2Ugbm90aGluZyBlbHNlIGNsb3NlcyBzdWNoIGEgY2hhbGxlbmdlLgAAAAAAAAAAABBDaGFsbGVuZ2VFeHBpcmVkAAAAAQAAABFjaGFsbGVuZ2VfZXhwaXJlZAAAAAAAAAEAAAAAAAAADXN1Ym1pc3Npb25faWQAAAAAAAAGAAAAAQAAAAI=",
        "AAAABQAAAAAAAAAAAAAAEUNoYWxsZW5nZVJlc29sdmVkAAAAAAAAAQAAABJjaGFsbGVuZ2VfcmVzb2x2ZWQAAAAAAAMAAAAAAAAADXN1Ym1pc3Npb25faWQAAAAAAAAGAAAAAQAAAAAAAAAKcmVzb2x1dGlvbgAAAAAH0AAAAApSZXNvbHV0aW9uAAAAAAAAAAAAAAAAAAZtZXRob2QAAAAAB9AAAAAQUmVzb2x1dGlvbk1ldGhvZAAAAAAAAAAC",
        "AAAABQAAAAAAAAAAAAAAEVN1Ym1pc3Npb25DcmVhdGVkAAAAAAAAAQAAABJzdWJtaXNzaW9uX2NyZWF0ZWQAAAAAAAUAAAAAAAAADXN1Ym1pc3Npb25faWQAAAAAAAAGAAAAAQAAAAAAAAAFYWdlbnQAAAAAAAATAAAAAAAAAAAAAAAKZXNjcm93X3JlZgAAAAAD7gAAACAAAAAAAAAAAAAAAAxlc2Nyb3dfdmFsdWUAAAALAAAAAAAAAAAAAAAEYm9uZAAAAAsAAAAAAAAAAg==",
        "AAAABQAAAAAAAAAAAAAAFFJlZXhlY3V0b3JSZWdpc3RlcmVkAAAAAQAAABVyZWV4ZWN1dG9yX3JlZ2lzdGVyZWQAAAAAAAADAAAAAAAAAApyZWV4ZWN1dG9yAAAAAAATAAAAAQAAAAAAAAAMc3Rha2VfYW1vdW50AAAACwAAAAAAAAAAAAAABmFjdGl2ZQAAAAAAAQAAAAAAAAAC",
        "AAAABQAAAHZBIHJlLWV4ZWN1dG9yJ3Mgdm90ZSBvbiBhIGZpbmFsaXplZCBzdWJtaXNzaW9uIHN0b3BwZWQgbG9ja2luZyBpdHMgc3Rha2UuCmBvcGVuX2F0dGVzdGF0aW9uc2AgaXMgd2hhdCBpcyBzdGlsbCBsb2NrZWQuAAAAAAAAAAAAF0F0dGVzdGF0aW9uTG9ja1JlbGVhc2VkAAAAAAEAAAAZYXR0ZXN0YXRpb25fbG9ja19yZWxlYXNlZAAAAAAAAAMAAAAAAAAADXN1Ym1pc3Npb25faWQAAAAAAAAGAAAAAQAAAAAAAAAKcmVleGVjdXRvcgAAAAAAEwAAAAAAAAAAAAAAEW9wZW5fYXR0ZXN0YXRpb25zAAAAAAAABAAAAAAAAAAC",
        "AAAABQAAAAAAAAAAAAAAGFJlZXhlY3V0b3JTdGFrZVdpdGhkcmF3bgAAAAEAAAAacmVleGVjdXRvcl9zdGFrZV93aXRoZHJhd24AAAAAAAMAAAAAAAAACnJlZXhlY3V0b3IAAAAAABMAAAABAAAAAAAAAAluZXdfc3Rha2UAAAAAAAALAAAAAAAAAAAAAAAGYWN0aXZlAAAAAAABAAAAAAAAAAI=",
        "AAAABQAAAAAAAAAAAAAAGVJlZXhlY3V0b3JBcHByb3ZhbENoYW5nZWQAAAAAAAABAAAAG3JlZXhlY3V0b3JfYXBwcm92YWxfY2hhbmdlZAAAAAACAAAAAAAAAApyZWV4ZWN1dG9yAAAAAAATAAAAAQAAAAAAAAAIYXBwcm92ZWQAAAABAAAAAAAAAAI=",
        "AAAAAgAAAAAAAAAAAAAAB1ZlcmRpY3QAAAAABQAAAAAAAAAAAAAAB1BlbmRpbmcAAAAAAAAAAAAAAAAIVmVyaWZpZWQAAAAAAAAAAAAAAAhEaXNwdXRlZAAAAAAAAAAAAAAAB1NsYXNoZWQAAAAAAAAAAAAAAAARRXhwaXJlZFVudmVyaWZpZWQAAAA=",
        "AAAAAgAAALhUaGUgc2hhcGUgb2YgdGFzayBhIHN1Ym1pc3Npb24gY2xhaW1zIHRvIGhhdmUgY29tcGxldGVkLgpgVW52ZXJpZmlhYmxlYCBpcyByZXNlcnZlZDogYEVzY3Jvd0dhdGU6OnN1Ym1pdGAgcmVqZWN0cyBpdCB3aXRoCmBFcnJvcjo6SW52YWxpZFRhc2tUeXBlYCwgc28gbm8gc3VibWlzc2lvbiBjYW4gY2FycnkgaXQgdG9kYXkuAAAAAAAAAAhUYXNrVHlwZQAAAAMAAAAAAAAAAAAAAA1EZXRlcm1pbmlzdGljAAAAAAAAAAAAAAAAAAAJUmV0cmlldmFsAAAAAAAAAAAAAAAAAAAMVW52ZXJpZmlhYmxl",
        "AAAAAgAAAAAAAAAAAAAAClJlc29sdXRpb24AAAAAAAQAAAAAAAAAAAAAAAROb25lAAAAAAAAAAAAAAAGVXBoZWxkAAAAAAAAAAAAAAAAAAhSZWplY3RlZAAAAAAAAAB6Tm9ib2R5IHJlc29sdmVkIHRoZSBjaGFsbGVuZ2UgYmVmb3JlIGl0IGxhcHNlZCwgYW5kIGJvdGggYm9uZHMgd2VudApiYWNrLiBXcml0dGVuIGJ5IGBmaW5hbGl6ZWAsIG5ldmVyIGNob3NlbiBieSBhIGNhbGxlci4AAAAAAAdFeHBpcmVkAA==",
        "AAAAAQAAAF9PbmUgcmUtZXhlY3V0b3IncyB2b3RlIG9uIG9uZSBzdWJtaXNzaW9uLCBhcyBgRXNjcm93R2F0ZTo6Z2V0X3ZvdGVgIHJlYWRzCml0IGJhY2sgZnJvbSBzdG9yYWdlLgAAAAAAAAAAClZvdGVSZWNvcmQAAAAAAAUAAABDSG93IGl0IHZvdGVkOiBgdHJ1ZWAgaWYgaXRzIHJlcGxheSBtYXRjaGVkIHRoZSBjbGFpbWVkIG91dHB1dCBoYXNoLgAAAAAHbWF0Y2hlZAAAAAABAAAAOkl0cyBhdHRlc3RhdGlvbiBsb2NrIG9uIHRoaXMgc3VibWlzc2lvbiBoYXMgYmVlbiByZWxlYXNlZC4AAAAAAAhyZWxlYXNlZAAAAAEAAAA5VGhlIHZvdGVyIHJld2FyZCBpdCBoYXMgZHJhd24gZm9yIHRoaXMgc3VibWlzc2lvbiBzbyBmYXIuAAAAAAAAC3Jld2FyZF9wYWlkAAAAAAsAAAAzSXQgd2FzIHNsYXNoZWQgZm9yIGEgd3Jvbmcgdm90ZSBvbiB0aGlzIHN1Ym1pc3Npb24uAAAAAAdzbGFzaGVkAAAAAAEAAACMVGhlIHN0YWtlIGl0cyB2b3RlIHdhcyB0YWxsaWVkIHdpdGgsIGZpeGVkIHdoZW4gaXQgdm90ZWQuIEEgcmV3YXJkIGlzCnNoYXJlZCBieSB0aGlzIHdlaWdodCwgYW5kIGEgbGF0ZXIgc2xhc2ggb3IgdG9wLXVwIGRvZXMgbm90IGNoYW5nZSBpdC4AAAAGd2VpZ2h0AAAAAAAL",
        "AAAAAQAAAAAAAAAAAAAADENvbmZpZ1JlY29yZAAAAAwAAAA5TWluaW11bSBhZ2VudCBib25kIGFzIGJwcyBvZiBlc2Nyb3dfdmFsdWUsIGUuZy4gNTAwID0gNSUuAAAAAAAAEmFnZW50X2JvbmRfbWluX2JwcwAAAAAABAAAAC9NaW5pbXVtIGNoYWxsZW5nZXIgYm9uZCBhcyBicHMgb2YgZXNjcm93X3ZhbHVlLgAAAAAXY2hhbGxlbmdlcl9ib25kX21pbl9icHMAAAAABAAAAAAAAAAPbWluX3N0YWtlX2Zsb29yAAAAAAsAAAAAAAAAFnF1b3J1bV9taW5fcmVleGVjdXRvcnMAAAAAAAQAAABRQmFzaXMgcG9pbnRzLCBtdXN0IGJlIGluIFs1MTAwLCAxMDAwMF0g4oCUIGJvdW5kcyBlbmZvcmNlZCBhdCB1cGRhdGVfY29uZmlnIHRpbWUuAAAAAAAAGHF1b3J1bV9zdXBlcm1ham9yaXR5X2JwcwAAAAQAAAClV2hlbiB0cnVlLCBvbmx5IHJlLWV4ZWN1dG9ycyB0aGUgYWRtaW4gaGFzIGFwcHJvdmVkIG1heSBhdHRlc3QuIE1lYW50CmZvciBuZXR3b3JrcyB3aGVyZSBzdGFrZSBpcyBmcmVlICh0ZXN0bmV0KSwgd2hlcmUgYW4gb3BlbiB2b3RlciBzZXQKY2FuIGJlIGNhcHR1cmVkIGF0IG5vIGNvc3QuAAAAAAAAFHJlZXhlY3V0b3JfYWxsb3dsaXN0AAAAAQAAALxTaGFyZSBvZiBhIHdyb25nLXNpZGUgcmUtZXhlY3V0b3IncyBzdGFrZSBmb3JmZWl0ZWQgd2hlbiBhIGJvbmRlZApjb25zZW5zdXMgcHJvdmVzIHRoZWlyIHZvdGUgd3JvbmcuIFNldCBvbi1jaGFpbiBzbyB0aGUgYW1vdW50IGlzIG5ldmVyCmEgY2FsbGVyJ3MgY2hvaWNlOyAwIGRpc2FibGVzIHJlLWV4ZWN1dG9yIHNsYXNoaW5nLgAAABRyZWV4ZWN1dG9yX3NsYXNoX2JwcwAAAAQAAADBU2hhcmUgb2YgYSBzbGFzaGVkIGFtb3VudCB0aGF0IGdvZXMgdG8gdGhlIHByZXZhaWxpbmcgY2hhbGxlbmdlcjsgdGhlCnJlbWFpbmRlciBnb2VzIHRvIHRoZSB0cmVhc3VyeS4gRml4ZWQgaW4gcHJhY3RpY2Ug4oCUCnRyZWF0ZWQgYXMgZWZmZWN0aXZlbHkgaW1tdXRhYmxlIGdvdmVybmFuY2UsIG5vdCBhIHBlci1kaXNwdXRlIGxldmVyLgAAAAAAABpzbGFzaF9zcGxpdF9jaGFsbGVuZ2VyX2JwcwAAAAAABAAAARZTaGFyZSBvZiBldmVyeSBhbW91bnQgZm9yZmVpdGVkIG9uIGEgY29uc2Vuc3VzIHZlcmRpY3QgKGFuIGFnZW50J3MKYm9uZCwgYSBsb3NpbmcgY2hhbGxlbmdlcidzIGJvbmQsIGEgd3Jvbmcgdm90ZXIncyBzbGFzaCkgdGhhdCBpcyBzZXQKYXNpZGUgZm9yIHRoZSByZS1leGVjdXRvcnMgd2hvIHZvdGVkIG9uIHRoZSB3aW5uaW5nIHNpZGUuIFRvZ2V0aGVyCndpdGggc2xhc2hfc3BsaXRfY2hhbGxlbmdlcl9icHMgaXQgbWF5IG5vdCBleGNlZWQgMTAwMDA7IDAgcGF5cyBubwpyZXdhcmRzLgAAAAAAEHZvdGVyX3Jld2FyZF9icHMAAAAEAAAAAAAAABN3aW5kb3dfdGllcl9sYXJnZV9zAAAAAAYAAAA+ZXNjcm93X3ZhbHVlIHN0cmljdGx5IGJlbG93IHRoaXMgdXNlcyB0aGUgInNtYWxsIiB3aW5kb3cgdGllci4AAAAAABl3aW5kb3dfdGllcl9zbWFsbF9jZWlsaW5nAAAAAAAACwAAAAAAAAATd2luZG93X3RpZXJfc21hbGxfcwAAAAAG",
        "AAAAAQAAAAAAAAAAAAAADlJlZXhlY3V0b3JJbmZvAAAAAAAFAAAAAAAAAAZhY3RpdmUAAAAAAAEAAAB8U2V0IGJ5IHRoZSBhZG1pbiB0aHJvdWdoIEVzY3Jvd0dhdGU6OnNldF9yZWV4ZWN1dG9yX2FwcHJvdmVkLiBPbmx5CmNvbnN1bHRlZCB3aGlsZSBDb25maWdSZWNvcmQ6OnJlZXhlY3V0b3JfYWxsb3dsaXN0IGlzIG9uLgAAAAhhcHByb3ZlZAAAAAEAAAAAAAAACWpvaW5lZF9hdAAAAAAAAAYAAAD1Q291bnQgb2YgYXR0ZXN0YXRpb25zIHRoaXMgcmVleGVjdXRvciBoYXMgbWFkZSBvbiBzdWJtaXNzaW9ucyB0aGF0IGFyZQpub3QgeWV0IGZpbmFsaXplZC9yZXNvbHZlZC4gU3Rha2UgY2Fubm90IGJlIHdpdGhkcmF3biBiZWxvdwptaW5fc3Rha2VfZmxvb3Igd2hpbGUgdGhpcyBpcyBub256ZXJvIOKAlCBzZWUgRXNjcm93R2F0ZTo6d2l0aGRyYXdfc3Rha2UKYW5kIEVzY3Jvd0dhdGU6OnJlbGVhc2VfYXR0ZXN0YXRpb25fbG9jay4AAAAAAAARb3Blbl9hdHRlc3RhdGlvbnMAAAAAAAAEAAAAAAAAAAxzdGFrZV9hbW91bnQAAAAL",
        "AAAAAQAAAAAAAAAAAAAAD0NoYWxsZW5nZVJlY29yZAAAAAAFAAAAAAAAAARib25kAAAACwAAAAAAAAAKY2hhbGxlbmdlcgAAAAAAEwAAAAAAAAAJb3BlbmVkX2F0AAAAAAAABgAAAAAAAAAKcmVzb2x1dGlvbgAAAAAH0AAAAApSZXNvbHV0aW9uAAAAAAAAAAAAEXJlc29sdXRpb25fbWV0aG9kAAAAAAAH0AAAABBSZXNvbHV0aW9uTWV0aG9k",
        "AAAAAgAAA6lgTWFudWFsUmV2aWV3YCBpcyBkZWxpYmVyYXRlbHkgTk9UIGEgdmFyaWFudCBoZXJlLiBPbi1jaGFpbiByZXNvbHV0aW9uIG11c3QgYmUKZGVyaXZhYmxlIGZyb20gYWxyZWFkeS1jb21taXR0ZWQgc3RhdGUgKGF0dGVzdGF0aW9uIHRhbGxpZXMgb3IgYSByZWdpc3RlcmVkClpLIHZlcmlmaWVyJ3MgYm9vbGVhbiByZXN1bHQpIHdpdGggemVybyBhZG1pbi1kaXNjcmV0aW9uYXJ5IHBhdGhzLiBBCmNoYWxsZW5nZSB0aGF0IGNhbm5vdCBiZSByZXNvbHZlZCBleHBpcmVzIG9uLWNoYWluIGFzIGBFeHBpcmVkVW52ZXJpZmllZGAuCgpgTm9uZWAgKHJhdGhlciB0aGFuIHdyYXBwaW5nIHRoaXMgaW4gYE9wdGlvbjxSZXNvbHV0aW9uTWV0aG9kPmAgb24gdGhlCmNvbnRhaW5pbmcgc3RydWN0cykgaXMgYSBkZWxpYmVyYXRlIHNvcm9iYW4tc2RrIGNvbnRyYWN0dHlwZSB3b3JrYXJvdW5kOgpgT3B0aW9uPEN1c3RvbUVudW0+YCBmaWVsZHMgZmFpbCB0byBkZXJpdmUgdGhlaXIgU2NWYWwgY29udmVyc2lvbiBpbgpzb3JvYmFuLXNkayAyNydzICNbY29udHJhY3R0eXBlXSBtYWNybyBmb3Igc2ltcGxlIChkYXRhLWxlc3MpIGVudW1zLCBzbyBhCmRlZGljYXRlZCBgTm9uZWAgdmFyaWFudCBpcyB1c2VkIGFzIHRoZSAibm90IHlldCBzZXQiIHNlbnRpbmVsIGluc3RlYWQuCgpgV2luZG93RWxhcHNlZGAgbWFya3MgYSB2ZXJkaWN0IG5vYm9keSBhY3R1YWxseSBlc3RhYmxpc2hlZDogdGhlIHdpbmRvdwpjbG9zZWQgd2l0aG91dCBhIGJvbmRlZCBjb25zZW5zdXMuIEl0IGlzIGtlcHQgZGlzdGluY3QgZnJvbQpgUmVleGVjdXRpb25Db25zZW5zdXNgIHNvIGEgc3VibWlzc2lvbiB0aGF0IHdhcyBuZXZlciByZXBsYXllZCB0byBxdW9ydW0KY2FuIG5ldmVyIGJlIHByZXNlbnRlZCBhcyBvbmUgdGhhdCB3YXMsIGFuZCBzbyBub2JvZHkgaXMgc2xhc2hlZCBmb3IgaXQuAAAAAAAAAAAAABBSZXNvbHV0aW9uTWV0aG9kAAAABAAAAAAAAAAAAAAABE5vbmUAAAAAAAAAAAAAABRSZWV4ZWN1dGlvbkNvbnNlbnN1cwAAAAAAAADnQSBSSVNDIFplcm8gcHJvb2Ygb2YgdGhlIGNvbW1pdHRlZCBwcm9ncmFtIHNldHRsZWQgdGhlIGNoYWxsZW5nZS4gT25seQpFc2Nyb3dHYXRlIHYyIHJlY29yZHMgaXQsIHRocm91Z2ggYHJlc29sdmVfY2hhbGxlbmdlX3dpdGhfcHJvb2ZgLCB3aGljaApjYXJyaWVzIHRoZSBwcm9vZi4gYHJlc29sdmVfY2hhbGxlbmdlYCByZWZ1c2VzIGl0IGluIHYxIGFuZCB2MiwgYmVjYXVzZQppdCBjYXJyaWVzIG5vbmUuAAAAAAdaa1Byb29mAAAAAAAAAAAAAAAADVdpbmRvd0VsYXBzZWQAAAA=",
        "AAAAAQAAAAAAAAAAAAAAEFN1Ym1pc3Npb25SZWNvcmQAAAAXAAAAAAAAAAVhZ2VudAAAAAAAABMAAAAAAAAAC2JvbmRfYW1vdW50AAAAAAsAAAAAAAAAFWJvbmRlZF93ZWlnaHRfbWF0Y2hlZAAAAAAAAAsAAAAAAAAAGGJvbmRlZF93ZWlnaHRfbWlzbWF0Y2hlZAAAAAsAAAAAAAAAG2NmZ19jaGFsbGVuZ2VyX2JvbmRfbWluX2JwcwAAAAAEAAAAAAAAABpjZmdfcXVvcnVtX21pbl9yZWV4ZWN1dG9ycwAAAAAABAAAAAAAAAAcY2ZnX3F1b3J1bV9zdXBlcm1ham9yaXR5X2JwcwAAAAQAAAAAAAAAGGNmZ19yZWV4ZWN1dG9yX3NsYXNoX2JwcwAAAAQAAAAAAAAAHmNmZ19zbGFzaF9zcGxpdF9jaGFsbGVuZ2VyX2JwcwAAAAAABAAAAAAAAAAUY2ZnX3ZvdGVyX3Jld2FyZF9icHMAAAAEAAAAAAAAABJjaGFsbGVuZ2Vfd2luZG93X3MAAAAAAAYAAAAAAAAAE2NsYWltZWRfb3V0cHV0X2hhc2gAAAAD7gAAACAAAAAAAAAACmVzY3Jvd19yZWYAAAAAA+4AAAAgAAAAAAAAAAxlc2Nyb3dfdmFsdWUAAAALAAAAAAAAAAlmaW5hbGl6ZWQAAAAAAAABAAAAAAAAAAJpZAAAAAAABgAAAAAAAAAKaW5wdXRfaGFzaAAAAAAD7gAAACAAAAAAAAAAC21hdGNoX3ZvdGVzAAAAAAQAAAAAAAAADm1pc21hdGNoX3ZvdGVzAAAAAAAEAAAAAAAAABFyZXNvbHV0aW9uX21ldGhvZAAAAAAAB9AAAAAQUmVzb2x1dGlvbk1ldGhvZAAAAAAAAAAMc3VibWl0dGVkX2F0AAAABgAAAAAAAAAJdGFza190eXBlAAAAAAAH0AAAAAhUYXNrVHlwZQAAAAAAAAAHdmVyZGljdAAAAAfQAAAAB1ZlcmRpY3QA",
        "AAAABAAAAAAAAAAAAAAABUVycm9yAAAAAAAANQAAAFVSZXNlcnZlZDogbm90IHJldHVybmVkIGJ5IGFueSBlbnRyeXBvaW50IChlYWNoIGNvbnN0cnVjdG9yIHJ1bnMgb25jZSwgYXQgZGVwbG95bWVudCkuAAAAAAAAEkFscmVhZHlJbml0aWFsaXplZAAAAAAAAQAAAK5BIHZhbHVlIGEgY29uc3RydWN0b3Igc3RvcmVzIGlzIG1pc3NpbmcgKEVzY3Jvd0dhdGUncyBhZG1pbiwgY29uZmlnLCBib25kIGFzc2V0IG9yIHRyZWFzdXJ5LAp0aGUgcmVnaXN0cnkncyBhZG1pbiwgdGhlIG1hcmtldHBsYWNlJ3MgZ2F0ZSksIGZyb20gYW55IGVudHJ5cG9pbnQgdGhhdCByZWFkcyBpdC4AAAAAAA5Ob3RJbml0aWFsaXplZAAAAAAAAgAAALNOb3QgdGhlIHN0b3JlZCBhZG1pbjogRXNjcm93R2F0ZSBgdXBkYXRlX2NvbmZpZ2AsIGBzZXRfcmVleGVjdXRvcl9hcHByb3ZlZGAsCmBwcm9wb3NlX2FkbWluYCwgYHNldF90cmVhc3VyeWA7IHJlZ2lzdHJ5IGByZWdpc3Rlcl92ZXJpZmllcmAsIGBkZXJlZ2lzdGVyX3ZlcmlmaWVyYCwKYHByb3Bvc2VfYWRtaW5gLgAAAAAITm90QWRtaW4AAAADAAAArkVzY3Jvd0dhdGUncyBjb25zdHJ1Y3RvciBhbmQgYHVwZGF0ZV9jb25maWdgOiBhIGBDb25maWdSZWNvcmRgIGZpZWxkIGlzIG91dCBvZiByYW5nZSAoYSBicHMKb3ZlciAxMCwwMDAgb3IgYSByZXF1aXJlZCBvbmUgemVybywgYSBtaW5pbXVtIG5vdCBtZXQsIHdpbmRvdyB0aWVycyBvdXQgb2Ygb3JkZXIpLgAAAAAADUludmFsaWRDb25maWcAAAAAAAAEAAAAoENoZWNrZWQgYXJpdGhtZXRpYyBvbiBhbiBhbW91bnQsIHNoYXJlIG9yIHZvdGUgd2VpZ2h0IG92ZXJmbG93ZWQsIGluIGFueSBFc2Nyb3dHYXRlCmVudHJ5cG9pbnQgdGhhdCBjaGFuZ2VzIHN0YXRlIG90aGVyIHRoYW4gdGhlIGNvbnN0cnVjdG9yIGFuZCB0aGUgYWRtaW4gb25lcy4AAAAIT3ZlcmZsb3cAAAAFAAAAskFuIGFtb3VudCBpcyB6ZXJvIG9yIG5lZ2F0aXZlOiBFc2Nyb3dHYXRlIGByZWdpc3Rlcl9yZWV4ZWN1dG9yYCBhbmQgYHdpdGhkcmF3X3N0YWtlYCwgdGhlCm1hcmtldHBsYWNlJ3MgYGNyZWF0ZV9lc2Nyb3dgLiBgd2l0aGRyYXdfc3Rha2VgIGFsc28gcmV0dXJucyBpdCBmb3IgbW9yZSB0aGFuIGlzIHN0YWtlZC4AAAAAAA1JbnZhbGlkQW1vdW50AAAAAAAABgAAAFNgYWNjZXB0X2FkbWluYCB3aXRoIG5vIGFkbWluIHRyYW5zZmVyIHByb3Bvc2VkIChFc2Nyb3dHYXRlIGFuZCBaa1ZlcmlmaWVyUmVnaXN0cnkpLgAAAAAOTm9QZW5kaW5nQWRtaW4AAAAAAAcAAABfYGFjY2VwdF9hZG1pbmAgYnkgYW4gYWRkcmVzcyBvdGhlciB0aGFuIHRoZSBwcm9wb3NlZCBhZG1pbiAoRXNjcm93R2F0ZSBhbmQKWmtWZXJpZmllclJlZ2lzdHJ5KS4AAAAAD05vdFBlbmRpbmdBZG1pbgAAAAAIAAAA0E5vIHN1Y2ggc3VibWlzc2lvbjogRXNjcm93R2F0ZSBlbnRyeXBvaW50cyB0YWtpbmcgYSBgc3VibWlzc2lvbl9pZGAgKG5vdCB0aGUgZ2V0dGVycykuIFRoZQptYXJrZXRwbGFjZTogYW4gdW5rbm93biBlc2Nyb3cgaWQsIG9yIGluIGByZWxlYXNlYCBhIHN1Ym1pc3Npb24gdGhlIGdhdGUgbGFja3Mgb3IgdGhhdCBuYW1lcwphbm90aGVyIGFnZW50IG9yIGVzY3Jvdy4AAAASU3VibWlzc2lvbk5vdEZvdW5kAAAAAAAKAAAAhkEgYm9uZCBpcyB6ZXJvIG9yIGJlbG93IGl0cyBtaW5pbXVtIHNoYXJlIG9mIGBlc2Nyb3dfdmFsdWVgOiB0aGUgYWdlbnQncyBpbiBFc2Nyb3dHYXRlCmBzdWJtaXRgLCB0aGUgY2hhbGxlbmdlcidzIGluIGBvcGVuX2NoYWxsZW5nZWAuAAAAAAAKQm9uZFRvb0xvdwAAAAAACwAAADJFc2Nyb3dHYXRlIGBzdWJtaXRgIHdpdGggYFRhc2tUeXBlOjpVbnZlcmlmaWFibGVgLgAAAAAAD0ludmFsaWRUYXNrVHlwZQAAAAAMAAAAm2Blc2Nyb3dfdmFsdWVgIGlzIHplcm8gb3IgbmVnYXRpdmUgKEVzY3Jvd0dhdGUgYHN1Ym1pdGAsIHRoZSBtYXJrZXRwbGFjZSdzIGBjcmVhdGVfZXNjcm93YCksCm9yLCBpbiB0aGUgbWFya2V0cGxhY2UncyBgcmVsZWFzZWAsIGRpZmZlcnMgZnJvbSB0aGUgZXNjcm93J3MuAAAAABJJbnZhbGlkRXNjcm93VmFsdWUAAAAAAA0AAAAxRXNjcm93R2F0ZSBgc3VibWl0YCB3aXRoIGFuIGFsbC16ZXJvIG91dHB1dCBoYXNoLgAAAAAAABFJbnZhbGlkT3V0cHV0SGFzaAAAAAAAAA4AAACxTm90IGEgcmVnaXN0ZXJlZCByZS1leGVjdXRvcjogRXNjcm93R2F0ZSBgc2V0X3JlZXhlY3V0b3JfYXBwcm92ZWRgLCBgd2l0aGRyYXdfc3Rha2VgLApgcmVsZWFzZV9hdHRlc3RhdGlvbl9sb2NrYCwgYHNsYXNoYDsgYGF0dGVzdF9yZXBsYXlgIGFsc28gd2hlbiBpbmFjdGl2ZSBvciBiZWxvdyB0aGUgZmxvb3IuAAAAAAAAE1JlZXhlY3V0b3JOb3RBY3RpdmUAAAAAFAAAAClSZXNlcnZlZDogbm90IHJldHVybmVkIGJ5IGFueSBlbnRyeXBvaW50LgAAAAAAAA9TdGFrZUJlbG93Rmxvb3IAAAAAFQAAAGJFc2Nyb3dHYXRlIGB3aXRoZHJhd19zdGFrZWAgd2hpbGUgdGhlIHJlLWV4ZWN1dG9yIGhhcyBhdHRlc3RhdGlvbnMgd2hvc2UgbG9jayBpcyBub3QgeWV0CnJlbGVhc2VkLgAAAAAAHFN0YWtlTG9ja2VkQnlPcGVuQXR0ZXN0YXRpb24AAAAWAAAAVkVzY3Jvd0dhdGUgYGF0dGVzdF9yZXBsYXlgIGJ5IGEgcmUtZXhlY3V0b3IgdGhhdCBoYXMgYWxyZWFkeSB2b3RlZCBvbiB0aGlzIHN1Ym1pc3Npb24uAAAAAAAPQWxyZWFkeUF0dGVzdGVkAAAAABcAAAApUmVzZXJ2ZWQ6IG5vdCByZXR1cm5lZCBieSBhbnkgZW50cnlwb2ludC4AAAAAAAAbUmVleGVjdXRvckFscmVhZHlSZWdpc3RlcmVkAAAAABgAAAB0RXNjcm93R2F0ZSBgcmVsZWFzZV9hdHRlc3RhdGlvbl9sb2NrYCBvciBgc2xhc2hgIHdoZW4gdGhlIHJlLWV4ZWN1dG9yJ3MgbG9jayBvbiB0aGlzCnN1Ym1pc3Npb24gaXMgYWxyZWFkeSByZWxlYXNlZC4AAAAaQXR0ZXN0YXRpb25BbHJlYWR5UmVsZWFzZWQAAAAAABkAAABqVGhlIHN1Ym1pc3Npb24gaXMgbm90IGZpbmFsaXplZCB5ZXQ6IEVzY3Jvd0dhdGUgYHJlbGVhc2VfYXR0ZXN0YXRpb25fbG9ja2AsIGBzbGFzaGAsCmBjbGFpbV92b3Rlcl9yZXdhcmRgLgAAAAAAFlN1Ym1pc3Npb25Ob3RGaW5hbGl6ZWQAAAAAABoAAABiRXNjcm93R2F0ZSBgYXR0ZXN0X3JlcGxheWAgd2hpbGUgYHJlZXhlY3V0b3JfYWxsb3dsaXN0YCBpcyBvbiBhbmQgdGhlIHJlLWV4ZWN1dG9yIGlzIG5vdAphcHByb3ZlZC4AAAAAABVSZWV4ZWN1dG9yTm90QXBwcm92ZWQAAAAAAAAbAAAAb0VzY3Jvd0dhdGUgYGF0dGVzdF9yZXBsYXlgIHdob3NlIGBtYXRjaGVkYCBkaXNhZ3JlZXMgd2l0aCB3aGV0aGVyIGBvdXRwdXRfaGFzaGAgZXF1YWxzIHRoZQpjbGFpbWVkIG91dHB1dCBoYXNoLgAAAAATVm90ZUNvbnRyYWRpY3RzSGFzaAAAAAAcAAAAOUVzY3Jvd0dhdGUgYGF0dGVzdF9yZXBsYXlgIGJ5IHRoZSBzdWJtaXNzaW9uJ3Mgb3duIGFnZW50LgAAAAAAABFBZ2VudENhbm5vdEF0dGVzdAAAAAAAAB0AAABJRXNjcm93R2F0ZSBgb3Blbl9jaGFsbGVuZ2VgIG9uIGEgc3VibWlzc2lvbiB0aGF0IGFscmVhZHkgaGFzIGEgY2hhbGxlbmdlLgAAAAAAABRDaGFsbGVuZ2VBbHJlYWR5T3BlbgAAAB4AAABBRXNjcm93R2F0ZSBgcmVzb2x2ZV9jaGFsbGVuZ2VgIG9uIGEgc3VibWlzc2lvbiB3aXRoIG5vIGNoYWxsZW5nZS4AAAAAAAARQ2hhbGxlbmdlTm90Rm91bmQAAAAAAAAfAAAAslRvbyBsYXRlLCBpbiB0d28gc2l0dWF0aW9uczogdGhlIHN1Ym1pc3Npb24gaXMgZmluYWxpemVkIChFc2Nyb3dHYXRlIGBhdHRlc3RfcmVwbGF5YCwKYG9wZW5fY2hhbGxlbmdlYCkgb3IgaXRzIHdpbmRvdyBpcyBvdmVyIChgb3Blbl9jaGFsbGVuZ2VgOyBgYXR0ZXN0X3JlcGxheWAgaWYgdW5jaGFsbGVuZ2VkKS4AAAAAABVDaGFsbGVuZ2VXaW5kb3dDbG9zZWQAAAAAAAAgAAAAXUV4YW1wbGVNYXJrZXRwbGFjZUVzY3JvdyBgcmVsZWFzZWAgd2hpbGUgdGhlIGdhdGUncyB2ZXJkaWN0IGlzIHN0aWxsIGBQZW5kaW5nYCBvcgpgRGlzcHV0ZWRgLgAAAAAAABlDaGFsbGVuZ2VXaW5kb3dOb3RFbGFwc2VkAAAAAAAAIQAAAClSZXNlcnZlZDogbm90IHJldHVybmVkIGJ5IGFueSBlbnRyeXBvaW50LgAAAAAAABVOb1VucmVzb2x2ZWRDaGFsbGVuZ2UAAAAAAAAiAAAAR0VzY3Jvd0dhdGUgYHJlc29sdmVfY2hhbGxlbmdlYCBvbiBhIGNoYWxsZW5nZSB0aGF0IGlzIGFscmVhZHkgcmVzb2x2ZWQuAAAAABhDaGFsbGVuZ2VBbHJlYWR5UmVzb2x2ZWQAAAAjAAAAOkVzY3Jvd0dhdGUgYG9wZW5fY2hhbGxlbmdlYCBieSB0aGUgc3VibWlzc2lvbidzIG93biBhZ2VudC4AAAAAABRBZ2VudENhbm5vdENoYWxsZW5nZQAAACQAAABeRXhhbXBsZU1hcmtldHBsYWNlRXNjcm93IGBjcmVhdGVfZXNjcm93YCB3aXRoIGEgZGVhZGxpbmUgYXQgb3IgYmVmb3JlIHRoZSBjdXJyZW50IGxlZGdlcgp0aW1lLgAAAAAAEURlYWRsaW5lSW5UaGVQYXN0AAAAAAAAJQAAAF1FeGFtcGxlTWFya2V0cGxhY2VFc2Nyb3cgYHJlZnVuZF9leHBpcmVkYCBiZWZvcmUgdGhlIGVzY3JvdydzIGRlYWRsaW5lIHBsdXMgaXRzIGdyYWNlCnBlcmlvZC4AAAAAAAASRGVhZGxpbmVOb3RFbGFwc2VkAAAAAAAmAAAAVEV4YW1wbGVNYXJrZXRwbGFjZUVzY3JvdyBgcmVmdW5kX2V4cGlyZWRgIG9uIGFuIGVzY3JvdyBhbHJlYWR5IHBhaWQgb3V0IG9yIHJlZnVuZGVkLgAAAA9BbHJlYWR5UmVsZWFzZWQAAAAAJwAAAClSZXNlcnZlZDogbm90IHJldHVybmVkIGJ5IGFueSBlbnRyeXBvaW50LgAAAAAAABNOb3RVcGhlbGRSZXNvbHV0aW9uAAAAACgAAABHRXNjcm93R2F0ZSBgc2xhc2hgIG9mIGEgcmUtZXhlY3V0b3IgYWxyZWFkeSBzbGFzaGVkIG9uIHRoaXMgc3VibWlzc2lvbi4AAAAADkFscmVhZHlTbGFzaGVkAAAAAAApAAAAp05vdCBzbGFzaGFibGUsIGluIHR3byBzaXR1YXRpb25zOiB0aGUgcmUtZXhlY3V0b3IgbmV2ZXIgdm90ZWQgb24gdGhpcyBzdWJtaXNzaW9uIChFc2Nyb3dHYXRlCmBzbGFzaGAsIGByZWxlYXNlX2F0dGVzdGF0aW9uX2xvY2tgKSwgb3Igdm90ZWQgd2l0aCB0aGUgb3V0Y29tZSAoYHNsYXNoYCkuAAAAABNQYXJ0eU5vdE9uV3JvbmdTaWRlAAAAACoAAABhRXNjcm93R2F0ZSBgcmVzb2x2ZV9jaGFsbGVuZ2VgIGJ5IHJlLWV4ZWN1dGlvbiBjb25zZW5zdXMgd2hlbiBubyBib25kZWQgc3VwZXJtYWpvcml0eSBoYXMKZm9ybWVkLgAAAAAAABVJbnN1ZmZpY2llbnRDb25zZW5zdXMAAAAAAAAsAAAAZkVzY3Jvd0dhdGUgYHJlc29sdmVfY2hhbGxlbmdlYCB3aXRoIGEgbWV0aG9kIG90aGVyIHRoYW4gYFJlZXhlY3V0aW9uQ29uc2Vuc3VzYCAodjEgcmVmdXNlcwpgWmtQcm9vZmApLgAAAAAAF0ludmFsaWRSZXNvbHV0aW9uTWV0aG9kAAAAAC0AAAB6RXNjcm93R2F0ZSBgc2xhc2hgIHdoZW4gdGhlIHZlcmRpY3QgaGFzIG5vIHdyb25nIHNpZGUgKG5laXRoZXIgYFZlcmlmaWVkYCBub3IgYFNsYXNoZWRgKSwgb3IKdGhlIHNsYXNoIHdvdWxkIHRha2Ugbm90aGluZy4AAAAAAAxOb3RTbGFzaGFibGUAAAAuAAAAVEVzY3Jvd0dhdGUgYG9wZW5fY2hhbGxlbmdlYCBhZnRlciB0aGUgcmUtZXhlY3V0b3JzIGhhdmUgYWxyZWFkeSByZWFjaGVkIGEgY29uc2Vuc3VzLgAAABdDb25zZW5zdXNBbHJlYWR5UmVhY2hlZAAAAAAvAAAAX1prVmVyaWZpZXJSZWdpc3RyeSBgZGVyZWdpc3Rlcl92ZXJpZmllcmAgb3IgYHZlcmlmeV9wcm9vZmAgZm9yIGEgcHJvb2Ygc3lzdGVtIHdpdGggbm8KdmVyaWZpZXIuAAAAABVWZXJpZmllck5vdFJlZ2lzdGVyZWQAAAAAAAAyAAAAT1prVmVyaWZpZXJSZWdpc3RyeSBgcmVnaXN0ZXJfdmVyaWZpZXJgIGZvciBhIHByb29mIHN5c3RlbSB0aGF0IGFscmVhZHkgaGFzIG9uZS4AAAAAGVZlcmlmaWVyQWxyZWFkeVJlZ2lzdGVyZWQAAAAAAAAzAAAAV0VzY3Jvd0dhdGUgdjIgYHJlc29sdmVfY2hhbGxlbmdlX3dpdGhfcHJvb2ZgIHdpdGggYSBwcm9vZiB0aGUgdmVyaWZpZXIgZG9lcyBub3QgYWNjZXB0LgAAAAANUHJvb2ZSZWplY3RlZAAAAAAAADQAAABqVGhlIGVzY3JvdyBwaW5zIGFuIGlucHV0IChgaW5wdXRfaGFzaGAgb24gYEVzY3Jvd1JlY29yZGApLCBhbmQgdGhlCnN1Ym1pc3Npb24gd2FzIG1hZGUgb24gYSBkaWZmZXJlbnQgb25lLgAAAAAAE0VzY3Jvd0lucHV0TWlzbWF0Y2gAAAAAPQAAADpgc3VibWl0YCBuYW1lcyBhbiBgaW1hZ2VfaWRgIHRoZSBhZG1pbiBoYXMgbm90IHJlZ2lzdGVyZWQuAAAAAAASSW1hZ2VOb3RSZWdpc3RlcmVkAAAAAABGAAAALkFuIGBpbWFnZV9pZGAgaXMgZ2l2ZW4gZm9yIGEgYFJldHJpZXZhbGAgdGFzay4AAAAAABZJbWFnZU5vdEFsbG93ZWRGb3JUYXNrAAAAAABHAAAAQUEgcHJvb2YgaXMgb2ZmZXJlZCBmb3IgYSBzdWJtaXNzaW9uIHRoYXQgY29tbWl0dGVkIG5vIGBpbWFnZV9pZGAuAAAAAAAAEE5vdFByb29mRWxpZ2libGUAAABIAAAAMVRoZSBqb3VybmFsIGJ5dGVzIGhhdmUgdGhlIHdyb25nIGxlbmd0aCBvciBzaGFwZS4AAAAAAAAQSm91cm5hbE1hbGZvcm1lZAAAAEkAAAA7VGhlIGpvdXJuYWwncyBmb3JtYXQgdmVyc2lvbiBpcyBub3Qgb25lIHRoZSBjb250cmFjdCBrbm93cy4AAAAAGUpvdXJuYWxWZXJzaW9uVW5zdXBwb3J0ZWQAAAAAAABKAAAARFRoZSBqb3VybmFsJ3MgaW5wdXQgaGFzaCBkaWZmZXJzIGZyb20gdGhlIHN1Ym1pc3Npb24ncyBgaW5wdXRfaGFzaGAuAAAAFEpvdXJuYWxJbnB1dE1pc21hdGNoAAAASwAAAChUaGUgYWRtaW4gcmVnaXN0ZXJzIGFuIGBpbWFnZV9pZGAgdHdpY2UuAAAAFkltYWdlQWxyZWFkeVJlZ2lzdGVyZWQAAAAAAEwAAACRYHJlc29sdmVfY2hhbGxlbmdlYCBieSByZS1leGVjdXRpb24gY29uc2Vuc3VzIG9uIGEgcHJvdmFibGUgc3VibWlzc2lvbiwKYmVmb3JlIGEgcHJvb2YgaGFzIGhhZCBvbmUgY2hhbGxlbmdlIHdpbmRvdyBmcm9tIHRoZSBjaGFsbGVuZ2UncyBvcGVuaW5nLgAAAAAAAA9Qcm9vZlBlcmlvZE9wZW4AAAAATQAAAAAAAAAORXNjcm93Tm90Rm91bmQAAAAAADw=" ]),
      options
    )
  }
  public readonly fromJSON = {
    slash: this.txFromJSON<Result<i128>>,
        submit: this.txFromJSON<Result<u64>>,
        finalize: this.txFromJSON<Result<Verdict>>,
        get_vote: this.txFromJSON<Option<VoteRecord>>,
        get_admin: this.txFromJSON<Option<string>>,
        get_config: this.txFromJSON<Option<ConfigRecord>>,
        accept_admin: this.txFromJSON<Result<void>>,
        get_treasury: this.txFromJSON<Option<string>>,
        set_treasury: this.txFromJSON<Result<void>>,
        attest_replay: this.txFromJSON<Result<void>>,
        get_challenge: this.txFromJSON<Option<ChallengeRecord>>,
        propose_admin: this.txFromJSON<Result<void>>,
        update_config: this.txFromJSON<Result<void>>,
        get_bond_asset: this.txFromJSON<Option<string>>,
        get_submission: this.txFromJSON<Option<SubmissionRecord>>,
        open_challenge: this.txFromJSON<Result<void>>,
        withdraw_stake: this.txFromJSON<Result<void>>,
        get_reward_pool: this.txFromJSON<i128>,
        reexecutor_info: this.txFromJSON<Option<ReexecutorInfo>>,
        get_pending_admin: this.txFromJSON<Option<string>>,
        resolve_challenge: this.txFromJSON<Result<Verdict>>,
        claim_voter_reward: this.txFromJSON<Result<i128>>,
        register_reexecutor: this.txFromJSON<Result<void>>,
        set_reexecutor_approved: this.txFromJSON<Result<void>>,
        release_attestation_lock: this.txFromJSON<Result<void>>
  }
}