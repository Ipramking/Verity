//! What each way of settling a submission costs in CPU instructions and memory,
//! and a check that settling by proof fits in one transaction (#504).
//!
//! ```text
//! cargo test --locked -p escrow-gate-v2 cost_report -- --nocapture
//! ```
//!
//! # Measured on 2026-12-25 (soroban-sdk 30.1.0)
//!
//! | | This test | Testnet |
//! |---|---|---|
//! | `resolve_challenge_with_proof` | 33,845,809 | 36,423,250 |
//! | `verify` alone | 32,926,496 | 34,303,182 |
//! | Difference: the escrow logic | 919,313 | 2,120,068 |
//!
//! These are CPU instructions, for a proof that slashes the agent. Nearly all of
//! the cost is the verifier. The testnet column is what a simulation asks for,
//! which includes the RPC server's own margin:
//!
//! - `verify` alone: `simulateTransaction` at ledger 6440484, with
//!   `prover/proofs/calm.proof.json`, on the verifier at
//!   `CDNNYMQI366KG7R2DXH3YDLTRGFWS4ELSFQRMBG52L3M7XOCWX4OQMNA`. Its wasm is the
//!   file in `testdata/`. #533 is to record this figure in `prover/BENCHMARKS.md`,
//!   which does not exist yet.
//! - Settling: the instruction limit set on transaction
//!   `0f5d0e2cbba2a1f40e479162ca994e7489a8bb593ee1d939bf00326ef0372dc9`, from the
//!   demo in #685.
//!
//! # What the test does not meter
//!
//! EscrowGate v2 runs natively here, so running its wasm costs nothing. On
//! testnet it is charged, which is part of why the difference is larger there.
//! The verifier runs as wasm, but parsing it is not charged. Signatures are
//! mocked.

use super::proof_settlement::dispute;
use super::real_proof::{claimed_output, load, PROOFS, VERIFIER_WASM};
use super::*;
use soroban_sdk::{Bytes, IntoVal, Symbol};
use std::vec::Vec;

/// What the network allows one transaction to use: `tx_max_instructions` and
/// `tx_memory_limit` in its `contract_compute_v0` setting.
///
/// Read from the live settings on 2026-12-25, the same on both networks, with
/// `stellar network settings --network testnet` (stellar-cli 30.1.0), and with
/// `--rpc-url https://mainnet.sorobanrpc.com` and the mainnet passphrase.
/// Validators can vote to change them, so read them again before relying on this.
const TX_MAX: Cost = Cost {
    cpu: 400_000_000,
    memory: 41_943_040,
};

/// Settling by proof may use this percentage of [`TX_MAX`]. The other half is
/// the safety margin: for what this test does not meter (see the module comment),
/// and for a contract that settles as part of a larger transaction.
const MAX_PERCENT: u64 = 50;

#[derive(Clone, Copy, Debug)]
struct Cost {
    cpu: u64,
    memory: u64,
}

impl Cost {
    /// What the last contract call used. The host resets the budget before
    /// every top-level call, so this has to be read before the next one.
    fn of_last_call(e: &Env) -> Cost {
        let budget = e.cost_estimate().budget();
        Cost {
            cpu: budget.cpu_instruction_cost(),
            memory: budget.memory_bytes_cost(),
        }
    }

    fn fits(&self) -> bool {
        self.cpu <= TX_MAX.cpu * MAX_PERCENT / 100
            && self.memory <= TX_MAX.memory * MAX_PERCENT / 100
    }
}

type Row = (&'static str, &'static str, Cost);

/// (a) Nobody challenges, and the window closes.
fn optimistic(rows: &mut Vec<Row>) {
    let e = Env::default();
    let w = setup(&e);
    let id = submit_default(&w, &Address::generate(&e));
    rows.push(("optimistic", "submit", Cost::of_last_call(&e)));

    e.ledger().set_timestamp(e.ledger().timestamp() + 3601);
    let verdict = w.client.finalize(&id);
    rows.push(("optimistic", "finalize", Cost::of_last_call(&e)));
    assert_eq!(verdict, Verdict::Verified);
}

/// (b) A challenge, settled by the votes of three re-executors.
fn consensus(rows: &mut Vec<Row>) {
    let e = Env::default();
    let w = setup(&e);
    let id = submit_default(&w, &Address::generate(&e));
    let challenger = Address::generate(&e);
    fund(&w, &challenger, 50 * XLM);
    w.client.open_challenge(&challenger, &id, &(50 * XLM));
    rows.push(("consensus", "open_challenge", Cost::of_last_call(&e)));

    for _ in 0..3 {
        let rex = Address::generate(&e);
        register_rex(&w, &rex);
        w.client
            .attest_replay(&rex, &id, &BytesN::from_array(&e, &[9u8; 32]), &false);
    }
    rows.push(("consensus", "attest_replay (each)", Cost::of_last_call(&e)));

    w.client
        .resolve_challenge(&id, &ResolutionMethod::ReexecutionConsensus);
    rows.push(("consensus", "resolve_challenge", Cost::of_last_call(&e)));
    let sub = w.client.get_submission(&id).unwrap();
    assert!(sub.finalized);
    assert_eq!(sub.verdict, Verdict::Slashed);
}

/// (c) A challenge, settled by a real proof on the real verifier wasm. The agent
/// made the `claim` that the proof shows to be `verdict`.
fn by_proof(rows: &mut Vec<Row>, claim: &str, verdict: Verdict) -> Cost {
    let (name, file) = PROOFS[0];
    let path = match verdict {
        Verdict::Slashed => "proof (slashed)",
        _ => "proof (verified)",
    };
    let e = Env::default();
    let proof = load(name, file);
    let d = dispute(
        &e,
        &e.register(VERIFIER_WASM, ()),
        Some(proof.image_id),
        proof.input_hash,
        claimed_output(name, claim),
    );
    // Opening the challenge is the last call `dispute` makes.
    rows.push((path, "open_challenge", Cost::of_last_call(&e)));

    let seal = Bytes::from_slice(&e, &proof.seal);
    let journal = Bytes::from_slice(&e, &proof.journal);
    let settled = d.settle(&seal, &journal);
    let cost = Cost::of_last_call(&e);
    rows.push((path, "resolve_challenge_with_proof", cost));
    assert_eq!(settled, Ok(verdict));
    cost
}

/// The same proof given to the verifier alone, with no escrow around it.
fn bare_verify(rows: &mut Vec<Row>) {
    let (name, file) = PROOFS[0];
    let e = Env::default();
    let proof = load(name, file);
    let verifier = e.register(VERIFIER_WASM, ());
    let digest = crate::journal::digest(&e, &Bytes::from_slice(&e, &proof.journal));
    let args = (
        Bytes::from_slice(&e, &proof.seal),
        BytesN::from_array(&e, &proof.image_id),
        digest,
    );
    e.invoke_contract::<()>(&verifier, &Symbol::new(&e, "verify"), args.into_val(&e));
    rows.push(("(verifier alone)", "verify", Cost::of_last_call(&e)));
}

fn print(rows: &[Row]) {
    println!(
        "{:<17} {:<29} {:>12} {:>6} {:>12} {:>6}",
        "path", "call", "CPU", "% max", "memory", "% max"
    );
    for (path, call, cost) in rows {
        println!(
            "{path:<17} {call:<29} {:>12} {:>5.1}% {:>12} {:>5.1}%",
            cost.cpu,
            100.0 * cost.cpu as f64 / TX_MAX.cpu as f64,
            cost.memory,
            100.0 * cost.memory as f64 / TX_MAX.memory as f64,
        );
    }
}

#[test]
fn settling_by_proof_fits_in_one_transaction() {
    let mut rows = Vec::new();
    optimistic(&mut rows);
    consensus(&mut rows);
    let slashed = by_proof(&mut rows, "inflated", Verdict::Slashed);
    let verified = by_proof(&mut rows, "honest", Verdict::Verified);
    bare_verify(&mut rows);
    print(&rows);

    for cost in [slashed, verified] {
        assert!(
            cost.fits(),
            "settling by proof used {cost:?}, more than {MAX_PERCENT}% of {TX_MAX:?}"
        );
    }
}
