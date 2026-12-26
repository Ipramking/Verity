//! `verity-prover execute --input <file>` runs the guest in the executor, without proving.
//!
//! Exit codes other tools rely on: 0 success, 1 host or infrastructure failure, 64 usage error.

mod prove;

use std::path::{Path, PathBuf};
use std::process::ExitCode;

use anyhow::{Context, Result};
use clap::{error::ErrorKind, Parser, Subcommand};
use risc0_zkvm::{default_executor, sha::Digest, ExecutorEnv};
use verity_prover_core::canonical::canonical_output_json;
use verity_prover_core::journal::decode_journal;
use verity_prover_core::valuation::evaluate;
use verity_prover_methods::{VALUATION_ELF, VALUATION_ID};

const EXIT_USAGE: u8 = 64;

#[derive(Parser)]
#[command(name = "verity-prover", version)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Run the guest without proving and print the image ID, journal and cycles as JSON.
    Execute {
        #[arg(long)]
        input: PathBuf,
    },
    /// Prove the guest on an input file and write a Groth16 proof file. Needs an
    /// x86_64 host with Docker, and takes minutes.
    Prove {
        /// Path to the input artifact; its raw bytes are fed to the guest.
        #[arg(long)]
        input: PathBuf,
        /// Where to write the proof (JSON, format verity.proof.v1).
        #[arg(long)]
        out: PathBuf,
        /// For tests: accept RISC0_DEV_MODE and write a fake proof, labelled
        /// "dev_mode": true.
        #[arg(long)]
        allow_dev_mode: bool,
    },
    /// Print the guest image ID as 64 lowercase hex characters.
    ImageId,
}

fn main() -> ExitCode {
    let cli = match Cli::try_parse() {
        Ok(cli) => cli,
        Err(err) => {
            let _ = err.print();
            return match err.kind() {
                ErrorKind::DisplayHelp | ErrorKind::DisplayVersion => ExitCode::SUCCESS,
                _ => ExitCode::from(EXIT_USAGE),
            };
        }
    };
    match cli.command {
        Command::Execute { input } => match execute(&input) {
            Ok(json) => {
                println!("{json}");
                ExitCode::SUCCESS
            }
            Err(err) => fail(err),
        },
        Command::Prove {
            input,
            out,
            allow_dev_mode,
        } => match prove::run(&input, &out, allow_dev_mode) {
            Ok(()) => ExitCode::SUCCESS,
            Err(err) => fail(err),
        },
        Command::ImageId => {
            println!("{}", image_id());
            ExitCode::SUCCESS
        }
    }
}

/// The guest image ID as 64 lowercase hex characters. This is the same value
/// `execute` reports in its `image_id` field, derived from the one source,
/// `VALUATION_ID`, so the two commands can never disagree.
fn image_id() -> String {
    hex::encode(Digest::from(VALUATION_ID))
}

fn fail(err: anyhow::Error) -> ExitCode {
    eprintln!("error: {}", format!("{err:#}").replace('\n', " "));
    ExitCode::FAILURE
}

fn read_input(path: &Path) -> Result<Vec<u8>> {
    std::fs::read(path).with_context(|| format!("cannot read input {}", path.display()))
}

/// The guest's environment. Shared by `execute` and `prove`, so both run the guest
/// on exactly the same bytes.
fn executor_env(bytes: &[u8]) -> Result<ExecutorEnv<'_>> {
    ExecutorEnv::builder().write_slice(bytes).build()
}

fn execute(path: &Path) -> Result<String> {
    let input = read_input(path)?;
    let env = executor_env(&input)?;
    let session = default_executor().execute(env, VALUATION_ELF)?;
    let journal = session.journal.bytes.clone();
    let decoded = decode_journal(&journal)?;

    // The journal carries only hashes, so the readable output is recomputed here
    // with the same core code. Never print it next to a journal it does not match.
    let (expected_journal, result) = evaluate(&input);
    anyhow::ensure!(
        journal == expected_journal,
        "the guest's journal does not match the native valuation"
    );
    // An input that yields no output is still a success: "output" is null,
    // "output_hash" is all zeros and "no_output_reason" says why.
    let mut report = serde_json::json!({
        "image_id": image_id(),
        "journal": hex::encode(&journal),
        "cycles": session.cycles(),
        "input_hash": hex::encode(decoded.input_hash),
        "output_hash": hex::encode(decoded.output_hash),
        "output": result.as_ref().ok().map(canonical_output_json),
    });
    if let Err(reason) = result {
        report["no_output_reason"] = reason.to_string().into();
    }
    Ok(report.to_string())
}
