import type { ColumnType, Generated } from "kysely";

type Timestamp = ColumnType<Date, Date | string, Date | string>;
/** Generated<ColumnType<...>> double-wraps and breaks Kysely's
 * Insertable/Updateable inference (it only unwraps one ColumnType layer), so
 * defaulted timestamp columns use this single-layer form directly instead
 * of `GeneratedTimestamp`. */
type GeneratedTimestamp = ColumnType<Date, Date | string | undefined, Date | string>;

export interface MarketplaceTable {
  id: Generated<string>;
  stellar_account: string;
  name: string;
  webhook_secret: string | null;
  created_at: GeneratedTimestamp;
}

export type TaskType = "deterministic" | "retrieval" | "unverifiable";
export type SubmissionStatus =
  | "pending"
  | "verified"
  | "disputed"
  | "slashed"
  | "expired_unverified";

/** How a terminal verdict was reached, mirrored from the chain record.
 * `window_elapsed` means the window closed without a bonded consensus — the
 * work was never replayed to quorum. */
export type SubmissionResolutionMethod = "reexecution_consensus" | "window_elapsed" | "zk_proof";

export interface SubmissionTable {
  id: Generated<string>;
  escrow_ref: string;
  marketplace_id: string;
  agent_id: string;
  task_type: TaskType;
  input_hash: string;
  input_ref: string | null;
  function_hash: string | null;
  function_ref: string | null;
  claimed_output_hash: string;
  claimed_output_ref: string | null;
  bond_amount: string;
  bond_asset: string;
  submitted_at: GeneratedTimestamp;
  challenge_window_s: number;
  status: Generated<SubmissionStatus>;
  chain_submission_id: string | null;
  chain_tx_hash: string | null;
  idempotency_key: string | null;
  finalize_attempted_at: Timestamp | null;
  settled_at: Timestamp | null;
  resolution_method: SubmissionResolutionMethod | null;
  finalize_tx_hash: string | null;
  /** Fee the keeper paid for `finalize_tx_hash`. Null when it did not send it, or the fee could not be read. */
  finalize_fee_stroops: string | null;
  escrow_value: string | null;
  min_challenger_bond: string | null;
  /** When a retrieval submission was escalated to a full replay quorum (mismatch, challenge, or agent flagged). */
  full_replay_requested_at: Timestamp | null;
  /** Last time the relay endpoint broadcast this draft's signed transaction. */
  relay_started_at: Timestamp | null;
  /** The contract call the draft was built for, as base64 XDR. */
  chain_invocation_xdr: string | null;
  /** Hash of the submit transaction's ledger; part of the assignment seed. */
  assignment_entropy: string | null;
  /** EscrowGate that `chain_submission_id` belongs to: ids restart at 0 for every gate. */
  gate_contract_id: string | null;
  /** RISC Zero image ID (64 hex characters) of the program committed at submit(). */
  image_id: string | null;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
}

export interface ReexecutorTable {
  id: Generated<string>;
  stellar_account: string;
  stake_amount: string;
  stake_asset: string;
  reputation_score: Generated<string>;
  active: Generated<boolean>;
  approved: Generated<boolean>;
  slashed_count: Generated<number>;
  chain_stake_tx_hash: string | null;
  last_seen_at: Timestamp | null;
  joined_at: GeneratedTimestamp;
}

/** The accounts ranked for an assignment, best first. Stored as jsonb: written
 * as JSON text, read back as an array. */
type CandidateAccounts = ColumnType<string[] | null, string | null | undefined, string | null>;

export type ReplayStatus = "assigned" | "submitted" | "confirmed_onchain" | "missed";

export interface ReplayTable {
  id: Generated<string>;
  submission_id: string;
  reexecutor_id: string;
  status: Generated<ReplayStatus>;
  assignment_seed: string | null;
  candidate_accounts: CandidateAccounts;
  replay_output_hash: string | null;
  match: boolean | null;
  latency_ms: number | null;
  cost: string | null;
  tx_hash: string | null;
  slash_tx_hash: string | null;
  lock_released_at: Timestamp | null;
  /** Fee the keeper paid to release this vote's stake lock. */
  lock_release_fee_stroops: string | null;
  assigned_at: GeneratedTimestamp;
  executed_at: Timestamp | null;
}

export type SpotCheckResult = "match" | "mismatch" | "inconclusive";

export interface SpotCheckTable {
  id: Generated<string>;
  submission_id: string;
  reexecutor_id: string;
  assignment_seed: string | null;
  candidate_accounts: CandidateAccounts;
  sampled_at: GeneratedTimestamp;
  result: SpotCheckResult | null;
  evidence: unknown | null;
}

/** `expired`: no quorum resolved the challenge in time; both bonds went back. */
export type ChallengeResolution = "upheld" | "rejected" | "expired";
export type ChallengeResolutionMethod =
  | "reexecution_consensus"
  | "zk_proof"
  | "manual_review";

export interface ChallengeTable {
  id: Generated<string>;
  submission_id: string;
  challenger_account: string;
  challenger_bond: string;
  opened_at: GeneratedTimestamp;
  resolved_at: Timestamp | null;
  resolution: ChallengeResolution | null;
  resolution_method: ChallengeResolutionMethod | null;
  chain_tx_hash: string | null;
}

export type ZkProofStatus = "received" | "submitted" | "verified" | "rejected";

/** The proof that settled a submission's dispute; at most one per submission. */
export interface ZkProofTable {
  id: Generated<string>;
  submission_id: string;
  proof_system: string | null;
  verifier_contract: string | null;
  proof_blob_ref: string | null;
  verified_onchain: boolean | null;
  tx_hash: string | null;
  cost: string | null;
  proving_time_ms: number | null;
  image_id: string | null;
  /** Artifact ref of the raw journal bytes. */
  journal_ref: string | null;
  journal_sha256: string | null;
  /** Artifact ref of the raw seal bytes. */
  seal_ref: string | null;
  proven_input_hash: string | null;
  proven_output_hash: string | null;
  status: ZkProofStatus | null;
  verify_cpu_instructions: ColumnType<string | null, string | number | bigint | null | undefined, string | number | bigint | null>;
  fee_stroops: string | null;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
}

export interface AttestationExportTable {
  id: Generated<string>;
  submission_id: string;
  target_registry: Generated<string>;
  payload: unknown;
  signature: string;
  exported_at: GeneratedTimestamp;
}

export interface SlashingEventTable {
  id: Generated<string>;
  reexecutor_id: string;
  submission_id: string | null;
  amount: string;
  reason: string;
  tx_hash: string | null;
  created_at: GeneratedTimestamp;
}

export type PayoutKind =
  | "bond_to_agent"
  | "bond_to_challenger"
  | "bond_to_treasury"
  | "slash_to_challenger"
  | "slash_to_treasury"
  | "voter_reward";

export interface SubmissionPayoutTable {
  id: Generated<string>;
  submission_id: string;
  kind: PayoutKind;
  /** Null for the treasury. */
  recipient: string | null;
  amount: string;
  tx_hash: string;
  ledger_closed_at: Timestamp;
}

export type ArtifactKind = "input" | "function" | "output" | "request_spec";

export interface SubmissionArtifactTable {
  id: Generated<string>;
  submission_id: string;
  kind: ArtifactKind;
  content_hash: string;
  storage_ref: string;
  content_type: string | null;
  size_bytes: number | null;
  created_at: GeneratedTimestamp;
}

export interface WebhookSubscriptionTable {
  id: Generated<string>;
  marketplace_id: string;
  url: string;
  secret: string;
  events: string[];
  active: Generated<boolean>;
  created_at: GeneratedTimestamp;
}

export type WebhookDeliveryStatus = "pending" | "delivered" | "failed";

export interface WebhookDeliveryTable {
  id: Generated<string>;
  subscription_id: string;
  event_type: string;
  payload: unknown;
  status: Generated<WebhookDeliveryStatus>;
  attempts: Generated<number>;
  last_attempt_at: Timestamp | null;
  next_attempt_at: Timestamp | null;
  response_code: number | null;
  created_at: GeneratedTimestamp;
}

export interface ChainCursorTable {
  contract_id: string;
  last_ledger: ColumnType<string, string | number, string | number>;
  last_paging_token: string | null;
  updated_at: GeneratedTimestamp;
}

/** An unanswered SEP-45 challenge. */
export interface Sep45ChallengeTable {
  nonce: string;
  account: string;
  server_entry_xdr: string;
  valid_until_ledger: number;
  expires_at: Timestamp;
  created_at: Generated<Timestamp>;
}

export interface Database {
  sep45_challenge: Sep45ChallengeTable;
  marketplace: MarketplaceTable;
  submission: SubmissionTable;
  reexecutor: ReexecutorTable;
  replay: ReplayTable;
  spot_check: SpotCheckTable;
  challenge: ChallengeTable;
  zk_proof: ZkProofTable;
  attestation_export: AttestationExportTable;
  slashing_event: SlashingEventTable;
  submission_payout: SubmissionPayoutTable;
  submission_artifact: SubmissionArtifactTable;
  webhook_subscription: WebhookSubscriptionTable;
  webhook_delivery: WebhookDeliveryTable;
  chain_cursor: ChainCursorTable;
}
