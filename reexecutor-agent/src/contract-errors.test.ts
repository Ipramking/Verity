import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { contractErrorName } from "./contract-errors.js";

describe("contractErrorName", () => {
  it("names the codes the vote handler acts on", () => {
    const names = [20, 23, 27, 32].map((code) => contractErrorName(new Error(`HostError: Error(Contract, #${code})`)));
    assert.deepEqual(names, [
      "ReexecutorNotActive",
      "AlreadyAttested",
      "ReexecutorNotApproved",
      "ChallengeWindowClosed",
    ]);
  });

  it("returns undefined for an unknown code", () => {
    assert.equal(contractErrorName(new Error("Error(Contract, #9999)")), undefined);
  });

  it("returns undefined when the message has no code", () => {
    assert.equal(contractErrorName(new Error("fetch failed")), undefined);
  });
});
