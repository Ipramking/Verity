//! Disputes settled with real recorded proofs, checked by the real RISC Zero
//! Groth16 verifier wasm (#510). `testdata/README.md` says where the wasm came
//! from; `prover/proofs/` holds the proofs. Both are read as committed, so
//! regenerating the proofs updates these tests.

use super::proof_settlement::{dispute, Dispute};
use super::*;
use serde_json::Value;
use soroban_sdk::{vec, Bytes, Symbol};

pub(super) const VERIFIER_WASM: &[u8] = include_bytes!("../../testdata/groth16_verifier.wasm");
const CLAIMS: &str = include_str!("../../../../prover/fixtures/valuation/claims.json");
const MANIFEST: &str = include_str!("../../../../prover/proofs/MANIFEST.json");
pub(super) const PROOFS: [(&str, &str); 2] = [
    (
        "calm",
        include_str!("../../../../prover/proofs/calm.proof.json"),
    ),
    (
        "spike",
        include_str!("../../../../prover/proofs/spike.proof.json"),
    ),
];

fn unhex(value: &Value) -> std::vec::Vec<u8> {
    let hex = value.as_str().expect("a hex string");
    assert_eq!(hex.len() % 2, 0);
    (0..hex.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap())
        .collect()
}

fn word(value: &Value) -> [u8; 32] {
    unhex(value).try_into().unwrap()
}

pub(super) struct Proof {
    pub image_id: [u8; 32],
    pub input_hash: [u8; 32],
    pub seal: std::vec::Vec<u8>,
    pub journal: std::vec::Vec<u8>,
}

/// A committed proof, after checking it against its manifest entry.
pub(super) fn load(name: &str, file: &str) -> Proof {
    let proof: Value = serde_json::from_str(file).unwrap();
    let manifest: Value = serde_json::from_str(MANIFEST).unwrap();
    assert_eq!(proof["dev_mode"], false, "{name}");
    for field in ["image_id", "input_hash", "output_hash", "risc0_version"] {
        assert_eq!(proof[field], manifest["proofs"][name][field], "{name}");
    }
    Proof {
        image_id: word(&proof["soroban"]["image_id"]),
        input_hash: word(&proof["input_hash"]),
        seal: unhex(&proof["soroban"]["seal"]),
        journal: unhex(&proof["journal"]),
    }
}

/// The output hash of `claim` ("honest" or "inflated") for the proof called `name`.
pub(super) fn claimed_output(name: &str, claim: &str) -> [u8; 32] {
    let claims: Value = serde_json::from_str(CLAIMS).unwrap();
    word(&claims[name][claim]["output_hash"])
}

/// The agent claims `claim` ("honest" or "inflated") for the proof's input.
fn challenged<'a>(e: &'a Env, name: &str, proof: &Proof, claim: &str) -> Dispute<'a> {
    let verifier = e.register(VERIFIER_WASM, ());
    let d = dispute(
        e,
        &verifier,
        Some(proof.image_id),
        proof.input_hash,
        claimed_output(name, claim),
    );
    assert_eq!(d.w.client.get_proof_verifier(&d.id), Some(verifier));
    d
}

#[test]
fn a_real_proof_slashes_an_inflated_claim() {
    for (name, file) in PROOFS {
        let e = Env::default();
        let proof = load(name, file);
        let d = challenged(&e, name, &proof, "inflated");
        let seal = Bytes::from_slice(&e, &proof.seal);
        let journal = Bytes::from_slice(&e, &proof.journal);
        assert_eq!(d.settle(&seal, &journal), Ok(Verdict::Slashed), "{name}");
        d.assert_agent_slashed();
    }
}

#[test]
fn a_real_proof_verifies_an_honest_claim() {
    for (name, file) in PROOFS {
        let e = Env::default();
        let proof = load(name, file);
        let d = challenged(&e, name, &proof, "honest");
        let seal = Bytes::from_slice(&e, &proof.seal);
        let journal = Bytes::from_slice(&e, &proof.journal);
        assert_eq!(d.settle(&seal, &journal), Ok(Verdict::Verified), "{name}");
        d.assert_agent_verified();
    }
}

#[test]
fn a_real_seal_with_one_byte_flipped_is_rejected() {
    let (name, file) = PROOFS[1];
    let e = Env::default();
    let proof = load(name, file);
    let d = challenged(&e, name, &proof, "inflated");
    let journal = Bytes::from_slice(&e, &proof.journal);
    assert_eq!(proof.seal.len(), 260);
    // One byte in the selector, and one in each of the proof's points A, B, C.
    for at in [0, 4, 68, 196, 259] {
        let mut seal = proof.seal.clone();
        seal[at] ^= 1;
        d.assert_refused(
            &Bytes::from_slice(&e, &seal),
            &journal,
            Error::ProofRejected,
        );
    }
    d.assert_refused(
        &Bytes::from_slice(&e, &proof.seal[..259]),
        &journal,
        Error::ProofRejected,
    );
}

#[test]
fn a_real_seal_does_not_prove_another_output_or_program() {
    let (name, file) = PROOFS[1];
    let e = Env::default();
    let mut proof = load(name, file);
    let seal = Bytes::from_slice(&e, &proof.seal);
    let journal = Bytes::from_slice(&e, &proof.journal);

    // The last journal byte is part of the output hash.
    let d = challenged(&e, name, &proof, "inflated");
    let mut forged = journal.clone();
    forged.set(67, journal.get(67).unwrap() ^ 1);
    d.assert_refused(&seal, &forged, Error::ProofRejected);

    proof.image_id[0] ^= 1;
    let d = challenged(&e, name, &proof, "inflated");
    d.assert_refused(&seal, &journal, Error::ProofRejected);
}

/// The wasm and the proofs come from one RISC Zero release. If an upgrade of
/// `prover/` changes the selector, rebuild the wasm: see `testdata/README.md`.
#[test]
fn the_real_proofs_carry_the_verifiers_selector() {
    let e = Env::default();
    let verifier = e.register(VERIFIER_WASM, ());
    let selector: BytesN<4> = e.invoke_contract(&verifier, &Symbol::new(&e, "selector"), vec![&e]);
    for (name, file) in PROOFS {
        assert_eq!(load(name, file).seal[..4], selector.to_array(), "{name}");
    }
}
