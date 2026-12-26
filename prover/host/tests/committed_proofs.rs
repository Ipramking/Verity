//! The proofs committed in `prover/proofs` are real and match their manifest,
//! fixtures and claims. Checking them needs neither Docker nor a prover.

use std::fs;
use std::path::PathBuf;

use base64::prelude::{Engine, BASE64_STANDARD};
use risc0_zkvm::sha::Digest;
use risc0_zkvm::Receipt;
use serde_json::Value;
use verity_prover_core::sha256;
use verity_prover_core::valuation::evaluate;

fn read(path: &str) -> Vec<u8> {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .join(path);
    fs::read(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display()))
}

fn json(path: &str) -> Value {
    serde_json::from_slice(&read(path)).unwrap()
}

#[test]
fn committed_proofs_verify() {
    let manifest = json("prover/proofs/MANIFEST.json");
    let claims = json("prover/fixtures/valuation/claims.json");
    let proofs = manifest["proofs"].as_object().unwrap();
    assert_eq!(proofs.len(), 2);

    for (name, entry) in proofs {
        let proof = json(entry["proof"].as_str().unwrap());
        assert_eq!(proof["dev_mode"], false, "{name}");
        for field in ["image_id", "input_hash", "output_hash", "risc0_version"] {
            assert_eq!(proof[field], entry[field], "{name} {field}");
        }

        let receipt = BASE64_STANDARD
            .decode(proof["receipt"].as_str().unwrap())
            .unwrap();
        let receipt: Receipt = bincode::deserialize(&receipt).unwrap();
        let image_id: [u8; 32] = hex::decode(proof["image_id"].as_str().unwrap())
            .unwrap()
            .try_into()
            .unwrap();
        receipt.verify(Digest::from(image_id)).unwrap();
        let seal = &receipt.inner.groth16().unwrap().seal;
        assert_eq!(proof["seal"], hex::encode(seal), "{name}");
        assert_eq!(proof["journal"], hex::encode(&receipt.journal.bytes));

        // Today's valuation still gives the proven output for the fixture.
        let input = read(entry["fixture"].as_str().unwrap());
        assert_eq!(entry["fixture_sha256"], hex::encode(sha256(&input)));
        assert_eq!(receipt.journal.bytes, evaluate(&input).0, "{name}");

        let output = entry["output"].as_str().unwrap();
        assert_eq!(entry["output_hash"], hex::encode(sha256(output.as_bytes())));
        assert_eq!(claims[name]["honest"]["output_hash"], entry["output_hash"]);
        assert_ne!(
            claims[name]["inflated"]["output_hash"],
            entry["output_hash"]
        );
    }
}
