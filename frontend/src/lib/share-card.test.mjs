import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { siteUrl, verdictSentence } from "./share-card.ts";
import { describeVerdict } from "./verdict.ts";

describe("siteUrl", () => {
  it("accepts an http(s) address", () => {
    assert.equal(siteUrl(" https://verity.example ")?.href, "https://verity.example/");
    assert.equal(siteUrl("http://localhost:3000")?.href, "http://localhost:3000/");
  });

  it("is undefined when unset or unusable", () => {
    for (const value of ["", "  ", "verity.example", "ftp://verity.example", "javascript:alert(1)"]) {
      assert.equal(siteUrl(value), undefined, value);
    }
  });
});

describe("verdictSentence", () => {
  it("never shows a default verdict as a plain Verified", () => {
    assert.equal(
      verdictSentence(describeVerdict("verified", "window_elapsed", false)),
      "Verified by default: Unchallenged when its window closed. Not replayed to quorum."
    );
  });

  it("says how a consensus verdict was reached", () => {
    assert.equal(
      verdictSentence(describeVerdict("slashed", "reexecution_consensus", true)),
      "Slashed: Bonded re-execution consensus, not a cryptographic proof."
    );
  });
});
