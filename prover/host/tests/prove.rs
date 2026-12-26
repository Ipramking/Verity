//! Integration tests for the `prove` command (issue #526). They need the RISC
//! Zero toolchain (`rzup install`).
//!
//! By default they use RISC Zero's dev mode, whose receipts are fake: that checks
//! the file, not a proof. `VERITY_PROVER_REAL=1` also makes a real Groth16 proof,
//! which needs x86_64 Linux, Docker and several minutes.

use std::path::Path;
use std::process::{Command, Output};

use base64::prelude::{Engine, BASE64_STANDARD};
use risc0_zkvm::Receipt;
use serde_json::Value;
use verity_prover_core::sha256;
use verity_prover_core::valuation::evaluate;

const CALM_MARKET: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/tests/fixtures/calm_market.json"
);

fn prove(out: &Path, dev_mode: bool) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_verity-prover"));
    command
        .args(["prove", "--input", CALM_MARKET, "--out"])
        .arg(out)
        .env("RISC0_DEV_MODE", if dev_mode { "1" } else { "0" });
    if dev_mode {
        command.arg("--allow-dev-mode");
    }
    command
}

fn stderr(output: &Output) -> String {
    String::from_utf8_lossy(&output.stderr).into_owned()
}

/// Runs `prove` and checks every field that does not depend on the seal.
fn proof_file(dev_mode: bool) -> Value {
    let dir = tempfile::tempdir().unwrap();
    let out = dir.path().join("proof.json");
    let output = prove(&out, dev_mode).output().unwrap();
    assert!(output.status.success(), "prove failed: {}", stderr(&output));
    assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);

    let proof: Value = serde_json::from_slice(&std::fs::read(&out).unwrap()).unwrap();
    let mut keys: Vec<_> = proof.as_object().unwrap().keys().collect();
    keys.sort();
    let mut expected = vec![
        "dev_mode",
        "format",
        "image_id",
        "input_hash",
        "journal",
        "journal_sha256",
        "output_hash",
        "receipt",
        "risc0_version",
        "seal",
    ];
    if !dev_mode {
        expected.push("soroban");
    }
    expected.push("timings_ms");
    assert_eq!(keys, expected);

    let input = std::fs::read(CALM_MARKET).unwrap();
    let (journal, _) = evaluate(&input);
    assert_eq!(proof["format"], "verity.proof.v1");
    assert_eq!(proof["dev_mode"], dev_mode);
    assert_eq!(proof["journal"], hex::encode(journal));
    assert_eq!(proof["journal_sha256"], hex::encode(sha256(&journal)));
    assert_eq!(proof["input_hash"], hex::encode(sha256(&input)));
    assert_eq!(proof["output_hash"], hex::encode(&journal[36..]));
    assert_eq!(proof["risc0_version"], risc0_zkvm::VERSION);
    assert!(proof["timings_ms"]["prove"].is_u64() && proof["timings_ms"]["wrap"].is_u64());

    let image_id = Command::new(env!("CARGO_BIN_EXE_verity-prover"))
        .arg("image-id")
        .output()
        .unwrap();
    assert_eq!(
        proof["image_id"],
        String::from_utf8(image_id.stdout).unwrap().trim()
    );
    assert_eq!(receipt(&proof).journal.bytes, journal);
    proof
}

fn receipt(proof: &Value) -> Receipt {
    let bytes = BASE64_STANDARD
        .decode(proof["receipt"].as_str().unwrap())
        .unwrap();
    bincode::deserialize(&bytes).unwrap()
}

#[test]
fn prove_writes_the_documented_file() {
    let proof = proof_file(true);
    // A fake receipt has no seal, so its file cannot pass for a proof.
    assert_eq!(proof["seal"], "");
    assert!(receipt(&proof).inner.groth16().is_err());
}

#[test]
fn prove_refuses_dev_mode_unless_allowed() {
    let dir = tempfile::tempdir().unwrap();
    let out = dir.path().join("proof.json");
    for value in ["1", "true", "yes", "on"] {
        let output = prove(&out, false)
            .env("RISC0_DEV_MODE", value)
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(1), "{value}");
        assert_eq!(
            stderr(&output).trim(),
            "error: RISC0_DEV_MODE is set: refusing to write a fake proof \
             (pass --allow-dev-mode for tests)"
        );
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0);
    }
}

/// The flag permits dev mode; it does not turn it on. Without the variable, prove
/// still wants everything a real proof needs.
#[test]
fn prove_allow_dev_mode_does_not_enable_it() {
    let dir = tempfile::tempdir().unwrap();
    let out = dir.path().join("proof.json");
    let output = prove(&out, false)
        .arg("--allow-dev-mode")
        .env("PATH", "")
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(1));
    assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0);
}

#[test]
fn prove_without_docker_fails_before_proving() {
    let dir = tempfile::tempdir().unwrap();
    let out = dir.path().join("proof.json");
    // An empty PATH hides docker. On another architecture that is reported first.
    let output = prove(&out, false).env("PATH", "").output().unwrap();
    assert_eq!(output.status.code(), Some(1));
    let expected = if cfg!(target_arch = "x86_64") {
        "install Docker"
    } else {
        "only runs on x86_64"
    };
    assert!(stderr(&output).contains(expected), "{}", stderr(&output));
    assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0);
}

#[test]
fn prove_rejects_an_unwritable_output_path() {
    let dir = tempfile::tempdir().unwrap();
    let out = dir.path().join("missing").join("proof.json");
    let output = prove(&out, true).output().unwrap();
    assert_eq!(output.status.code(), Some(1));
    assert!(
        stderr(&output).contains("cannot write"),
        "{}",
        stderr(&output)
    );
}

#[test]
fn prove_makes_a_real_groth16_proof() {
    if std::env::var("VERITY_PROVER_REAL").as_deref() != Ok("1") {
        println!("skipped: set VERITY_PROVER_REAL=1 to make a real proof");
        return;
    }
    let proof = proof_file(false);
    println!("timings_ms: {}", proof["timings_ms"]);

    let receipt = receipt(&proof);
    let id = hex::decode(proof["image_id"].as_str().unwrap()).unwrap();
    let id: [u8; 32] = id.try_into().unwrap();
    receipt.verify(id).unwrap();
    let seal = &receipt.inner.groth16().unwrap().seal;
    assert!(!seal.is_empty());
    assert_eq!(proof["seal"], hex::encode(seal));
}
