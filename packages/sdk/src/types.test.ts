import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { ResolutionMethod } from "./index.js";

/** Exhaustive over ResolutionMethod: a new value fails `pnpm typecheck` here. */
function describeMethod(m: ResolutionMethod): string {
  switch (m) {
    case "reexecution_consensus":
      return "replayed to quorum";
    case "window_elapsed":
      return "not replayed to quorum";
    case "zk_proof":
      return "proof";
    default: {
      const unreachable: never = m;
      return unreachable;
    }
  }
}

describe("ResolutionMethod", () => {
  it("covers the three values the API returns", () => {
    assert.equal(describeMethod("reexecution_consensus"), "replayed to quorum");
    assert.equal(describeMethod("window_elapsed"), "not replayed to quorum");
    assert.equal(describeMethod("zk_proof"), "proof");
  });

  it("rejects a typo at compile time", () => {
    // @ts-expect-error "consensus" is not a ResolutionMethod. If it ever
    // became one, this directive would fail `pnpm --filter @verity/sdk typecheck`.
    const typo: ResolutionMethod = "consensus";
    assert.equal(typeof typo, "string");
  });
});
