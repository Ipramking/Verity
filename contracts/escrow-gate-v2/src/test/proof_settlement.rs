//! `resolve_challenge_with_proof` against the mock verifier (#508).
//! `real_proof` settles with the real one.

use super::mock_verifier::{valid_seal, MockRiscZeroVerifier};
use super::*;
use soroban_sdk::{symbol_short, Bytes};

const ESCROW: i128 = 1000 * XLM;
const AGENT_BOND: i128 = 50 * XLM;
pub(super) const CHALLENGE_BOND: i128 = 50 * XLM;
pub(super) const INPUT: [u8; 32] = [2u8; 32];
pub(super) const CLAIM: [u8; 32] = [3u8; 32];

/// A challenged submission, and everyone whose balance a settlement moves.
pub(super) struct Dispute<'a> {
    pub w: World<'a>,
    pub id: u64,
    pub agent: Address,
    pub challenger: Address,
}

/// Submits `claim` on `input` with `verifier` frozen for it, and challenges it.
pub(super) fn dispute<'a>(
    e: &'a Env,
    verifier: &Address,
    image_id: Option<[u8; 32]>,
    input: [u8; 32],
    claim: [u8; 32],
) -> Dispute<'a> {
    let d = unchallenged(e, verifier, image_id, input, claim);
    d.w.client
        .open_challenge(&d.challenger, &d.id, &CHALLENGE_BOND);
    d
}

/// The same, with the challenger funded but the challenge not opened yet.
pub(super) fn unchallenged<'a>(
    e: &'a Env,
    verifier: &Address,
    image_id: Option<[u8; 32]>,
    input: [u8; 32],
    claim: [u8; 32],
) -> Dispute<'a> {
    let w = setup(e);
    w.registry.deregister_verifier(&w.admin, &RISC0_GROTH16);
    w.registry
        .register_verifier(&w.admin, &RISC0_GROTH16, verifier);
    let image_id = image_id.map(|id| BytesN::from_array(e, &id));
    if let Some(id) = &image_id {
        w.client
            .register_task_program(&w.admin, id, &symbol_short!("guest"));
    }
    let (agent, challenger) = (Address::generate(e), Address::generate(e));
    fund(&w, &agent, AGENT_BOND);
    fund(&w, &challenger, CHALLENGE_BOND);
    let id = w.client.submit(
        &agent,
        &BytesN::from_array(e, &[1u8; 32]),
        &ESCROW,
        &TaskType::Deterministic,
        &BytesN::from_array(e, &input),
        &BytesN::from_array(e, &claim),
        &AGENT_BOND,
        &image_id,
    );
    Dispute {
        w,
        id,
        agent,
        challenger,
    }
}

impl Dispute<'_> {
    pub fn settle(&self, seal: &Bytes, journal: &Bytes) -> Result<Verdict, Error> {
        match self
            .w
            .client
            .try_resolve_challenge_with_proof(&self.id, seal, journal)
        {
            Ok(Ok(verdict)) => Ok(verdict),
            Err(Ok(err)) => Err(err),
            other => panic!("unexpected result: {other:?}"),
        }
    }

    pub fn balances(&self) -> [i128; 4] {
        let treasury = self.w.client.get_treasury().unwrap();
        [
            &self.agent,
            &self.challenger,
            &treasury,
            &self.w.client.address,
        ]
        .map(|who| self.w.token.balance(who))
    }

    pub fn assert_settled(&self, verdict: Verdict, resolution: Resolution) {
        let sub = self.w.client.get_submission(&self.id).unwrap();
        assert!(sub.finalized);
        assert_eq!(sub.verdict, verdict);
        assert_eq!(sub.resolution_method, ResolutionMethod::ZkProof);
        let chal = self.w.client.get_challenge(&self.id).unwrap();
        assert_eq!(chal.resolution, resolution);
        assert_eq!(chal.resolution_method, ResolutionMethod::ZkProof);
    }

    /// The challenger's bond is returned with 20% of the agent's; the
    /// treasury takes the rest.
    pub fn assert_agent_slashed(&self) {
        self.assert_settled(Verdict::Slashed, Resolution::Upheld);
        assert_eq!(self.balances(), [0, 60 * XLM, 40 * XLM, 0]);
    }

    /// The agent's bond is returned with the challenger's.
    pub fn assert_agent_verified(&self) {
        self.assert_settled(Verdict::Verified, Resolution::Rejected);
        assert_eq!(self.balances(), [100 * XLM, 0, 0, 0]);
    }

    /// Every record and balance a settlement could change.
    pub fn state(&self) -> std::string::String {
        std::format!(
            "{:?} {:?} {:?}",
            self.w.client.get_submission(&self.id),
            self.w.client.get_challenge(&self.id),
            self.balances(),
        )
    }

    /// `settle` refuses with `err`, and leaves every record and balance alone.
    pub fn assert_refused(&self, seal: &Bytes, journal: &Bytes, err: Error) {
        let before = self.state();
        assert_eq!(self.settle(seal, journal), Err(err));
        assert_eq!(self.state(), before);
    }
}

pub(super) const IMAGE: [u8; 32] = [7u8; 32];

fn mock_dispute(e: &Env) -> Dispute<'_> {
    let verifier = e.register(MockRiscZeroVerifier, ());
    dispute(e, &verifier, Some(IMAGE), INPUT, CLAIM)
}

/// A version-1 journal and the mock's seal for it.
pub(super) fn proof(e: &Env, input: [u8; 32], output: [u8; 32]) -> (Bytes, Bytes) {
    let mut journal = Bytes::from_array(e, &1u32.to_be_bytes());
    journal.extend_from_array(&input);
    journal.extend_from_array(&output);
    (seal_for(e, &journal), journal)
}

pub(super) fn seal_for(e: &Env, journal: &Bytes) -> Bytes {
    let digest = crate::journal::digest(e, journal);
    valid_seal(e, &BytesN::from_array(e, &IMAGE), &digest)
}

#[test]
fn a_proof_of_another_output_slashes_the_agent() {
    let e = Env::default();
    let d = mock_dispute(&e);
    let (seal, journal) = proof(&e, INPUT, [4u8; 32]);
    assert_eq!(d.settle(&seal, &journal), Ok(Verdict::Slashed));
    d.assert_agent_slashed();
}

#[test]
fn a_proof_of_no_output_slashes_the_agent() {
    let e = Env::default();
    let d = mock_dispute(&e);
    let (seal, journal) = proof(&e, INPUT, [0u8; 32]);
    assert_eq!(d.settle(&seal, &journal), Ok(Verdict::Slashed));
    d.assert_agent_slashed();
}

#[test]
fn a_proof_of_the_claimed_output_verifies_the_agent() {
    let e = Env::default();
    let d = mock_dispute(&e);
    let (seal, journal) = proof(&e, INPUT, CLAIM);
    assert_eq!(d.settle(&seal, &journal), Ok(Verdict::Verified));
    d.assert_agent_verified();

    // Settled once: the same proof cannot move anything again.
    d.assert_refused(&seal, &journal, Error::ChallengeAlreadyResolved);
}

#[test]
fn every_bad_proof_is_refused_and_changes_nothing() {
    let e = Env::default();
    let d = mock_dispute(&e);
    let (seal, journal) = proof(&e, INPUT, CLAIM);

    let garbage = Bytes::from_array(&e, &[9u8; 32]);
    d.assert_refused(&garbage, &journal, Error::ProofRejected);
    d.assert_refused(&Bytes::new(&e), &journal, Error::ProofRejected);

    // A valid proof about another input.
    let (other_seal, other_input) = proof(&e, [5u8; 32], CLAIM);
    d.assert_refused(&other_seal, &other_input, Error::JournalInputMismatch);

    let short = journal.slice(0..67);
    d.assert_refused(&seal_for(&e, &short), &short, Error::JournalMalformed);
    let mut version_2 = journal.clone();
    version_2.set(3, 2);
    d.assert_refused(
        &seal_for(&e, &version_2),
        &version_2,
        Error::JournalVersionUnsupported,
    );

    // The good proof still settles it afterwards.
    assert_eq!(d.settle(&seal, &journal), Ok(Verdict::Verified));
}

#[test]
fn a_submission_without_a_program_or_a_challenge_is_refused() {
    let e = Env::default();
    let verifier = e.register(MockRiscZeroVerifier, ());
    let d = dispute(&e, &verifier, None, INPUT, CLAIM);
    let (seal, journal) = proof(&e, INPUT, CLAIM);
    d.assert_refused(&seal, &journal, Error::NotProofEligible);

    let unchallenged = submit_default(&d.w, &Address::generate(&e));
    for (id, err) in [
        (unchallenged, Error::ChallengeNotFound),
        (99, Error::SubmissionNotFound),
    ] {
        assert_eq!(
            d.w.client
                .try_resolve_challenge_with_proof(&id, &seal, &journal),
            Err(Ok(err))
        );
    }
}

#[test]
fn an_expired_challenge_cannot_be_settled_by_a_late_proof() {
    let e = Env::default();
    let d = mock_dispute(&e);
    let (seal, journal) = proof(&e, INPUT, [4u8; 32]);
    e.ledger().set_timestamp(e.ledger().timestamp() + 3601);
    assert_eq!(d.w.client.finalize(&d.id), Verdict::ExpiredUnverified);
    d.assert_refused(&seal, &journal, Error::ChallengeAlreadyResolved);
}

/// The proof is checked against the program committed at submit, never against
/// the live list of programs (#496).
#[test]
fn a_dispute_on_a_retired_program_still_settles_by_proof() {
    for (output, verdict) in [([4u8; 32], Verdict::Slashed), (CLAIM, Verdict::Verified)] {
        let e = Env::default();
        let d = mock_dispute(&e);
        let image_id = BytesN::from_array(&e, &IMAGE);
        d.w.client.retire_task_program(&d.w.admin, &image_id);
        assert!(!d.w.client.is_task_program(&image_id));

        let (seal, journal) = proof(&e, INPUT, output);
        assert_eq!(d.settle(&seal, &journal), Ok(verdict));
        match verdict {
            Verdict::Slashed => d.assert_agent_slashed(),
            _ => d.assert_agent_verified(),
        }
    }
}

#[test]
fn resolve_challenge_still_refuses_the_zk_proof_method() {
    let e = Env::default();
    let d = mock_dispute(&e);
    assert_eq!(
        d.w.client
            .try_resolve_challenge(&d.id, &ResolutionMethod::ZkProof),
        Err(Ok(Error::InvalidResolutionMethod))
    );
}
