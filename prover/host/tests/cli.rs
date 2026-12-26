use std::process::Command;

fn prover(args: &[&str]) -> std::process::Output {
    Command::new(env!("CARGO_BIN_EXE_verity-prover"))
        .args(args)
        .env("RISC0_DEV_MODE", "0")
        .output()
        .expect("running verity-prover")
}

#[test]
fn exit_codes_tell_usage_from_failure() {
    let missing = prover(&["execute", "--input", "/nonexistent/verity-input"]);
    assert_eq!(missing.status.code(), Some(1));
    assert_eq!(String::from_utf8_lossy(&missing.stderr).lines().count(), 1);
    assert_eq!(prover(&["execute", "--bogus"]).status.code(), Some(64));
}
