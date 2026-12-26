import "./env-setup.js";
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { db } from "../db.js";
import { insertMarketplace, insertSubmission } from "./db-fixtures.js";
import { dbTests, reset, setupTestDb, teardownTestDb, testMigrator } from "./db-harness.js";

const GATE_V1 = "CV1";
const GATE_V2 = "CV2";
const IMAGE_ID = "ab".repeat(32);
const BEFORE = "0012_assignment_entropy";
const MIGRATION = "0013_proof_settled_disputes";

describe("0013_proof_settled_disputes", dbTests, () => {
  let marketplaceId: string;
  before(setupTestDb);
  after(teardownTestDb);
  beforeEach(async () => {
    const { error } = await testMigrator().migrateToLatest();
    assert.equal(error, undefined);
    await reset();
    marketplaceId = await insertMarketplace();
  });

  const insertCursor = (contract_id: string) =>
    db.insertInto("chain_cursor").values({ contract_id, last_ledger: 1 }).execute();
  const gateOf = (id: string) =>
    db.selectFrom("submission").select("gate_contract_id").where("id", "=", id).executeTakeFirstOrThrow();

  it("gives v1 rows the gate named by the cursor and leaves drafts without one", async () => {
    assert.equal((await testMigrator().migrateTo(BEFORE)).error, undefined);
    await insertCursor(GATE_V1);
    const onChain = await insertSubmission(marketplaceId, { chain_submission_id: "0" });
    const draft = await insertSubmission(marketplaceId);

    assert.equal((await testMigrator().migrateTo(MIGRATION)).error, undefined);

    assert.equal((await gateOf(onChain.id)).gate_contract_id, GATE_V1);
    assert.equal((await gateOf(draft.id)).gate_contract_id, null);
  });

  it("migrates drafts with no cursor, and refuses on-chain rows without exactly one", async () => {
    assert.equal((await testMigrator().migrateTo(BEFORE)).error, undefined);
    await insertSubmission(marketplaceId);
    assert.equal((await testMigrator().migrateTo(MIGRATION)).error, undefined);
    assert.equal((await testMigrator().migrateTo(BEFORE)).error, undefined);

    await insertSubmission(marketplaceId, { chain_submission_id: "0" });
    assert.match(String((await testMigrator().migrateTo(MIGRATION)).error), /chain_cursor has 0 rows, expected 1/);
    await insertCursor(GATE_V1);
    await insertCursor(GATE_V2);
    assert.match(String((await testMigrator().migrateTo(MIGRATION)).error), /chain_cursor has 2 rows, expected 1/);
    await db.deleteFrom("chain_cursor").where("contract_id", "=", GATE_V2).execute();
  });

  it("keeps chain ids unique per gate, and among rows with no gate yet", async () => {
    const insert = (gate_contract_id: string | null) =>
      insertSubmission(marketplaceId, { gate_contract_id, chain_submission_id: "0" });
    for (const gate of [GATE_V1, GATE_V2, null]) {
      await insert(gate);
      await assert.rejects(insert(gate), /submission_gate_chain_id_uq/);
    }
  });

  it("refuses a malformed image_id", async () => {
    const { image_id } = await insertSubmission(marketplaceId, { image_id: IMAGE_ID });
    assert.equal(image_id, IMAGE_ID);
    for (const bad of ["", IMAGE_ID.slice(1), IMAGE_ID.toUpperCase(), `0x${IMAGE_ID}`, `${IMAGE_ID}\n`]) {
      await assert.rejects(insertSubmission(marketplaceId, { image_id: bad }), /submission_image_id_check/);
    }
  });

  it("holds one proof per submission, with a known status", async () => {
    const { id: submission_id } = await insertSubmission(marketplaceId);
    const insert = (status: "verified") => db.insertInto("zk_proof").values({ submission_id, status }).execute();
    await assert.rejects(insert("unheard-of" as "verified"), /zk_proof_status_check/);
    await insert("verified");
    await assert.rejects(insert("verified"), /zk_proof_submission_uq/);
  });
});
