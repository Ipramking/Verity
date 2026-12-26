//! Integration tests for the `execute` command (issue #523). They run the zkVM
//! executor, so they need the RISC Zero toolchain (`rzup install`).

use std::path::Path;
use std::process::Command;

use serde_json::{json, Value};
use verity_prover_core::canonical::{canonical_output_json, output_hash};
use verity_prover_core::journal::{decode_journal, encode_journal};
use verity_prover_core::sha256;
use verity_prover_core::valuation::{parse_input, value, MAX_INPUT_BYTES, MAX_TRADES};

/// 200 trades close to the NAV.
const CALM_MARKET: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/tests/fixtures/calm_market.json"
);

fn execute(input: &Path) -> Value {
    let out = Command::new(env!("CARGO_BIN_EXE_verity-prover"))
        .arg("execute")
        .arg("--input")
        .arg(input)
        .output()
        .expect("run execute");
    assert!(
        out.status.success(),
        "execute failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    serde_json::from_slice(&out.stdout).expect("execute must print JSON")
}

fn execute_bytes(bytes: &[u8]) -> Value {
    let file = tempfile::NamedTempFile::new().unwrap();
    std::fs::write(file.path(), bytes).unwrap();
    execute(file.path())
}

#[test]
fn guest_output_matches_the_native_valuation() {
    let bytes = std::fs::read(CALM_MARKET).unwrap();
    let native = value(&parse_input(&bytes).unwrap());

    let printed = execute(Path::new(CALM_MARKET));
    println!("cycles for a 200-trade input: {}", printed["cycles"]);

    let journal = hex::decode(printed["journal"].as_str().unwrap()).unwrap();
    let journal = decode_journal(&journal).unwrap();
    assert_eq!(journal.input_hash, sha256(&bytes));
    assert_eq!(journal.output_hash, output_hash(&native));

    assert_eq!(printed["input_hash"], hex::encode(sha256(&bytes)));
    assert_eq!(printed["output_hash"], hex::encode(output_hash(&native)));
    assert_eq!(printed["output"], canonical_output_json(&native));
}

/// The input is hashed as received: a trailing newline changes `input_hash` but
/// not the valuation.
#[test]
fn guest_hashes_the_raw_bytes() {
    let mut bytes = std::fs::read(CALM_MARKET).unwrap();
    let native = value(&parse_input(&bytes).unwrap());
    bytes.push(b'\n');

    let printed = execute_bytes(&bytes);
    let expected = encode_journal(sha256(&bytes), output_hash(&native));
    assert_eq!(printed["journal"], hex::encode(expected));
}

/// The calm market with the value at a JSON pointer replaced.
fn with(pointer: &str, new: Value) -> Vec<u8> {
    let mut input: Value = serde_json::from_slice(&std::fs::read(CALM_MARKET).unwrap()).unwrap();
    *input.pointer_mut(pointer).unwrap() = new;
    input.to_string().into_bytes()
}

/// Every malformed input still yields a provable journal: the true input hash and
/// an all-zero output hash (issue #524).
#[test]
fn guest_commits_no_output_for_malformed_input() {
    let trade = json!({ "price": "1", "volume": "1", "ts": 1 });
    let mut unknown_field = trade.clone();
    unknown_field["extra"] = json!(1);
    let mut oversize = std::fs::read(CALM_MARKET).unwrap();
    oversize.resize(MAX_INPUT_BYTES + 1, b' ');

    for (name, input, reason) in [
        ("empty", vec![], "not valid JSON"),
        ("invalid JSON", b"not json".to_vec(), "not valid JSON"),
        ("invalid UTF-8", b"{\"\xff\":1}".to_vec(), "not valid JSON"),
        (
            "deep nesting",
            vec![b'['; MAX_INPUT_BYTES],
            "does not match",
        ),
        (
            "wrong schema",
            with("/schema", json!("v2")),
            "schema must be",
        ),
        (
            "unknown field",
            with("/trades/0", unknown_field),
            "unknown field",
        ),
        ("negative", with("/nav", json!("-1")), "nav must be"),
        (
            "21 digits",
            with("/nav", json!("1".repeat(21))),
            "nav must be",
        ),
        (
            "too many trades",
            with("/trades", json!(vec![trade; MAX_TRADES + 1])),
            "2001 trades",
        ),
        (
            "overflow",
            with("/trades/0/volume", json!("18446744073709551616")),
            "volume does not fit",
        ),
        ("oversize", oversize, "262145 bytes"),
    ] {
        let printed = execute_bytes(&input);
        let journal = encode_journal(sha256(&input), [0; 32]);
        assert_eq!(printed["journal"], hex::encode(journal), "{name}");
        assert_eq!(printed["input_hash"], hex::encode(sha256(&input)), "{name}");
        assert_eq!(printed["output_hash"], "0".repeat(64), "{name}");
        assert!(printed["output"].is_null(), "{name}");
        let printed_reason = printed["no_output_reason"].as_str().unwrap();
        assert!(printed_reason.contains(reason), "{name}: {printed_reason}");
    }
}

/// Inputs built to be as expensive as the size cap allows. None may panic; the
/// cycle counts bound the worst-case proving time.
#[test]
fn guest_handles_the_most_expensive_inputs() {
    let max = u64::MAX.to_string();
    let trade = json!({ "price": max, "volume": max, "ts": 1_760_000_000u64 });
    let mut most_trades = with("/trades", json!(vec![trade; MAX_TRADES]));
    most_trades.resize(MAX_INPUT_BYTES, b' ');

    // Fills the cap with `unit` in place of the NAV.
    let fill = |open: &str, unit: &str, close: &str| {
        let text = String::from_utf8(with("/nav", json!("NAV"))).unwrap();
        let room = MAX_INPUT_BYTES - (text.len() - "\"NAV\"".len()) - open.len() - close.len();
        let filler = format!("{open}{}{close}", unit.repeat(room / unit.len()));
        text.replace("\"NAV\"", &filler).into_bytes()
    };
    // As `params`, a string is the wrong type and serde quotes it in the error.
    let quoted = |unit: &str| {
        let text = String::from_utf8(with("/params", json!("P"))).unwrap();
        let room = MAX_INPUT_BYTES - (text.len() - 1);
        text.replace("\"P\"", &format!("\"{}\"", unit.repeat(room / unit.len())))
            .into_bytes()
    };
    let small = r#"{"price":"1","volume":"1","ts":1},"#;
    let trades = String::from_utf8(with("/trades", json!("T"))).unwrap();
    let room = MAX_INPUT_BYTES - trades.len();
    let small_trades = trades.replace(
        "\"T\"",
        &format!(
            "[{}]",
            small.repeat(room / small.len()).trim_end_matches(',')
        ),
    );

    for (name, input, has_output) in [
        ("2000 trades, padded", most_trades, true),
        ("most trades that fit", small_trades.into_bytes(), false),
        ("long string", fill("\"", "1", "\""), false),
        ("escaped string", fill("\"", "\\u0001", "\""), false),
        ("long number", fill("", "1", ""), false),
        ("long fraction", fill("0.", "1", ""), false),
        ("quoted escapes", quoted("\\n"), false),
        ("quoted unicode", quoted("\u{e9}"), false),
        ("quoted unprintable", quoted("\u{7f}"), false),
    ] {
        assert!(input.len() <= MAX_INPUT_BYTES, "{name}: {}", input.len());
        assert!(
            input.len() > MAX_INPUT_BYTES - 64,
            "{name}: {}",
            input.len()
        );
        let printed = execute_bytes(&input);
        println!("cycles for {name}: {}", printed["cycles"]);
        assert_eq!(printed["output"].is_string(), has_output, "{name}");
    }
}
