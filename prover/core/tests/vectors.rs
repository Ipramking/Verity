//! Golden vectors. `canonical_vectors.json` is also read by
//! `reexecutor-agent/src/sandbox/canonical.test.ts`, whose `canonicalJson` is
//! the reference for that file.

use serde_json::Value;
use verity_prover_core::canonical::{canonical_json, canonical_output_json, output_hash};
use verity_prover_core::journal::{decode_journal, encode_journal};
use verity_prover_core::sha256;
use verity_prover_core::valuation::{parse_input, value};

fn hash(v: &Value) -> [u8; 32] {
    hex::decode(v.as_str().unwrap())
        .unwrap()
        .try_into()
        .unwrap()
}

#[test]
fn canonical_vectors_match() {
    let file: Value = serde_json::from_str(include_str!("canonical_vectors.json")).unwrap();
    let vectors = file["vectors"].as_array().unwrap();
    assert!(vectors.len() >= 8);
    for v in vectors {
        let canonical = canonical_json(&v["value"]).unwrap();
        assert_eq!(canonical, v["canonical"].as_str().unwrap());
        // Compared as text: decoding would accept a digit in the wrong case.
        assert_eq!(
            hex::encode(sha256(canonical.as_bytes())),
            v["sha256"].as_str().unwrap()
        );
    }
}

/// The first vector is the output for the example input in issue #519.
#[test]
fn canonical_output_matches_the_first_vector() {
    let input = br#"{
        "schema": "verity.valuation.v1", "asset": "USTRY", "nav": "10500000", "as_of": 1760000000,
        "params": { "window_s": 86400, "min_trade_volume": "1000000000",
                    "min_total_volume": "50000000000", "max_nav_deviation_bps": 500 },
        "trades": [ { "price": "10490000", "volume": "25000000000", "ts": 1759990000 } ]
    }"#;
    let output = value(&parse_input(input).unwrap());
    let file: Value = serde_json::from_str(include_str!("canonical_vectors.json")).unwrap();
    let vector = &file["vectors"][0];
    assert_eq!(
        canonical_output_json(&output),
        vector["canonical"].as_str().unwrap()
    );
    assert_eq!(
        hex::encode(output_hash(&output)),
        vector["sha256"].as_str().unwrap()
    );
}

#[test]
fn journal_vectors_match() {
    let vectors: Value = serde_json::from_str(include_str!("journal_vectors.json")).unwrap();
    for v in vectors.as_array().unwrap() {
        let (input_hash, output_hash) = (hash(&v["input_hash"]), hash(&v["output_hash"]));
        let journal = encode_journal(input_hash, output_hash);
        assert_eq!(hex::encode(journal), v["journal"].as_str().unwrap());
        assert_eq!(sha256(&journal), hash(&v["journal_sha256"]));

        let decoded = decode_journal(&journal).unwrap();
        assert_eq!(decoded.input_hash, input_hash);
        assert_eq!(decoded.output_hash, output_hash);
    }
}
