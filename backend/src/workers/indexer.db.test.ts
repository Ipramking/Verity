import "../test/env-setup.js";
import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { dbTests, reset, setupTestDb, snapshot, teardownTestDb } from "../test/db-harness.js";
import { insertMarketplace, insertReexecutor, insertSubmission, subscribe } from "../test/db-fixtures.js";
import { db } from "../db.js";
import { gateConfigSource } from "../chain/config.js";
import { ledgerSource } from "../chain/ledger.js";
import { handleEvent, indexerChain } from "./indexer.js";

const closedAt = new Date("2026-11-22T10:00:00Z");

// The chain as the handlers see it.
gateConfigSource.fetch = async () =>
  ({ quorum_min_reexecutors: 2, reexecutor_allowlist: false, min_stake_floor: 1000n }) as any;
indexerChain.readSubmission = async () =>
  ({
    escrow_value: 1000n,
    bond_amount: 100n,
    submitted_at: 1_700_000_000n,
    challenge_window_s: 300n,
    cfg_challenger_bond_min_bps: 500,
    finalized: false,
    match_votes: 0,
    mismatch_votes: 0,
    resolution_method: { tag: "Pending", values: undefined },
  }) as any;
ledgerSource.getLedgers = async ({ startLedger }: any) =>
  ({ ledgers: [{ sequence: startLedger, hash: `hash-of-${startLedger}` }] }) as any;
indexerChain.reexecutorInfo = async () => ({ active: true, approved: true, stake_amount: 4500n }) as any;
indexerChain.finalizeOnChain = async () => {
  throw new Error("no test here should reach finalize()");
};

before(async () => {
  if (!dbTests.skip) await setupTestDb();
});
after(async () => {
  if (!dbTests.skip) await teardownTestDb();
});

let marketplaceId: string;
beforeEach(async () => {
  if (dbTests.skip) return;
  await reset();
  marketplaceId = await insertMarketplace();
});

/** Handles the event, then handles it again and requires that nothing changed. */
async function handleTwice(topic: unknown[], value: unknown, txHash: string) {
  await handleEvent(topic, value, 100, txHash, closedAt);
  const once = await snapshot();
  await handleEvent(topic, value, 100, txHash, closedAt);
  assert.deepEqual(await snapshot(), once, `replaying ${String(topic[0])} changed the database`);
}

const count = async (table: "replay" | "challenge" | "slashing_event" | "webhook_delivery") =>
  (await db.selectFrom(table).select("id").execute()).length;

const submissionRow = (id: string) =>
  db.selectFrom("submission").selectAll().where("id", "=", id).executeTakeFirstOrThrow();

const adopted = (overrides: Record<string, unknown> = {}) =>
  insertSubmission(marketplaceId, { chain_submission_id: "1", ...overrides });

test("submission_created twice adopts the draft once and assigns one quorum", dbTests, async () => {
  const draft = await insertSubmission(marketplaceId, { chain_tx_hash: "submit_tx" });
  for (let i = 0; i < 4; i++) await insertReexecutor();

  await handleTwice(
    ["submission_created", 1n],
    { agent: draft.agent_id, escrow_ref: Buffer.alloc(32), escrow_value: 1000n, bond: 100n },
    "submit_tx"
  );

  assert.equal((await submissionRow(draft.id)).chain_submission_id, "1");
  assert.ok((await count("replay")) > 0, "replay jobs are assigned");
});

test("replay_attested twice records one vote", dbTests, async () => {
  const sub = await adopted();
  const rex = await insertReexecutor();

  await handleTwice(
    ["replay_attested", 1n],
    { reexecutor: rex.stellar_account, output_hash: Buffer.alloc(32, 1), matched: true },
    "vote_tx"
  );

  assert.equal(await count("replay"), 1);
  const vote = await db.selectFrom("replay").selectAll().where("submission_id", "=", sub.id).executeTakeFirstOrThrow();
  assert.equal(vote.status, "confirmed_onchain");
});

test("challenge_opened twice records one challenge and one set of webhook rows", dbTests, async () => {
  const sub = await adopted();
  await subscribe(marketplaceId, ["submission.disputed"]);

  await handleEvent(["challenge_opened", 1n], { challenger: "GCHALLENGER", bond: 500n }, 100, "chal_tx", closedAt);
  // The send happens in the background; let it settle before comparing rows.
  await waitFor(async () => {
    const rows = await db.selectFrom("webhook_delivery").select("status").execute();
    return rows.length === 1 && rows[0].status !== "pending";
  });
  await handleTwice(["challenge_opened", 1n], { challenger: "GCHALLENGER", bond: 500n }, "chal_tx");

  assert.equal(await count("challenge"), 1);
  assert.equal(await count("webhook_delivery"), 1);
  assert.equal((await submissionRow(sub.id)).status, "disputed");
});

test("finalized twice moves the submission to its verdict once", dbTests, async () => {
  const sub = await adopted();

  await handleTwice(["finalized", 1n], { verdict: { tag: "Verified", values: undefined } }, "finalize_tx");

  const row = await submissionRow(sub.id);
  assert.equal(row.status, "verified");
  assert.equal(row.finalize_tx_hash, "finalize_tx");
});

test("slashed twice increments slashed_count exactly once", dbTests, async () => {
  await adopted();
  const rex = await insertReexecutor();

  await handleTwice(["slashed", 1n], { reexecutor: rex.stellar_account, amount: 500n }, "slash_tx");

  assert.equal(await count("slashing_event"), 1);
  const row = await db.selectFrom("reexecutor").selectAll().where("id", "=", rex.id).executeTakeFirstOrThrow();
  assert.equal(row.slashed_count, 1);
});

test("the remaining event types are replay safe too", dbTests, async () => {
  await adopted();
  const account = "GDNEWREEXECUTOR";
  await handleTwice(["reexecutor_registered", account], { active: true, stake_amount: 5000n }, "stake_tx");
  await handleTwice(["reexecutor_stake_withdrawn", account], { new_stake: 10n, active: false }, "withdraw_tx");
  await handleTwice(["reexecutor_approval_changed", account], { approved: true }, "approve_tx");
  await handleTwice(["challenge_opened", 1n], { challenger: "GCHALLENGER", bond: 500n }, "chal_tx");
  await handleTwice(["challenge_expired", 1n], {}, "expire_tx");

  const challenge = await db.selectFrom("challenge").selectAll().executeTakeFirstOrThrow();
  assert.equal(challenge.resolution, "expired");
});

async function waitFor(done: () => Promise<boolean>, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error("timed out waiting for the database");
    await new Promise((r) => setTimeout(r, 20));
  }
}

test("the payouts of a challenged submission become one row each, once", dbTests, async () => {
  const sub = await adopted();
  const rex = await insertReexecutor();
  await handleEvent(["challenge_opened", 1n], { challenger: "GCHALLENGER", bond: 500n }, 100, "chal_tx", closedAt);

  await handleTwice(["bond_settled", 1n], { to_agent: 0n, to_challenger: 150n, to_treasury: 25n }, "finalize_tx");
  await handleTwice(
    ["slashed", 1n],
    { reexecutor: rex.stellar_account, amount: 500n, to_challenger: 300n, to_treasury: 200n },
    "slash_tx"
  );
  await handleTwice(["voter_rewarded", 1n], { reexecutor: rex.stellar_account, amount: 7n }, "reward_tx");

  const rows = await db
    .selectFrom("submission_payout")
    .select(["kind", "recipient", "amount"])
    .where("submission_id", "=", sub.id)
    .orderBy("kind")
    .execute();
  assert.deepEqual(
    rows.map((r) => [r.kind, r.recipient, String(r.amount)]),
    [
      ["bond_to_challenger", "GCHALLENGER", "150"],
      ["bond_to_treasury", null, "25"],
      ["slash_to_challenger", "GCHALLENGER", "300"],
      ["slash_to_treasury", null, "200"],
      ["voter_reward", rex.stellar_account, "7"],
    ]
  );
});
