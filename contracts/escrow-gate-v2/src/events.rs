use soroban_sdk::{contractevent, Address, BytesN, Symbol};
use verity_common::{ConfigRecord, Resolution, ResolutionMethod, Verdict};

#[contractevent]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SubmissionCreated {
    #[topic]
    pub submission_id: u64,
    pub agent: Address,
    pub escrow_ref: BytesN<32>,
    pub escrow_value: i128,
    pub bond: i128,
}

/// The task program a submission committed to (#495). Published right after
/// `SubmissionCreated`, and only when `submit` was given an `image_id`, so an
/// indexer that decodes `SubmissionCreated` sees no change.
/// The admin added a reviewed task program new submissions may commit to (#496).
#[contractevent]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TaskProgramRegistered {
    #[topic]
    pub image_id: BytesN<32>,
    pub name: Symbol,
}

/// The admin stopped new submissions from committing to a program (#496).
/// Submissions that already committed to it are unaffected.
#[contractevent]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TaskProgramRetired {
    #[topic]
    pub image_id: BytesN<32>,
}

#[contractevent]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProgramCommitted {
    #[topic]
    pub submission_id: u64,
    pub image_id: BytesN<32>,
}

#[contractevent]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReexecutorRegistered {
    #[topic]
    pub reexecutor: Address,
    pub stake_amount: i128,
    pub active: bool,
}

#[contractevent]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReexecutorStakeWithdrawn {
    #[topic]
    pub reexecutor: Address,
    pub new_stake: i128,
    pub active: bool,
}

#[contractevent]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReexecutorApprovalChanged {
    #[topic]
    pub reexecutor: Address,
    pub approved: bool,
}

#[contractevent]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReplayAttested {
    #[topic]
    pub submission_id: u64,
    pub reexecutor: Address,
    pub output_hash: BytesN<32>,
    pub matched: bool,
}

#[contractevent]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ChallengeOpened {
    #[topic]
    pub submission_id: u64,
    pub challenger: Address,
    pub bond: i128,
}

#[contractevent]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ChallengeResolved {
    #[topic]
    pub submission_id: u64,
    pub resolution: Resolution,
    pub method: ResolutionMethod,
}

/// A proof settled the challenge (#500), published just before
/// `ChallengeResolved`. The challenge is upheld exactly when the two output
/// hashes differ. `get_proof` returns the same facts, with the verifier and time.
#[contractevent]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ChallengeProven {
    #[topic]
    pub submission_id: u64,
    pub image_id: BytesN<32>,
    pub journal_digest: BytesN<32>,
    pub proven_output_hash: BytesN<32>,
    pub claimed_output_hash: BytesN<32>,
    pub upheld: bool,
}

/// The challenge lapsed with no resolution: no quorum reached a consensus in
/// the window after it was opened, and both bonds were returned. `finalize`
/// publishes it, because nothing else closes such a challenge.
#[contractevent]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ChallengeExpired {
    #[topic]
    pub submission_id: u64,
}

#[contractevent]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Finalized {
    #[topic]
    pub submission_id: u64,
    pub verdict: Verdict,
}

/// The config future submissions will snapshot. Published by the constructor
/// and by every update_config().
#[contractevent]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ConfigUpdated {
    pub config: ConfigRecord,
}

/// A re-executor's vote on a finalized submission stopped locking its stake.
/// `open_attestations` is what is still locked.
#[contractevent]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AttestationLockReleased {
    #[topic]
    pub submission_id: u64,
    pub reexecutor: Address,
    pub open_attestations: u32,
}

/// What finalize() paid out of the submission's bonds, published once even
/// when some amounts are zero. `to_treasury` goes to the treasury address.
/// A share set aside for winning voters is in none of the three; it leaves
/// the contract later and is reported by VoterRewarded.
#[contractevent]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BondSettled {
    #[topic]
    pub submission_id: u64,
    pub to_agent: i128,
    pub to_challenger: i128,
    pub to_treasury: i128,
}

#[contractevent]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Slashed {
    #[topic]
    pub submission_id: u64,
    pub reexecutor: Address,
    pub amount: i128,
    pub to_challenger: i128,
    pub to_treasury: i128,
}

#[contractevent]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AdminProposed {
    #[topic]
    pub proposed_admin: Address,
    pub admin: Address,
}

#[contractevent]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AdminChanged {
    #[topic]
    pub new_admin: Address,
    pub old_admin: Address,
}

#[contractevent]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TreasuryChanged {
    #[topic]
    pub new_treasury: Address,
    pub old_treasury: Address,
}

/// A re-executor that voted with the consensus was paid its share of the
/// submission's reward pool. `amount` is what this payment moved; a voter
/// can be paid more than once when the pool grows after its first payment.
#[contractevent]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VoterRewarded {
    #[topic]
    pub submission_id: u64,
    pub reexecutor: Address,
    pub amount: i128,
}
