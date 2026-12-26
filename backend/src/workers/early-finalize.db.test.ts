import "../test/env-setup.js";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { dbTests, reset, setupTestDb, teardownTestDb } from "../test/db-harness.js";
import { insertMarketplace, insertReexecutor, insertSubmission } from "../test/db-fixtures.js";
import { db } from "../db.js";
import { env } from "../config/env.js";
import { server } from "../chain/rpc.js";
import { indexerChain, pollOnce, waitForInFlightFinalizes } from "./indexer.js";

before(async () => {
  if (!dbTests.skip) await setupTestDb();
});
after(async () => {
  if (!dbTests.skip) await teardownTestDb();
});

const symbol = (v: string) => nativeToScVal(v, { type: "symbol" });
const u64 = (v: bigint) => nativeToScVal(v, { type: "u64" });

/** A replay_attested event as getEvents returns it. */
function vote(index: number, chainSubmissionId: bigint, reexecutor: string) {
  const entry = (key: string, val: xdr.ScVal) => new xdr.ScMapEntry({ key: symbol(key), val });
  return {
    id: `${String((100n + BigInt(index)) << 32n)}-0`,
    ledger: 100 + index,
    ledgerClosedAt: "2026-11-22T10:00:00Z",
    txHash: `vote_tx_${index}`,
    topic: [symbol("replay_attested"), u64(chainSubmissionId)],
    value: xdr.ScVal.scvMap([
      entry("matched", nativeToScVal(true)),
      entry("output_hash", nativeToScVal(Buffer.alloc(32, index))),
      entry("reexecutor", nativeToScVal(reexecutor)),
    ]),
  };
}

test("a finalize that hangs does not stop later events being processed", { ...dbTests, timeout: 120_000 }, async () => {
  await reset();
  const marketplaceId = await insertMarketplace();
  const first = await insertSubmission(marketplaceId, { chain_submission_id: "1" });
  const second = await insertSubmission(marketplaceId, { chain_submission_id: "2" });
  const rex = await insertReexecutor();
  await db
    .insertInto("chain_cursor")
    .values({ contract_id: env.ESCROW_GATE_CONTRACT_ID, last_ledger: 99 })
    .execute();

  // Submission 1 has its consensus on-chain; submission 2 does not.
  indexerChain.readSubmission = async (id) =>
    ({
      finalized: false,
      match_votes: id === "1" ? 2 : 1,
      mismatch_votes: 0,
      cfg_quorum_min_reexecutors: 2,
      cfg_quorum_supermajority_bps: 6700,
      bonded_weight_matched: 10n,
      bonded_weight_mismatched: 0n,
      resolution_method: { tag: "ReexecutionConsensus" },
    }) as any;
  let finishFinalize!: () => void;
  const hung = new Promise<void>((resolve) => (finishFinalize = resolve));
  const finalized: string[] = [];
  indexerChain.finalizeOnChain = async (id) => {
    finalized.push(id);
    await hung;
    return { status: "verified", txHash: "finalize_tx", feeStroops: 627181n };
  };
  const events = [vote(1, 1n, rex.stellar_account), vote(2, 2n, rex.stellar_account)];
  server.getEvents = (async () => ({ events, cursor: events[1].id, latestLedger: 200 })) as any;

  // Would never resolve if the handler awaited the finalize.
  assert.equal(await pollOnce(), 2);

  const votes = await db.selectFrom("replay").select("submission_id").execute();
  assert.deepEqual(votes.map((v) => v.submission_id).sort(), [first.id, second.id].sort());
  const cursor = await db.selectFrom("chain_cursor").selectAll().executeTakeFirstOrThrow();
  assert.equal(cursor.last_paging_token, events[1].id);

  // Shutdown reports what is still running instead of waiting for ever.
  assert.deepEqual(await waitForInFlightFinalizes(5_000), [first.id]);
  assert.deepEqual(finalized, ["1"]);

  finishFinalize();
  assert.deepEqual(await waitForInFlightFinalizes(60_000), []);
  const row = await db
    .selectFrom("submission")
    .select(["status", "finalize_fee_stroops"])
    .where("id", "=", first.id)
    .executeTakeFirstOrThrow();
  assert.deepEqual(row, { status: "verified", finalize_fee_stroops: "627181" });
});
