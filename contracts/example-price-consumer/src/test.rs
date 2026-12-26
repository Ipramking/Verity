#![cfg(test)]

extern crate std;

use crate::events::PricePosted;
use crate::output::{parse, Valuation};
use crate::{ExamplePriceConsumer, ExamplePriceConsumerClient, PriceError, PriceRecord};
use escrow_gate_v2::{EscrowGateV2, EscrowGateV2Client, RISC0_GROTH16};
use soroban_sdk::{
    events::Event as _,
    symbol_short,
    testutils::{Address as _, Events as _, Ledger as _},
    token::StellarAssetClient,
    Address, Bytes, BytesN, Env, Symbol,
};
use std::{format, string::String, vec::Vec};
use verity_common::{ConfigRecord, ResolutionMethod, TaskType, Verdict};
use zk_verifier_registry::{ZkVerifierRegistry, ZkVerifierRegistryClient};

const XLM: i128 = 10_000_000;
const WINDOW_S: u64 = 3600;
const VALUATION: [u8; 32] = [7; 32];
const OTHER_PROGRAM: [u8; 32] = [8; 32];

struct World {
    e: Env,
    gate: EscrowGateV2Client<'static>,
    token: StellarAssetClient<'static>,
    consumer: ExamplePriceConsumerClient<'static>,
}

fn setup(require_checked: bool) -> World {
    let e = Env::default();
    e.mock_all_auths();
    e.ledger().set_timestamp(1_760_000_000);
    let admin = Address::generate(&e);
    let sac = e.register_stellar_asset_contract_v2(admin.clone());

    let registry = e.register(ZkVerifierRegistry, (admin.clone(),));
    ZkVerifierRegistryClient::new(&e, &registry).register_verifier(
        &admin,
        &RISC0_GROTH16,
        &Address::generate(&e),
    );
    let config = ConfigRecord {
        min_stake_floor: 500 * XLM,
        quorum_min_reexecutors: 3,
        quorum_supermajority_bps: 6600,
        agent_bond_min_bps: 500,
        challenger_bond_min_bps: 500,
        window_tier_small_ceiling: 100_000 * XLM,
        window_tier_small_s: WINDOW_S,
        window_tier_large_s: 86_400,
        slash_split_challenger_bps: 2000,
        reexecutor_slash_bps: 1000,
        voter_reward_bps: 0,
        reexecutor_allowlist: false,
    };
    let gate = e.register(
        EscrowGateV2,
        (admin.clone(), sac.address(), config, registry),
    );
    let gate = EscrowGateV2Client::new(&e, &gate);
    for (image_id, name) in [
        (VALUATION, symbol_short!("valuation")),
        (OTHER_PROGRAM, symbol_short!("other")),
    ] {
        gate.register_task_program(&admin, &BytesN::from_array(&e, &image_id), &name);
    }

    let consumer = e.register(
        ExamplePriceConsumer,
        (
            gate.address.clone(),
            BytesN::from_array(&e, &VALUATION),
            require_checked,
        ),
    );
    World {
        gate,
        token: StellarAssetClient::new(&e, &sac.address()),
        consumer: ExamplePriceConsumerClient::new(&e, &consumer),
        e,
    }
}

impl World {
    fn funded(&self) -> Address {
        let who = Address::generate(&self.e);
        self.token.mint(&who, &(1000 * XLM));
        who
    }

    fn submit_from(&self, image_id: Option<[u8; 32]>, output: &Bytes) -> u64 {
        self.gate.submit(
            &self.funded(),
            &BytesN::from_array(&self.e, &[1; 32]),
            &(1000 * XLM),
            &TaskType::Deterministic,
            &BytesN::from_array(&self.e, &[2; 32]),
            &self.e.crypto().sha256(output).to_bytes(),
            &(50 * XLM),
            &image_id.map(|id| BytesN::from_array(&self.e, &id)),
        )
    }

    fn submit(&self, output: &Bytes) -> u64 {
        self.submit_from(Some(VALUATION), output)
    }

    fn pass_window(&self) {
        let now = self.e.ledger().timestamp();
        self.e.ledger().set_timestamp(now + WINDOW_S);
    }

    /// Nobody votes and nobody challenges.
    fn verify_unchecked(&self, id: u64) {
        self.pass_window();
        assert_eq!(self.gate.finalize(&id), Verdict::Verified);
        assert_eq!(self.method(id), ResolutionMethod::WindowElapsed);
    }

    /// Three re-executors replay the work and get `output`.
    fn replay(&self, id: u64, output: &Bytes) {
        let hash = self.e.crypto().sha256(output).to_bytes();
        let claimed = self.gate.get_submission(&id).unwrap().claimed_output_hash;
        for _ in 0..3 {
            let rex = self.funded();
            self.gate.register_reexecutor(&rex, &(600 * XLM));
            self.gate
                .attest_replay(&rex, &id, &hash, &(hash == claimed));
        }
    }

    fn method(&self, id: u64) -> ResolutionMethod {
        self.gate.get_submission(&id).unwrap().resolution_method
    }

    /// Posting must fail with `error` and leave USTRY without a price.
    fn assert_refused(&self, id: u64, output: &Bytes, error: PriceError) {
        assert_eq!(self.consumer.try_post_price(&id, output), Err(Ok(error)));
        assert_eq!(self.consumer.get_price(&ustry(&self.e)), None);
    }
}

fn ustry(e: &Env) -> Symbol {
    Symbol::new(e, "USTRY")
}

fn output_json(asset: &str, value: &str) -> String {
    format!(
        "{{\"asset\":\"{asset}\",\"capped\":false,\"eligible_trades\":3,\
         \"eligible_volume\":\"60\",\"method\":\"vw_median\",\
         \"schema\":\"verity.valuation.v1.result\",\"value\":\"{value}\"}}"
    )
}

fn bytes(e: &Env, s: &str) -> Bytes {
    Bytes::from_slice(e, s.as_bytes())
}

fn ustry_at(e: &Env, value: &str) -> Bytes {
    bytes(e, &output_json("USTRY", value))
}

#[test]
fn an_honest_claim_verified_after_the_window_posts_its_price() {
    let w = setup(false);
    let output = ustry_at(&w.e, "10500000");
    let as_of = w.e.ledger().timestamp();
    let id = w.submit(&output);
    w.verify_unchecked(id);

    w.consumer.post_price(&id, &output);
    let event = PricePosted {
        asset: ustry(&w.e),
        price: 10_500_000,
        as_of,
        submission_id: id,
    };
    assert_eq!(
        w.e.events()
            .all()
            .filter_by_contract(&w.consumer.address)
            .events(),
        [event.to_xdr(&w.e, &w.consumer.address)]
    );
    assert_eq!(
        w.consumer.get_price(&ustry(&w.e)),
        Some(PriceRecord {
            price: 10_500_000,
            as_of,
            submission_id: id,
        })
    );
    assert_eq!(w.consumer.get_price(&Symbol::new(&w.e, "OTHER")), None);
}

#[test]
fn a_slashed_inflated_claim_can_never_be_posted() {
    let w = setup(false);
    let honest = ustry_at(&w.e, "10500000");
    let inflated = ustry_at(&w.e, "1050000000");
    let id = w.submit(&inflated);
    w.gate.open_challenge(&w.funded(), &id, &(50 * XLM));
    w.assert_refused(id, &inflated, PriceError::NotVerified);

    w.replay(id, &honest);
    // The votes can settle a provable submission only once a proof has had its time.
    w.pass_window();
    assert_eq!(
        w.gate
            .resolve_challenge(&id, &ResolutionMethod::ReexecutionConsensus),
        Verdict::Slashed
    );
    // Neither the inflated output, nor the honest one in its place.
    w.assert_refused(id, &inflated, PriceError::NotVerified);
    w.assert_refused(id, &honest, PriceError::NotVerified);

    w.gate.finalize(&id);
    w.assert_refused(id, &inflated, PriceError::NotVerified);
}

#[test]
fn a_submission_that_is_not_verified_is_refused() {
    let w = setup(false);
    let output = ustry_at(&w.e, "10500000");
    w.assert_refused(99, &output, PriceError::SubmissionNotFound);

    let id = w.submit(&output);
    w.assert_refused(id, &output, PriceError::NotVerified);
    // The window is over, but nobody has finalized it.
    w.pass_window();
    w.assert_refused(id, &output, PriceError::NotVerified);

    // Challenged, and nobody settled the challenge.
    let id = w.submit(&output);
    w.gate.open_challenge(&w.funded(), &id, &(50 * XLM));
    w.pass_window();
    assert_eq!(w.gate.finalize(&id), Verdict::ExpiredUnverified);
    w.assert_refused(id, &output, PriceError::NotVerified);
}

#[test]
fn a_verified_submission_from_another_program_is_refused() {
    let w = setup(false);
    let output = ustry_at(&w.e, "10500000");
    for image_id in [Some(OTHER_PROGRAM), None] {
        let id = w.submit_from(image_id, &output);
        w.verify_unchecked(id);
        w.assert_refused(id, &output, PriceError::WrongProgram);
    }
}

#[test]
fn output_that_does_not_hash_to_the_claim_is_refused() {
    let w = setup(false);
    let id = w.submit(&ustry_at(&w.e, "10500000"));
    w.verify_unchecked(id);
    w.assert_refused(id, &ustry_at(&w.e, "10500001"), PriceError::OutputMismatch);
    w.assert_refused(id, &Bytes::new(&w.e), PriceError::OutputMismatch);
}

#[test]
fn a_verified_claim_that_is_not_a_valuation_is_refused() {
    let w = setup(false);
    let output = bytes(&w.e, "{\"asset\":\"USTRY\",\"value\":\"10500000\"}");
    let id = w.submit(&output);
    w.verify_unchecked(id);
    w.assert_refused(id, &output, PriceError::OutputMalformed);
}

#[test]
fn an_older_valuation_does_not_overwrite_a_newer_one() {
    let w = setup(false);
    let (old_output, new_output) = (ustry_at(&w.e, "10000000"), ustry_at(&w.e, "11000000"));
    let old = w.submit(&old_output);
    let same_time = w.submit(&old_output);
    w.e.ledger().set_timestamp(w.e.ledger().timestamp() + 60);
    let new = w.submit(&new_output);
    w.verify_unchecked(new);
    for id in [old, same_time] {
        assert_eq!(w.gate.finalize(&id), Verdict::Verified);
    }
    let price = || w.consumer.get_price(&ustry(&w.e)).unwrap();

    w.consumer.post_price(&old, &old_output);
    assert_eq!((price().price, price().submission_id), (10_000_000, old));
    // Equally old is not newer.
    assert_eq!(
        w.consumer.try_post_price(&same_time, &old_output),
        Err(Ok(PriceError::NotNewer))
    );

    w.consumer.post_price(&new, &new_output);
    let latest = price();
    assert_eq!((latest.price, latest.submission_id), (11_000_000, new));
    for (id, output) in [(old, &old_output), (new, &new_output)] {
        assert_eq!(
            w.consumer.try_post_price(&id, output),
            Err(Ok(PriceError::NotNewer))
        );
    }
    assert_eq!(price(), latest);
}

#[test]
fn require_checked_refuses_a_verdict_nobody_checked() {
    let w = setup(true);
    let output = ustry_at(&w.e, "10500000");
    let id = w.submit(&output);
    w.verify_unchecked(id);
    w.assert_refused(id, &output, PriceError::NotChecked);

    // The same claim, replayed to quorum, is accepted.
    let id = w.submit(&output);
    w.replay(id, &output);
    w.pass_window();
    assert_eq!(w.gate.finalize(&id), Verdict::Verified);
    assert_eq!(w.method(id), ResolutionMethod::ReexecutionConsensus);
    w.consumer.post_price(&id, &output);
    let price = w.consumer.get_price(&ustry(&w.e)).unwrap();
    assert_eq!((price.price, price.submission_id), (10_500_000, id));
}

#[test]
fn borrow_limit_applies_the_ltv_to_the_posted_price() {
    let w = setup(false);
    let asset = ustry(&w.e);
    assert_eq!(w.consumer.borrow_limit(&asset, &100, &7500), None);

    let output = ustry_at(&w.e, "10500001");
    let id = w.submit(&output);
    w.verify_unchecked(id);
    w.consumer.post_price(&id, &output);

    // 1.0500001 * 100 * 75% = 78.7500075
    let limit = |units, bps| w.consumer.borrow_limit(&asset, &units, &bps);
    assert_eq!(limit(100, 7500), Some(787_500_075));
    assert_eq!(limit(1, 7500), Some(7_875_000)); // 7875000.75, rounded down
    assert_eq!(limit(1, 10_000), Some(10_500_001));
    assert_eq!(limit(0, 7500), Some(0));
    assert_eq!(limit(-1, 7500), None);
    assert_eq!(limit(1, 10_001), None);
    assert_eq!(limit(i128::MAX, 7500), None);
}

/// The contract and the guest cannot drift: these are the prover's vectors.
#[test]
fn the_scanner_reads_the_provers_valuation_vectors() {
    let e = Env::default();
    let file: serde_json::Value = serde_json::from_str(include_str!(
        "../../../prover/core/tests/canonical_vectors.json"
    ))
    .unwrap();
    let mut valuations = 0;
    for v in file["vectors"].as_array().unwrap() {
        let output = bytes(&e, v["canonical"].as_str().unwrap());
        let value = &v["value"];
        let expected = (value["schema"] == "verity.valuation.v1.result").then(|| {
            valuations += 1;
            Valuation {
                asset: Symbol::new(&e, value["asset"].as_str().unwrap()),
                price: value["value"].as_str().unwrap().parse().unwrap(),
            }
        });
        assert_eq!(parse(&e, &output), expected, "{value}");
    }
    assert!(valuations >= 2);
}

#[test]
fn the_scanner_reads_the_largest_output_the_program_can_give() {
    let e = Env::default();
    let max = u128::from(u64::MAX);
    let output = format!(
        "{{\"asset\":\"ABCDEFGHIJ09\",\"capped\":false,\"eligible_trades\":2000,\
         \"eligible_volume\":\"{}\",\"method\":\"nav_fallback\",\
         \"schema\":\"verity.valuation.v1.result\",\"value\":\"{}\"}}",
        max * 2000,
        max * 2
    );
    assert_eq!(
        parse(&e, &bytes(&e, &output)),
        Some(Valuation {
            asset: Symbol::new(&e, "ABCDEFGHIJ09"),
            price: i128::from(u64::MAX) * 2,
        })
    );
}

#[test]
fn the_scanner_refuses_anything_else() {
    let e = Env::default();
    let good = output_json("USTRY", "10500000");
    assert!(parse(&e, &bytes(&e, &good)).is_some());

    // Every prefix, and every extra byte at the end.
    for end in 0..good.len() {
        assert_eq!(parse(&e, &bytes(&e, &good[..end])), None, "{end}");
    }
    let mut bad: Vec<String> = [" ", "}", "\0"].map(|s| format!("{good}{s}")).into();

    for (from, to) in [
        ("\"USTRY\"", "\"\""),
        ("\"USTRY\"", "\"ustry\""),
        ("\"USTRY\"", "\"UST_RY\""),
        ("\"USTRY\"", "\"ABCDEFGHIJKLM\""),
        ("false", "0"),
        (":3,", ":03,"),
        (":3,", ":\"3\","),
        (":3,", ":-3,"),
        ("\"60\"", "60"),
        ("vw_median", "mean"),
        ("v1.result", "v2.result"),
        ("\"10500000\"", "10500000"),
        ("\"10500000\"", "\"\""),
        ("\"10500000\"", "\"010500000\""),
        ("\"10500000\"", "\"-1\""),
        ("\"10500000\"", "\"1.05\""),
        // i128::MAX + 1
        ("10500000", "170141183460469231731687303715884105728"),
        (",\"capped\"", ", \"capped\""),
        ("\"capped\":false,", ""),
        ("\"capped\":false,", "\"as_of\":1,\"capped\":false,"),
    ] {
        assert!(good.contains(from), "{from}");
        bad.push(good.replacen(from, to, 1));
    }
    bad.push(output_json("USTRY", &"1".repeat(300)));
    for output in bad {
        assert_eq!(parse(&e, &bytes(&e, &output)), None, "{output}");
    }
}
