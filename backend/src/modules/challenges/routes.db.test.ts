import "../../test/env-setup.js";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import Fastify from "fastify";
import { ZodError } from "zod";
import { dbTests, setupTestDb, teardownTestDb } from "../../test/db-harness.js";
import { insertMarketplace, insertSubmission, newAccount } from "../../test/db-fixtures.js";
import { db } from "../../db.js";

const { challengesRoutes } = await import("./routes.js");

const app = Fastify();
app.setErrorHandler((err: unknown, _req, reply) => {
  if (err instanceof ZodError) {
    return reply.code(400).send({ error: err.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") });
  }
  reply.code(500).send({ error: String(err) });
});
app.register(challengesRoutes);

const rows = [
  { resolution: "upheld", resolution_method: "zk_proof" },
  { resolution: "upheld", resolution_method: "reexecution_consensus" },
  { resolution: "rejected", resolution_method: "reexecution_consensus" },
  { resolution: "expired", resolution_method: null },
  { resolution: null, resolution_method: null },
] as const;

before(async () => {
  if (dbTests.skip) return;
  await setupTestDb();
  const marketplaceId = await insertMarketplace();
  for (const row of rows) {
    const submission = await insertSubmission(marketplaceId);
    await db
      .insertInto("challenge")
      .values({
        submission_id: submission.id,
        challenger_account: newAccount(),
        challenger_bond: "100",
        resolved_at: row.resolution ? new Date() : null,
        ...row,
      })
      .execute();
  }
});
after(async () => {
  await app.close();
  if (!dbTests.skip) await teardownTestDb();
});

async function list(query: string) {
  const res = await app.inject({ url: `/v1/challenges${query}` });
  assert.equal(res.statusCode, 200, res.body);
  const body = res.json() as { resolution: string | null; resolution_method: string | null }[];
  assert.equal(res.headers["x-total-count"], String(body.length));
  return body;
}

test("filters by resolution and resolution method, and counts only the matches", dbTests, async () => {
  assert.equal((await list("")).length, rows.length);

  const upheld = await list("?resolution=upheld");
  assert.equal(upheld.length, 2);
  assert.ok(upheld.every((c) => c.resolution === "upheld"));

  assert.equal((await list("?resolution=rejected")).length, 1);
  assert.equal((await list("?resolution=expired")).length, 1);

  const proof = await list("?resolution_method=zk_proof");
  assert.deepEqual(proof.map((c) => c.resolution_method), ["zk_proof"]);

  assert.equal((await list("?resolution_method=manual_review")).length, 0);
  assert.equal((await list("?resolution=upheld&resolution_method=reexecution_consensus")).length, 1);

  const paged = await app.inject({ url: "/v1/challenges?resolution=upheld&limit=1" });
  assert.equal(paged.json().length, 1);
  assert.equal(paged.headers["x-total-count"], "2");
});

test("an unknown filter value is a 400 naming the field", async () => {
  for (const field of ["resolution", "resolution_method"]) {
    const res = await app.inject({ url: `/v1/challenges?${field}=nope` });
    assert.equal(res.statusCode, 400);
    assert.match(res.json().error, new RegExp(`^${field}:`));
  }
});
