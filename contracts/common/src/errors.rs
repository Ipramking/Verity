use soroban_sdk::contracterror;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    /// Reserved: not returned by any entrypoint (each constructor runs once, at deployment).
    AlreadyInitialized = 1,
    /// A value a constructor stores is missing (EscrowGate's admin, config, bond asset or treasury,
    /// the registry's admin, the marketplace's gate), from any entrypoint that reads it.
    NotInitialized = 2,
    /// Not the stored admin: EscrowGate `update_config`, `set_reexecutor_approved`,
    /// `propose_admin`, `set_treasury`; registry `register_verifier`, `deregister_verifier`,
    /// `propose_admin`.
    NotAdmin = 3,
    /// EscrowGate's constructor and `update_config`: a `ConfigRecord` field is out of range (a bps
    /// over 10,000 or a required one zero, a minimum not met, window tiers out of order).
    InvalidConfig = 4,
    /// Checked arithmetic on an amount, share or vote weight overflowed, in any EscrowGate
    /// entrypoint that changes state other than the constructor and the admin ones.
    Overflow = 5,
    /// An amount is zero or negative: EscrowGate `register_reexecutor` and `withdraw_stake`, the
    /// marketplace's `create_escrow`. `withdraw_stake` also returns it for more than is staked.
    InvalidAmount = 6,
    /// `accept_admin` with no admin transfer proposed (EscrowGate and ZkVerifierRegistry).
    NoPendingAdmin = 7,
    /// `accept_admin` by an address other than the proposed admin (EscrowGate and
    /// ZkVerifierRegistry).
    NotPendingAdmin = 8,

    /// No such submission: EscrowGate entrypoints taking a `submission_id` (not the getters). The
    /// marketplace: an unknown escrow id, or in `release` a submission the gate lacks or that names
    /// another agent or escrow.
    SubmissionNotFound = 10,
    /// A bond is zero or below its minimum share of `escrow_value`: the agent's in EscrowGate
    /// `submit`, the challenger's in `open_challenge`.
    BondTooLow = 11,
    /// EscrowGate `submit` with `TaskType::Unverifiable`.
    InvalidTaskType = 12,
    /// `escrow_value` is zero or negative (EscrowGate `submit`, the marketplace's `create_escrow`),
    /// or, in the marketplace's `release`, differs from the escrow's.
    InvalidEscrowValue = 13,
    /// EscrowGate `submit` with an all-zero output hash.
    InvalidOutputHash = 14,

    /// Not a registered re-executor: EscrowGate `set_reexecutor_approved`, `withdraw_stake`,
    /// `release_attestation_lock`, `slash`; `attest_replay` also when inactive or below the floor.
    ReexecutorNotActive = 20,
    /// Reserved: not returned by any entrypoint.
    StakeBelowFloor = 21,
    /// EscrowGate `withdraw_stake` while the re-executor has attestations whose lock is not yet
    /// released.
    StakeLockedByOpenAttestation = 22,
    /// EscrowGate `attest_replay` by a re-executor that has already voted on this submission.
    AlreadyAttested = 23,
    /// Reserved: not returned by any entrypoint.
    ReexecutorAlreadyRegistered = 24,
    /// EscrowGate `release_attestation_lock` or `slash` when the re-executor's lock on this
    /// submission is already released.
    AttestationAlreadyReleased = 25,
    /// The submission is not finalized yet: EscrowGate `release_attestation_lock`, `slash`,
    /// `claim_voter_reward`.
    SubmissionNotFinalized = 26,
    /// EscrowGate `attest_replay` while `reexecutor_allowlist` is on and the re-executor is not
    /// approved.
    ReexecutorNotApproved = 27,
    /// EscrowGate `attest_replay` whose `matched` disagrees with whether `output_hash` equals the
    /// claimed output hash.
    VoteContradictsHash = 28,
    /// EscrowGate `attest_replay` by the submission's own agent.
    AgentCannotAttest = 29,

    /// EscrowGate `open_challenge` on a submission that already has a challenge.
    ChallengeAlreadyOpen = 30,
    /// EscrowGate `resolve_challenge` on a submission with no challenge.
    ChallengeNotFound = 31,
    /// Too late, in two situations: the submission is finalized (EscrowGate `attest_replay`,
    /// `open_challenge`) or its window is over (`open_challenge`; `attest_replay` if unchallenged).
    ChallengeWindowClosed = 32,
    /// ExampleMarketplaceEscrow `release` while the gate's verdict is still `Pending` or
    /// `Disputed`.
    ChallengeWindowNotElapsed = 33,
    /// Reserved: not returned by any entrypoint.
    NoUnresolvedChallenge = 34,
    /// EscrowGate `resolve_challenge` on a challenge that is already resolved.
    ChallengeAlreadyResolved = 35,
    /// EscrowGate `open_challenge` by the submission's own agent.
    AgentCannotChallenge = 36,
    /// ExampleMarketplaceEscrow `create_escrow` with a deadline at or before the current ledger
    /// time.
    DeadlineInThePast = 37,
    /// ExampleMarketplaceEscrow `refund_expired` before the escrow's deadline plus its grace
    /// period.
    DeadlineNotElapsed = 38,
    /// ExampleMarketplaceEscrow `refund_expired` on an escrow already paid out or refunded.
    AlreadyReleased = 39,

    /// Reserved: not returned by any entrypoint.
    NotUpheldResolution = 40,
    /// EscrowGate `slash` of a re-executor already slashed on this submission.
    AlreadySlashed = 41,
    /// Not slashable, in two situations: the re-executor never voted on this submission (EscrowGate
    /// `slash`, `release_attestation_lock`), or voted with the outcome (`slash`).
    PartyNotOnWrongSide = 42,
    /// EscrowGate `resolve_challenge` by re-execution consensus when no bonded supermajority has
    /// formed.
    InsufficientConsensus = 44,
    /// EscrowGate `resolve_challenge` with a method other than `ReexecutionConsensus` (v1 refuses
    /// `ZkProof`).
    InvalidResolutionMethod = 45,
    /// EscrowGate `slash` when the verdict has no wrong side (neither `Verified` nor `Slashed`), or
    /// the slash would take nothing.
    NotSlashable = 46,
    /// EscrowGate `open_challenge` after the re-executors have already reached a consensus.
    ConsensusAlreadyReached = 47,

    /// ZkVerifierRegistry `deregister_verifier` or `verify_proof` for a proof system with no
    /// verifier.
    VerifierNotRegistered = 50,
    /// ZkVerifierRegistry `register_verifier` for a proof system that already has one.
    VerifierAlreadyRegistered = 51,
    /// EscrowGate v2 `resolve_challenge_with_proof` with a proof the verifier does not accept.
    ProofRejected = 52,

    /// The escrow pins an input (`input_hash` on `EscrowRecord`), and the
    /// submission was made on a different one.
    EscrowInputMismatch = 61,

    // Proof-settled disputes (EscrowGate v2). VerifierNotRegistered (50) and
    // ProofRejected (52) above are reused as they are.
    /// `submit` names an `image_id` the admin has not registered.
    ImageNotRegistered = 70,
    /// An `image_id` is given for a `Retrieval` task.
    ImageNotAllowedForTask = 71,
    /// A proof is offered for a submission that committed no `image_id`.
    NotProofEligible = 72,
    /// The journal bytes have the wrong length or shape.
    JournalMalformed = 73,
    /// The journal's format version is not one the contract knows.
    JournalVersionUnsupported = 74,
    /// The journal's input hash differs from the submission's `input_hash`.
    JournalInputMismatch = 75,
    /// The admin registers an `image_id` twice.
    ImageAlreadyRegistered = 76,
    /// `resolve_challenge` by re-execution consensus on a provable submission,
    /// before a proof has had one challenge window from the challenge's opening.
    ProofPeriodOpen = 77,
    // Marketplace escrow errors.
    EscrowNotFound = 60,
}
