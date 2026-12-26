import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseProofStatus } from "./proof.ts";

const row = {
  id: "p1",
  submission_id: "s1",
  proof_system: "risc0-groth16",
  verifier_contract: "CVERIFIER",
  proof_blob_ref: null,
  verified_onchain: true,
  tx_hash: "abc",
  cost: "1200",
  proving_time_ms: 93000,
  created_at: "2026-01-01T00:00:00.000Z",
};

describe("parseProofStatus", () => {
  it("reads the no-proof object", () => {
    assert.deepEqual(parseProofStatus({ available: false, phase: 1, reason: "Phase 1" }), {
      kind: "none",
      reason: "Phase 1",
    });
  });

  it("reads a stored row", () => {
    const parsed = parseProofStatus(row);
    assert.equal(parsed.kind, "recorded");
    assert.equal(parsed.verified_onchain, true);
    assert.equal(parsed.verifier_contract, "CVERIFIER");
  });

  it("keeps a null verified_onchain as not verified", () => {
    const parsed = parseProofStatus({ ...row, verified_onchain: null });
    assert.equal(parsed.kind, "recorded");
    assert.equal(parsed.verified_onchain, null);
  });

  it("does not guess at anything else", () => {
    for (const bad of [null, "ok", 3, [], {}, { available: true }, { ...row, verified_onchain: "yes" }]) {
      assert.deepEqual(parseProofStatus(bad), { kind: "unknown" });
    }
  });
});
