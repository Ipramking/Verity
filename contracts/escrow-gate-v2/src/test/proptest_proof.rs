//! Property tests of the rule that decides a proof-settled dispute (#506):
//!
//! 1. a proven output that differs from the claim slashes the agent, and one
//!    that equals it verifies the agent, always recorded as `ZkProof`;
//! 2. a proof about another input is refused and changes nothing;
//! 3. a journal of the wrong length or version is refused and changes nothing;
//! 4. in every case above, the gate's balance falls by exactly what
//!    `BondSettled` reports, and by nothing when the proof is refused.
//!
//! Every proof carries a seal the mock verifier accepts for that exact journal,
//! so a refusal is always the gate's own check and never a bad seal.
//!
//! 64 cases by default. A heavier run:
//!
//! ```text
//! PROPTEST_CASES=2000 cargo test --locked -p escrow-gate-v2 proptest_proof
//! ```

use super::mock_verifier::MockRiscZeroVerifier;
use super::proof_settlement::{dispute, proof, seal_for, Dispute, IMAGE};
use super::proptest_lifecycle::cases;
use super::*;
use proptest::{prelude::*, test_runner::TestRunner};
use soroban_sdk::{
    testutils::{EnvTestConfig, Events as _},
    Bytes, Map, Symbol, TryFromVal, Val,
};
use std::{cell::Cell, vec::Vec};

type Hash = [u8; 32];

const JOURNAL_LEN: usize = 68;

fn hash() -> impl Strategy<Value = Hash> {
    prop::array::uniform32(any::<u8>())
}

/// `submit` refuses an all-zero claim, and shrinking heads straight for it.
fn claim() -> impl Strategy<Value = Hash> {
    hash().prop_filter("an all-zero claim", |h| *h != [0; 32])
}

/// A hash one bit away from `h`, to catch a comparison that skips a byte.
fn one_bit_off(h: Hash) -> impl Strategy<Value = Hash> {
    (0usize..256).prop_map(move |bit| {
        let mut near = h;
        near[bit / 8] ^= 1 << (bit % 8);
        near
    })
}

/// Any hash but `h`, often a near miss.
fn other_than(h: Hash) -> impl Strategy<Value = Hash> {
    prop_oneof![one_bit_off(h), hash()].prop_filter("the same hash", move |o| *o != h)
}

/// A claim, and a proven output that equals it in about half the cases. The
/// all-zero output is the guest's "no output".
fn claimed_and_proven() -> impl Strategy<Value = (Hash, Hash)> {
    claim().prop_flat_map(|claimed| {
        let proven = prop_oneof![
            4 => Just(claimed),
            3 => other_than(claimed),
            1 => Just([0; 32]),
        ];
        (Just(claimed), proven)
    })
}

/// Bytes that are not 68 long: random ones, and a good journal cut short or
/// with bytes added, which a decoder that is lax about length would accept.
fn wrong_length(good: Vec<u8>) -> impl Strategy<Value = Vec<u8>> {
    let (short, long) = (good.clone(), good);
    prop_oneof![
        prop::collection::vec(any::<u8>(), 0..512)
            .prop_filter("the valid length", |j| j.len() != JOURNAL_LEN),
        (0..JOURNAL_LEN).prop_map(move |len| short[..len].to_vec()),
        prop::collection::vec(any::<u8>(), 1..64)
            .prop_map(move |extra| [long.clone(), extra].concat()),
    ]
}

fn journal_bytes(version: u32, input: Hash, output: Hash) -> Vec<u8> {
    [&version.to_be_bytes()[..], &input, &output].concat()
}

fn config() -> ProptestConfig {
    ProptestConfig {
        cases: cases(),
        ..ProptestConfig::default()
    }
}

/// No snapshot file per case: a heavy run would write thousands.
fn env() -> Env {
    Env::new_with_config(EnvTestConfig {
        capture_snapshot_at_drop: false,
    })
}

fn challenged(e: &Env, input: Hash, claimed: Hash) -> Dispute<'_> {
    let verifier = e.register(MockRiscZeroVerifier, ());
    dispute(e, &verifier, Some(IMAGE), input, claimed)
}

/// `[to_agent, to_challenger, to_treasury]` of each `BondSettled` the gate
/// published in the last call.
fn bonds_settled(d: &Dispute) -> Vec<[i128; 3]> {
    let e = &d.w.e;
    let name = Symbol::new(e, "bond_settled");
    e.events()
        .all()
        .filter_by_contract(&d.w.client.address)
        .events()
        .iter()
        .filter_map(|event| {
            let soroban_sdk::xdr::ContractEventBody::V0(body) = &event.body;
            let topic = Val::try_from_val(e, &body.topics[0]).unwrap();
            if Symbol::try_from_val(e, &topic) != Ok(name.clone()) {
                return None;
            }
            let data = Val::try_from_val(e, &body.data).unwrap();
            let data = Map::<Symbol, i128>::try_from_val(e, &data).unwrap();
            Some(
                ["to_agent", "to_challenger", "to_treasury"]
                    .map(|field| data.get(Symbol::new(e, field)).unwrap()),
            )
        })
        .collect()
}

/// Sends the proof and checks property 4. `Dispute::settle` panics on
/// anything but a verdict or one of the contract's own errors, so a host
/// panic fails the case.
fn settle(d: &Dispute, seal: &Bytes, journal: &Bytes) -> Result<Verdict, Error> {
    let before = d.balances();
    let result = d.settle(seal, journal);
    // Before any other call: the host keeps only the last call's events.
    let settled = bonds_settled(d);
    let after = d.balances();

    assert_eq!(settled.len(), usize::from(result.is_ok()), "{result:?}");
    let paid = settled.first().copied().unwrap_or_default();
    assert_eq!(after[3], before[3] - paid.iter().sum::<i128>());
    // And each payee received what the event says it did.
    for who in 0..3 {
        assert_eq!(after[who] - before[who], paid[who], "payee {who}");
    }
    result
}

fn assert_refused(d: &Dispute, seal: &Bytes, journal: &Bytes, err: Error) {
    let before = d.state();
    assert_eq!(settle(d, seal, journal), Err(err));
    assert_eq!(d.state(), before);
}

#[test]
fn the_verdict_is_slashed_exactly_when_the_proven_output_differs() {
    let (slashed, verified) = (Cell::new(0u32), Cell::new(0u32));
    let mut runner = TestRunner::new(ProptestConfig {
        source_file: Some(file!()),
        test_name: Some(concat!(module_path!(), "::verdict")),
        ..config()
    });
    let result = runner.run(
        &(hash(), claimed_and_proven()),
        |(input, (claimed, proven))| {
            let e = env();
            let d = challenged(&e, input, claimed);
            let (seal, journal) = proof(&e, input, proven);
            let verdict = settle(&d, &seal, &journal);
            if proven != claimed {
                assert_eq!(verdict, Ok(Verdict::Slashed));
                d.assert_agent_slashed();
                slashed.set(slashed.get() + 1);
            } else {
                assert_eq!(verdict, Ok(Verdict::Verified));
                d.assert_agent_verified();
                verified.set(verified.get() + 1);
            }
            Ok(())
        },
    );
    if let Err(e) = result {
        panic!("{e}\n{runner}");
    }
    let (slashed, verified) = (slashed.get(), verified.get());
    println!("slashed: {slashed}, verified: {verified}");
    // Fewer cases than the default may miss a branch by chance.
    if cases() >= 64 {
        assert!(slashed > 0, "no case was slashed");
        assert!(verified > 0, "no case was verified");
    }
}

proptest! {
    #![proptest_config(config())]

    #[test]
    fn a_proof_about_another_input_changes_nothing(
        (input, other) in hash().prop_flat_map(|input| (Just(input), other_than(input))),
        (claimed, proven) in claimed_and_proven(),
    ) {
        let e = env();
        let d = challenged(&e, input, claimed);
        let (seal, journal) = proof(&e, other, proven);
        assert_refused(&d, &seal, &journal, Error::JournalInputMismatch);
    }

    #[test]
    fn a_journal_of_any_other_length_changes_nothing(
        (input, claimed, journal) in (hash(), claimed_and_proven()).prop_flat_map(
            |(input, (claimed, proven))| {
                let good = journal_bytes(1, input, proven);
                (Just(input), Just(claimed), wrong_length(good))
            },
        ),
    ) {
        let e = env();
        let d = challenged(&e, input, claimed);
        let journal = Bytes::from_slice(&e, &journal);
        assert_refused(&d, &seal_for(&e, &journal), &journal, Error::JournalMalformed);
    }

    #[test]
    fn a_journal_of_any_other_version_changes_nothing(
        // Small ones too, and 1 written little-endian.
        version in prop_oneof![Just(0u32), 2u32..256, Just(1u32.swap_bytes()), 2u32..],
        input in hash(),
        (claimed, proven) in claimed_and_proven(),
    ) {
        let e = env();
        let d = challenged(&e, input, claimed);
        let journal = Bytes::from_slice(&e, &journal_bytes(version, input, proven));
        assert_refused(&d, &seal_for(&e, &journal), &journal, Error::JournalVersionUnsupported);
    }
}
