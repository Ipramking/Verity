import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { describeChallenge } from "./challenge-outcome.ts";

const RESOLUTIONS = ["upheld", "rejected", null];
const METHODS = ["reexecution_consensus", "zk_proof", "manual_review", "something_new", null, undefined];
const RESOLVED_AT = ["2026-01-02T03:04:05Z", null];

const texts = (o) => [o.label, o.note, o.detail];
const mentionsConsensus = (o) => texts(o).some((t) => /consensus/i.test(t));
const mentionsProof = (o) => texts(o).some((t) => /proof/i.test(t));

describe("describeChallenge combinations", () => {
  for (const resolution of RESOLUTIONS) {
    for (const resolution_method of METHODS) {
      for (const resolved_at of RESOLVED_AT) {
        it(`resolution=${resolution}, method=${resolution_method}, resolved_at=${resolved_at}`, () => {
          const o = describeChallenge({ resolution, resolution_method, resolved_at });
          for (const t of texts(o)) assert.ok(t, "label, note and detail are all set");

          if (resolution) {
            assert.equal(o.label, resolution === "upheld" ? "Upheld" : "Rejected");
            assert.equal(o.tone, resolution === "upheld" ? "slashed" : "verified");
            // A decided challenge credits only the method that decided it.
            if (resolution_method === "zk_proof") {
              assert.ok(!mentionsConsensus(o), "a proof-settled challenge never credits consensus");
              assert.ok(mentionsProof(o), "a proof-settled challenge says a proof decided it");
            } else {
              assert.ok(!mentionsProof(o), "only a proof-settled challenge mentions a proof");
            }
            if (resolution_method !== "reexecution_consensus" && resolution_method !== "zk_proof") {
              assert.equal(o.note, "Resolved on-chain", "an unknown method is not guessed");
              assert.ok(!mentionsConsensus(o), "an unknown method does not credit consensus");
            }
          } else if (resolved_at) {
            assert.deepEqual([o.label, o.tone], ["Expired", "expired"]);
            assert.ok(!mentionsConsensus(o) && !mentionsProof(o), "an expiry credits no method");
          } else {
            assert.deepEqual([o.label, o.tone], ["Open", "pending"]);
            // An open challenge names both ways it can be decided.
            assert.ok(mentionsConsensus(o) && mentionsProof(o));
          }
        });
      }
    }
  }
});

describe("describeChallenge wording", () => {
  it("keeps today's consensus wording", () => {
    const up = describeChallenge({ resolution: "upheld", resolution_method: "reexecution_consensus", resolved_at: "x" });
    assert.equal(up.note, "Re-execution consensus found the work wrong");
    assert.match(up.detail, /^Upheld by bonded re-execution consensus: the work was found wrong\./);
    const down = describeChallenge({ resolution: "rejected", resolution_method: "reexecution_consensus", resolved_at: "x" });
    assert.equal(down.note, "Re-execution consensus found the work right");
    assert.match(down.detail, /^Rejected by bonded re-execution consensus: the work was found right\./);
  });

  it("says what the proof showed", () => {
    const up = describeChallenge({ resolution: "upheld", resolution_method: "zk_proof", resolved_at: "x" });
    assert.match(up.detail, /^Upheld: a proof that the work was re-run was checked on-chain and showed a different output\./);
    const down = describeChallenge({ resolution: "rejected", resolution_method: "zk_proof", resolved_at: "x" });
    assert.match(down.detail, /^Rejected: the proof showed the claimed output\./);
  });

  it("does not claim the deployment accepts proofs", () => {
    const open = describeChallenge({ resolution: null, resolution_method: null, resolved_at: null });
    assert.match(open.detail, /where the gate accepts proofs/);
  });
});
