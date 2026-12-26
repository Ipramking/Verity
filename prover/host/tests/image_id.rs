//! Tests for the `verity-prover image-id` subcommand (issue #518).

use std::process::Command;

fn prover(args: &[&str]) -> std::process::Output {
    Command::new(env!("CARGO_BIN_EXE_verity-prover"))
        .args(args)
        .output()
        .expect("running verity-prover")
}

#[test]
fn image_id_is_sixty_four_lowercase_hex_on_one_line() {
    let out = prover(&["image-id"]);
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let stdout = String::from_utf8(out.stdout).unwrap();
    let lines: Vec<&str> = stdout.lines().collect();
    assert_eq!(lines.len(), 1, "expected one line, got {stdout:?}");

    let id = lines[0];
    assert_eq!(id.len(), 64, "image id was {} chars: {id}", id.len());
    assert!(
        id.chars()
            .all(|c| c.is_ascii_digit() || ('a'..='f').contains(&c)),
        "image id is not lowercase hex: {id}"
    );
}

/// The byte order in `prover/JOURNAL.md`: words in order, each little-endian. The
/// on-chain verifier takes these bytes as they are, so any other order would make
/// it refuse every proof.
#[test]
fn image_id_is_the_words_in_order_each_little_endian() {
    let bytes: Vec<u8> = verity_prover_methods::VALUATION_ID
        .iter()
        .flat_map(|word| word.to_le_bytes())
        .collect();
    let printed = String::from_utf8(prover(&["image-id"]).stdout).unwrap();
    assert_eq!(printed.trim_end(), hex::encode(bytes));
}

#[test]
fn image_id_is_deterministic() {
    assert_eq!(prover(&["image-id"]).stdout, prover(&["image-id"]).stdout);
}

#[test]
fn image_id_matches_the_one_execute_reports() {
    let input = std::env::temp_dir().join(format!("verity-image-id-{}.json", std::process::id()));
    std::fs::copy(
        concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/calm_market.json"),
        &input,
    )
    .unwrap();
    let out = prover(&["execute", "--input", input.to_str().unwrap()]);
    std::fs::remove_file(&input).unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let report: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    let id = String::from_utf8(prover(&["image-id"]).stdout).unwrap();
    assert_eq!(report["image_id"], id.trim_end());
}
