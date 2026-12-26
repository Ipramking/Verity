import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { canonicalHash, type AttestationPayload } from "@verity/sdk";
import { analyze, FUNCTION_SOURCE, parseInput } from "./analyze.js";
import { mismatches, paid, toStroops } from "./verify.js";

test("the source the re-executors run computes what the seller computes", () => {
  for (const text of ["", "  one ", "a longer sentence with  uneven   spacing"]) {
    const replayed = runInNewContext(`(function(input){${FUNCTION_SOURCE}})(input)`, { input: { text } });
    assert.equal(canonicalHash(replayed), canonicalHash(analyze({ text })), text);
  }
});

test("a bad request is refused before payment", () => {
  assert.equal(parseInput("not json"), null);
  assert.equal(parseInput('{"text": 1}'), null);
  assert.equal(parseInput(JSON.stringify({ text: "x".repeat(2001) })), null);
  assert.deepEqual(parseInput('{"text":"hi","extra":true}'), { text: "hi" });
});

test("only the buyer's exact payment counts", () => {
  const change = { type: "transfer", asset_code: "USDC", asset_issuer: "I", from: "B", to: "S", amount: "0.1000000" };
  const payment = { from: "B", to: "S", amount: 1_000_000n, assetCode: "USDC", assetIssuer: "I" };
  assert.equal(toStroops("0.1000000"), 1_000_000n);
  assert.equal(paid([change], payment), true);
  for (const other of [{ from: "X" }, { to: "X" }, { amount: "0.0100000" }, { asset_issuer: "X" }]) {
    assert.equal(paid([{ ...change, ...other }], payment), false, JSON.stringify(other));
  }
});

test("a verdict about anything but the purchase is reported", () => {
  const input = { text: "hello there" };
  const response = analyze(input);
  const expected = { paymentHash: "ab".repeat(32), seller: "S", input, response };
  const attestation = {
    subject: { escrow_ref: expected.paymentHash, agent_stellar_account: "S" },
    claim: { verdict: "verified" },
  } as AttestationPayload;
  const submission = {
    status: "verified",
    input_hash: canonicalHash(input),
    claimed_output_hash: canonicalHash(response),
    function_hash: createHash("sha256").update(FUNCTION_SOURCE).digest("hex"),
  };
  assert.deepEqual(mismatches(attestation, submission, expected), []);
  for (const key of ["input_hash", "claimed_output_hash", "function_hash"]) {
    assert.equal(mismatches(attestation, { ...submission, [key]: "0".repeat(64) }, expected).length, 1, key);
  }
  assert.equal(mismatches(attestation, submission, { ...expected, paymentHash: "cd".repeat(32) }).length, 1);
  assert.equal(mismatches(attestation, submission, { ...expected, seller: "T" }).length, 1);
});
