import "../test/env-setup.js";
import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { dbTests, reset, setupTestDb, teardownTestDb } from "../test/db-harness.js";
import { insertMarketplace, insertReexecutor, insertSubmission, subscribe } from "../test/db-fixtures.js";
import { db } from "../db.js";
import { env } from "../config/env.js";
import { recordTerminalVerdict } from "../modules/submissions/verdict.js";
import type { EnqueuedWebhook } from "../modules/webhooks/dispatcher.js";
import {
  expireChallengesOnce,
  purgeDraftsOnce,
  resolveChallengesOnce,
  schedulerChain,
  settleOnce,
  sweepOnce,
} from "./scheduler.js";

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

test("recordTerminalVerdict from two concurrent callers dispatches one webhook", dbTests, async () => {
  const sub = await insertSubmission(marketplaceId);
  await subscribe(marketplaceId, ["submission.verified"]);
  const sent: string[] = [];
  const attemptDelivery = async ({ delivery }: EnqueuedWebhook) => {
    sent.push(delivery.event_type);
  };

  await Promise.all([
    recordTerminalVerdict(sub.id, "verified", "tx_1", undefined, { attemptDelivery }),
    recordTerminalVerdict(sub.id, "verified", "tx_2", undefined, { attemptDelivery }),
  ]);

  assert.deepEqual(sent, ["submission.verified"]);
  assert.equal((await db.selectFrom("webhook_delivery").select("id").execute()).length, 1);
});

test("settleOnce does not stamp settled_at before votes are indexed within the grace period", dbTests, async () => {
  const sub = await insertSubmission(marketplaceId, {
    chain_submission_id: "200",
    status: "verified",
    resolution_method: "reexecution_consensus",
    updated_at: new Date(),
  });
  const rex = await insertReexecutor();
  await db
    .insertInto("replay")
    .values({ submission_id: sub.id, reexecutor_id: rex.id, status: "confirmed_onchain", match: true })
    .execute();

  // The contract holds two votes; only one has been indexed.
  schedulerChain.readSubmission = async () => ({ match_votes: 2, mismatch_votes: 0 }) as any;
  const released: string[] = [];
  schedulerChain.releaseAttestationLockOnChain = async (_id, account) => {
    released.push(account);
    return { txHash: "release_tx", feeStroops: 1n };
  };

  assert.equal(await settleOnce(), 0);
  assert.equal(await settleOnce(), 0, "a second pass is no different");

  const row = await db.selectFrom("submission").select("settled_at").where("id", "=", sub.id).executeTakeFirstOrThrow();
  assert.equal(row.settled_at, null);
  assert.deepEqual(released, [], "no lock is released before every vote is in");
});

const CONSENSUS = { tag: "ReexecutionConsensus", values: undefined };

/** A finalized submission with one wrong-side and two winning votes indexed,
 * inserted so the wrong vote is NOT first in the table. */
async function finalizedWithVotes(chainId: string, winning: boolean, method = "reexecution_consensus") {
  const sub = await insertSubmission(marketplaceId, {
    chain_submission_id: chainId,
    status: winning ? "verified" : "slashed",
    resolution_method: method as any,
    updated_at: new Date(),
  });
  const winnerA = await insertReexecutor();
  const loser = await insertReexecutor();
  const winnerB = await insertReexecutor();
  for (const [rex, match] of [
    [winnerA, winning],
    [loser, !winning],
    [winnerB, winning],
  ] as const) {
    await db
      .insertInto("replay")
      .values({ submission_id: sub.id, reexecutor_id: rex.id, status: "confirmed_onchain", match })
      .execute();
  }
  return {
    sub,
    winners: [winnerA.stellar_account, winnerB.stellar_account],
    loser: loser.stellar_account,
  };
}

function chainRecord(verdict: "Verified" | "Slashed", methodTag = "ReexecutionConsensus") {
  return {
    finalized: true,
    verdict: { tag: verdict, values: undefined },
    resolution_method: methodTag === "ReexecutionConsensus" ? CONSENSUS : { tag: methodTag, values: undefined },
    match_votes: verdict === "Verified" ? 2 : 1,
    mismatch_votes: verdict === "Verified" ? 1 : 2,
  } as any;
}

test("settleOnce releases the wrong-side vote before the winners, then checks each winner's reward", dbTests, async () => {
  const { sub, winners, loser } = await finalizedWithVotes("300", true);
  schedulerChain.readSubmission = async () => chainRecord("Verified");
  const calls: string[] = [];
  schedulerChain.releaseAttestationLockOnChain = async (_id, account) => {
    calls.push(`release:${account}`);
    return { txHash: "release_tx", feeStroops: null };
  };
  schedulerChain.claimVoterRewardOnChain = async (_id, account) => {
    calls.push(`claim:${account}`);
    return account === winners[0] ? 40n : 0n;
  };

  assert.equal(await settleOnce(), 1);
  assert.equal(calls[0], `release:${loser}`, "the wrong vote is released (and slashed) first");
  assert.deepEqual(calls.slice(1, 3).sort(), winners.map((w) => `release:${w}`).sort());
  assert.deepEqual(calls.slice(3).sort(), winners.map((w) => `claim:${w}`).sort(), "only winners are checked, after every release");
  assert.ok(!calls.includes(`claim:${loser}`));
  const row = await db.selectFrom("submission").select("settled_at").where("id", "=", sub.id).executeTakeFirstOrThrow();
  assert.notEqual(row.settled_at, null);
});

test("settleOnce on a slashed consensus treats the mismatch voters as the winners", dbTests, async () => {
  const { winners, loser } = await finalizedWithVotes("301", false);
  schedulerChain.readSubmission = async () => chainRecord("Slashed");
  const calls: string[] = [];
  schedulerChain.releaseAttestationLockOnChain = async (_id, account) => {
    calls.push(`release:${account}`);
    return { txHash: "release_tx", feeStroops: null };
  };
  schedulerChain.claimVoterRewardOnChain = async (_id, account) => {
    calls.push(`claim:${account}`);
    return 0n;
  };

  assert.equal(await settleOnce(), 1);
  assert.equal(calls[0], `release:${loser}`);
  assert.deepEqual(calls.filter((c) => c.startsWith("claim:")).sort(), winners.map((w) => `claim:${w}`).sort());
});

test("settleOnce claims nothing for a window_elapsed verdict", dbTests, async () => {
  await finalizedWithVotes("302", true, "window_elapsed");
  schedulerChain.readSubmission = async () => chainRecord("Verified", "WindowElapsed");
  schedulerChain.releaseAttestationLockOnChain = async () => ({ txHash: "release_tx", feeStroops: null });
  let claims = 0;
  schedulerChain.claimVoterRewardOnChain = async () => {
    claims++;
    return 0n;
  };

  assert.equal(await settleOnce(), 1);
  assert.equal(claims, 0);
});

test("settleOnce retries a failed claim on the next tick and settles once it succeeds", dbTests, async () => {
  const { sub, winners } = await finalizedWithVotes("303", true);
  schedulerChain.readSubmission = async () => chainRecord("Verified");
  let releases = 0;
  schedulerChain.releaseAttestationLockOnChain = async () => {
    releases++;
    return { txHash: "release_tx", feeStroops: null };
  };
  let failNext = true;
  const claimed: string[] = [];
  schedulerChain.claimVoterRewardOnChain = async (_id, account) => {
    if (failNext && account === winners[1]) throw new Error("rpc down");
    claimed.push(account);
    return 0n;
  };

  const origError = console.error;
  console.error = () => {};
  try {
    assert.equal(await settleOnce(), 0, "a failed claim holds settlement for a retry");
  } finally {
    console.error = origError;
  }
  const held = await db.selectFrom("submission").select("settled_at").where("id", "=", sub.id).executeTakeFirstOrThrow();
  assert.equal(held.settled_at, null);
  assert.equal(releases, 3);

  failNext = false;
  assert.equal(await settleOnce(), 1);
  assert.equal(releases, 3, "released locks are not released again");
  assert.ok(claimed.includes(winners[1]), "the failed claim is retried");
});

test("settleOnce settles past the grace period even if a claim keeps failing", dbTests, async () => {
  const { sub } = await finalizedWithVotes("304", true);
  await db
    .updateTable("submission")
    .set({ updated_at: new Date(Date.now() - 3600 * 1000) })
    .where("id", "=", sub.id)
    .execute();
  schedulerChain.readSubmission = async () => chainRecord("Verified");
  schedulerChain.releaseAttestationLockOnChain = async () => ({ txHash: "release_tx", feeStroops: null });
  schedulerChain.claimVoterRewardOnChain = async () => {
    throw new Error("still failing");
  };

  const origError = console.error;
  const origWarn = console.warn;
  const warned: string[] = [];
  console.error = () => {};
  console.warn = (...args: any[]) => warned.push(args.join(" "));
  try {
    assert.equal(await settleOnce(), 1);
  } finally {
    console.error = origError;
    console.warn = origWarn;
  }
  assert.ok(warned.some((w) => w.includes("claim_voter_reward()")));
});

const HOUR_MS = 3_600_000;
/** On-chain consensus that `verified` was right, as far as the keeper reads it. */
const consensusRecord = async () =>
  ({
    finalized: false,
    match_votes: 2,
    mismatch_votes: 0,
    cfg_quorum_min_reexecutors: 2,
    cfg_quorum_supermajority_bps: 6700,
    bonded_weight_matched: 10n,
    bonded_weight_mismatched: 0n,
    resolution_method: { tag: "ReexecutionConsensus" },
  }) as any;
const finalizeRow = (id: string) =>
  db
    .selectFrom("submission")
    .select(["status", "finalize_tx_hash", "finalize_fee_stroops"])
    .where("id", "=", id)
    .executeTakeFirstOrThrow();

test("sweepOnce stores the finalize fee, and none when it could not be read", dbTests, async () => {
  const due = { status: "pending", challenge_window_s: 60, submitted_at: new Date(Date.now() - HOUR_MS) } as const;
  const paid = await insertSubmission(marketplaceId, { ...due, chain_submission_id: "1" });
  const unread = await insertSubmission(marketplaceId, { ...due, chain_submission_id: "2" });
  schedulerChain.readSubmission = consensusRecord;
  schedulerChain.finalizeOnChain = async (id) => ({
    status: "verified",
    txHash: `tx_${id}`,
    feeStroops: id === "1" ? 627181n : null,
  });

  assert.equal(await sweepOnce(), 2);

  assert.deepEqual(await finalizeRow(paid.id), {
    status: "verified",
    finalize_tx_hash: "tx_1",
    finalize_fee_stroops: "627181",
  });
  assert.deepEqual(await finalizeRow(unread.id), {
    status: "verified",
    finalize_tx_hash: "tx_2",
    finalize_fee_stroops: null,
  });
});

test("a finalize fee is not stored against somebody else's transaction", dbTests, async () => {
  const sub = await insertSubmission(marketplaceId, {
    status: "pending",
    challenge_window_s: 60,
    submitted_at: new Date(Date.now() - HOUR_MS),
    chain_submission_id: "1",
    finalize_tx_hash: "their_tx",
  });
  schedulerChain.readSubmission = consensusRecord;
  schedulerChain.finalizeOnChain = async () => ({ status: "verified", txHash: "our_tx", feeStroops: 5n });

  await sweepOnce();

  assert.deepEqual(await finalizeRow(sub.id), {
    status: "verified",
    finalize_tx_hash: "their_tx",
    finalize_fee_stroops: null,
  });
});

test("resolving and expiring a challenge store the fee paid", dbTests, async () => {
  const disputed = async (chain_submission_id: string) => {
    const sub = await insertSubmission(marketplaceId, {
      status: "disputed",
      challenge_window_s: 60,
      chain_submission_id,
    });
    await db
      .insertInto("challenge")
      .values({
        submission_id: sub.id,
        challenger_account: "GCHALLENGER",
        challenger_bond: "1",
        opened_at: new Date(Date.now() - HOUR_MS),
      })
      .execute();
    return sub.id;
  };
  schedulerChain.readSubmission = consensusRecord;
  schedulerChain.resolveChallengeOnChain = async () => ({ status: "slashed", txHash: "resolve_tx", feeStroops: 7n });
  schedulerChain.finalizeOnChain = async () => ({ status: "expired_unverified", txHash: "expire_tx", feeStroops: 8n });

  const resolved = await disputed("1");
  assert.equal(await resolveChallengesOnce(), 1);
  assert.equal((await finalizeRow(resolved)).finalize_fee_stroops, "7");

  await db.updateTable("challenge").set({ resolved_at: new Date() }).execute();
  const expired = await disputed("2");
  assert.equal(await expireChallengesOnce(), 1);
  assert.equal((await finalizeRow(expired)).finalize_fee_stroops, "8");
});

test("settleOnce stores the fee of each lock release", dbTests, async () => {
  const sub = await insertSubmission(marketplaceId, {
    chain_submission_id: "1",
    status: "verified",
    resolution_method: "reexecution_consensus",
  });
  const fees = new Map<string, bigint | null>();
  for (const fee of [51057n, null]) {
    const rex = await insertReexecutor();
    fees.set(rex.stellar_account, fee);
    await db
      .insertInto("replay")
      .values({ submission_id: sub.id, reexecutor_id: rex.id, status: "confirmed_onchain", match: true })
      .execute();
  }
  schedulerChain.readSubmission = async () => ({ match_votes: 2, mismatch_votes: 0 }) as any;
  schedulerChain.releaseAttestationLockOnChain = async (_id, account) => ({
    txHash: "release_tx",
    feeStroops: fees.get(account)!,
  });

  await settleOnce();

  const replays = await db.selectFrom("replay").select(["lock_released_at", "lock_release_fee_stroops"]).execute();
  assert.ok(replays.every((r) => r.lock_released_at), "a fee that could not be read does not hold up the release");
  assert.deepEqual(replays.map((r) => r.lock_release_fee_stroops).sort(), ["51057", null]);
});

test("purgeDraftsOnce keeps a recently updated draft and deletes an expired one", dbTests, async () => {
  const expiredAt = new Date(Date.now() - (env.DRAFT_TTL_S + 3600) * 1000);
  // Old when created, but retried a moment ago: the clock runs from updated_at.
  const recent = await insertSubmission(marketplaceId, { created_at: expiredAt, updated_at: new Date() });
  const expired = await insertSubmission(marketplaceId, { created_at: expiredAt, updated_at: expiredAt });

  assert.equal(await purgeDraftsOnce(), 1);
  assert.equal(await purgeDraftsOnce(), 0);

  const ids = (await db.selectFrom("submission").select("id").execute()).map((r) => r.id);
  assert.deepEqual(ids, [recent.id]);
  assert.ok(!ids.includes(expired.id));
});
