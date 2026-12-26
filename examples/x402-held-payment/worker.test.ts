import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { handleVerdict, type Deps, type SignedDelivery } from "./worker.ts";

const secret = "test-secret";

function signed(event: string, ageS = 0): SignedDelivery {
  const body = JSON.stringify({ event, data: { chain_submission_id: "7" } });
  const timestamp = String(Math.floor(Date.now() / 1000) - ageS);
  const signature = createHmac("sha256", secret).update(`${timestamp}.d1.${body}`).digest("hex");
  return { timestamp, deliveryId: "d1", signature, body };
}

function recorder() {
  const calls: [bigint, string][] = [];
  const deps: Deps = {
    secret,
    escrowFor: async () => 3n,
    release: async (escrowId, id) => void calls.push([escrowId, id]),
  };
  return { calls, deps };
}

test("releases after a settling verdict", async () => {
  for (const event of ["submission.verified", "submission.slashed"]) {
    const { calls, deps } = recorder();
    assert.equal(await handleVerdict(deps, signed(event)), 200);
    assert.deepEqual(calls, [[3n, "7"]]);
  }
});

test("does not release while disputed", async () => {
  const { calls, deps } = recorder();
  assert.equal(await handleVerdict(deps, signed("submission.disputed")), 204);
  assert.equal(calls.length, 0);
});

test("refuses a forged, altered or old delivery", async () => {
  const good = signed("submission.verified");
  for (const bad of [
    { ...good, signature: "00".repeat(32) },
    { ...good, deliveryId: "d2" },
    { ...good, body: good.body.replace('"7"', '"8"') },
    signed("submission.verified", 3600),
  ]) {
    const { calls, deps } = recorder();
    assert.equal(await handleVerdict(deps, bad), 401);
    assert.equal(calls.length, 0);
  }
});
