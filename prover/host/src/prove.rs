//! `verity-prover prove`: a Groth16 proof of the valuation guest, written as a
//! self-describing file (issue #526).

use std::ffi::OsStr;
use std::fs::{self, File};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Instant;

use anyhow::{bail, ensure, Context, Result};
use base64::prelude::{Engine, BASE64_STANDARD};
use risc0_zkvm::{default_prover, ProverOpts, Receipt};
use serde::Serialize;
use verity_prover_core::journal::decode_journal;
use verity_prover_core::valuation::evaluate;
use verity_prover_core::sha256;
use verity_prover_methods::{VALUATION_ELF, VALUATION_ID};

#[derive(Serialize)]
struct ProofFile {
    format: &'static str,
    /// Whether the receipt is fake, made by RISC Zero's dev mode. It proves nothing.
    dev_mode: bool,
    image_id: String,
    journal: String,
    journal_sha256: String,
    input_hash: String,
    output_hash: String,
    /// The raw Groth16 seal. Empty for a dev-mode receipt, which proves nothing.
    seal: String,
    /// The Soroban verifier's arguments. Absent for a dev-mode receipt.
    #[serde(skip_serializing_if = "Option::is_none")]
    soroban: Option<SorobanArgs>,
    /// base64 of the bincode-serialised `risc0_zkvm::Receipt`.
    receipt: String,
    risc0_version: &'static str,
    timings_ms: Timings,
}

/// The arguments of `verify` on NethermindEth/stellar-risc0-verifier, read at
/// e8ff6ea202db195352c0141ecc533ff649393fe4, as hex of the bytes it takes.
#[derive(Serialize)]
struct SorobanArgs {
    verifier_selector: String,
    /// `verifier_selector` followed by the raw Groth16 seal.
    seal: String,
    image_id: String,
    journal_sha256: String,
}

/// The selector is the first 4 bytes of the digest of the verifier parameters
/// the receipt was made for, so a verifier can refuse another release's proof.
fn soroban_args(seal: &[u8], verifier_parameters: &[u8], journal: &[u8]) -> SorobanArgs {
    let selector = hex::encode(&verifier_parameters[..4]);
    SorobanArgs {
        seal: format!("{selector}{}", hex::encode(seal)),
        verifier_selector: selector,
        image_id: crate::image_id(),
        journal_sha256: hex::encode(sha256(journal)),
    }
}

#[derive(Serialize)]
struct Timings {
    prove: u64,
    wrap: u64,
}

pub fn run(input: &Path, out: &Path, allow_dev_mode: bool) -> Result<()> {
    ensure!(
        allow_dev_mode || !dev_mode_requested(std::env::var_os("RISC0_DEV_MODE").as_deref()),
        "RISC0_DEV_MODE is set: refusing to write a fake proof (pass --allow-dev-mode for tests)"
    );

    let bytes = crate::read_input(input)?;
    let succinct = ProverOpts::succinct();
    let groth16 = ProverOpts::groth16();
    // What RISC Zero will actually do, so the label in the file is always true.
    let dev_mode = groth16.dev_mode();

    // Proving takes minutes and the wrap comes last, so find out now whether it
    // can work and whether the result can be written.
    if dev_mode {
        eprintln!("warning: RISC0_DEV_MODE is set: the proof file will hold a fake receipt");
    } else {
        check_host(std::env::consts::ARCH, docker_info())?;
    }
    check_writable(out)?;

    // Same work as proving with `ProverOpts::groth16()` directly, in two calls so
    // that each part can be timed.
    let prover = default_prover();
    let started = Instant::now();
    let proven = prover
        .prove_with_opts(crate::executor_env(&bytes)?, VALUATION_ELF, &succinct)
        .context("proving failed")?;
    let prove_ms = elapsed_ms(started);

    let started = Instant::now();
    let receipt = prover
        .compress(&groth16, &proven.receipt)
        .context("the Groth16 wrap failed")?;
    let wrap_ms = elapsed_ms(started);

    let timings_ms = Timings {
        prove: prove_ms,
        wrap: wrap_ms,
    };
    let proof = proof_file(&bytes, &receipt, dev_mode, timings_ms)?;
    let mut json = serde_json::to_vec_pretty(&proof)?;
    json.push(b'\n');
    write_atomic(out, &json).with_context(|| format!("cannot write {}", out.display()))?;
    eprintln!(
        "wrote {} (prove {prove_ms} ms, wrap {wrap_ms} ms)",
        out.display()
    );
    Ok(())
}

/// Checks the receipt, then describes it. Nothing is written unless it verifies.
fn proof_file(
    input: &[u8],
    receipt: &Receipt,
    dev_mode: bool,
    timings_ms: Timings,
) -> Result<ProofFile> {
    receipt
        .verify(VALUATION_ID)
        .context("the receipt does not verify against the image ID")?;
    let journal = &receipt.journal.bytes;
    ensure!(
        *journal == evaluate(input).0,
        "the proven journal does not match the native valuation"
    );
    let decoded = decode_journal(journal)?;

    let (seal, soroban) = match receipt.inner.groth16() {
        Ok(groth16) => (
            hex::encode(&groth16.seal),
            Some(soroban_args(
                &groth16.seal,
                groth16.verifier_parameters.as_bytes(),
                journal,
            )),
        ),
        Err(_) if dev_mode => (String::new(), None),
        Err(e) => bail!("the prover did not return a Groth16 receipt: {e}"),
    };

    Ok(ProofFile {
        format: "verity.proof.v1",
        dev_mode,
        image_id: crate::image_id(),
        journal: hex::encode(journal),
        journal_sha256: hex::encode(sha256(journal)),
        input_hash: hex::encode(decoded.input_hash),
        output_hash: hex::encode(decoded.output_hash),
        seal,
        soroban,
        receipt: BASE64_STANDARD.encode(bincode::serialize(receipt)?),
        risc0_version: risc0_zkvm::VERSION,
        timings_ms,
    })
}

/// Whether `RISC0_DEV_MODE` looks like a request for dev mode. RISC Zero turns it
/// on only for `1`, `true` and `yes`; anything else that is not clearly "off" is
/// refused too, since whoever set it may expect a fake proof.
fn dev_mode_requested(value: Option<&OsStr>) -> bool {
    value.is_some_and(|v| !v.is_empty() && v != "0" && !v.eq_ignore_ascii_case("false"))
}

fn elapsed_ms(started: Instant) -> u64 {
    started.elapsed().as_millis() as u64
}

/// Whether `docker info` succeeded. Unlike `docker --version`, which is all the
/// RISC Zero wrap checks, it also fails when the daemon is not running.
fn docker_info() -> io::Result<bool> {
    Command::new("docker")
        .arg("info")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|status| status.success())
}

fn check_host(arch: &str, docker_info: io::Result<bool>) -> Result<()> {
    ensure!(
        arch == "x86_64",
        "the Groth16 wrap only runs on x86_64 and this host is {arch}; run prove on an x86_64 Linux machine"
    );
    match docker_info {
        Ok(true) => Ok(()),
        Ok(false) => bail!(
            "docker is installed but `docker info` failed; start the Docker daemon and check that you may use it"
        ),
        Err(e) => bail!(
            "the Groth16 wrap runs in a container and docker could not be started ({e}); \
             install Docker and put it on PATH (podman support is tracked in \
             https://github.com/DevQwinB/Verity/issues/528)"
        ),
    }
}

/// A sibling of `out`, so that the rename stays on one filesystem.
fn temp_path(out: &Path) -> Result<PathBuf> {
    let mut name = out
        .file_name()
        .with_context(|| format!("--out {} is not a file path", out.display()))?
        .to_owned();
    name.push(format!(".{}.tmp", std::process::id()));
    Ok(out.with_file_name(name))
}

fn check_writable(out: &Path) -> Result<()> {
    ensure!(!out.is_dir(), "--out {} is a directory", out.display());
    let temp = temp_path(out)?;
    File::create_new(&temp)
        .and_then(|_| fs::remove_file(&temp))
        .with_context(|| format!("cannot write next to {}", out.display()))
}

/// Writes a temporary file and renames it, so `out` is either complete or as it
/// was before.
fn write_atomic(out: &Path, bytes: &[u8]) -> Result<()> {
    let temp = temp_path(out)?;
    let written = File::create_new(&temp)
        .and_then(|mut file| {
            file.write_all(bytes)?;
            file.sync_all()
        })
        .and_then(|()| fs::rename(&temp, out));
    if written.is_err() {
        // Best effort: the error worth reporting is the one above.
        let _ = fs::remove_file(&temp);
    }
    Ok(written?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prove_treats_any_value_but_off_as_dev_mode() {
        for off in [None, Some(""), Some("0"), Some("false"), Some("FALSE")] {
            assert!(!dev_mode_requested(off.map(OsStr::new)), "{off:?}");
        }
        for on in ["1", "true", "TRUE", "yes", "on", "2", " "] {
            assert!(dev_mode_requested(Some(OsStr::new(on))), "{on:?}");
        }
    }

    /// `2f34b762` is also the selector of the verifier wasm in
    /// contracts/escrow-gate-v2/testdata. A RISC Zero upgrade changes it, and
    /// then that verifier and every committed proof have to be rebuilt.
    #[test]
    fn soroban_seal_starts_with_the_pinned_selector() {
        use risc0_zkvm::{sha::Digestible, Groth16ReceiptVerifierParameters};
        let parameters = Groth16ReceiptVerifierParameters::default().digest();
        let args = soroban_args(&[0xab; 256], parameters.as_bytes(), b"journal");
        assert_eq!(args.verifier_selector, "2f34b762");
        assert_eq!(args.seal, format!("2f34b762{}", "ab".repeat(256)));
    }

    #[test]
    fn prove_needs_x86_64_and_a_working_docker() {
        assert!(check_host("x86_64", Ok(true)).is_ok());

        let message = |arch, docker| check_host(arch, docker).unwrap_err().to_string();
        // The architecture is reported first: installing Docker would not help.
        let missing = || Err(io::ErrorKind::NotFound.into());
        assert!(message("aarch64", missing()).contains("this host is aarch64"));
        assert!(message("x86_64", Ok(false)).contains("start the Docker daemon"));
        assert!(message("x86_64", missing()).contains("install Docker"));
    }

    #[test]
    fn prove_replaces_the_output_file_or_leaves_no_trace() {
        let dir = tempfile::tempdir().unwrap();
        let files = || fs::read_dir(dir.path()).unwrap().count();

        let out = dir.path().join("proof.json");
        check_writable(&out).unwrap();
        assert_eq!(files(), 0);
        write_atomic(&out, b"old").unwrap();
        write_atomic(&out, b"new").unwrap();
        assert_eq!(fs::read(&out).unwrap(), b"new");
        assert_eq!(files(), 1);

        // Renaming a file over a directory fails, after the temp file is written.
        let blocked = dir.path().join("dir");
        fs::create_dir(&blocked).unwrap();
        assert!(check_writable(&blocked).is_err());
        assert!(write_atomic(&blocked, b"x").is_err());
        assert_eq!(files(), 2);
    }
}
