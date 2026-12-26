import assert from "node:assert/strict";
import { test } from "node:test";
import Fastify from "fastify";
import { taxonomyRoutes } from "./routes.js";

test("GET /v1/taxonomy says how a dispute over each task type can be settled", async () => {
  const app = Fastify();
  await app.register(taxonomyRoutes);
  const res = await app.inject({ method: "GET", url: "/v1/taxonomy" });
  await app.close();

  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.version, 2);
  assert.deepEqual(
    body.task_types.map((t: any) => [t.type, t.dispute_resolution]),
    [
      ["deterministic", ["reexecution_consensus", "zk_proof"]],
      ["retrieval", ["reexecution_consensus"]],
      ["unverifiable", []],
    ]
  );
  assert.deepEqual(
    body.task_types.map((t: any) => "dispute_resolution_note" in t),
    [true, false, false]
  );
  const note = body.task_types[0].dispute_resolution_note;
  assert.match(note, /only when the agent committed a RISC Zero image_id/);
  assert.match(note, /not whether the input data was genuine/);
  for (const t of body.task_types) assert.ok(t.verification_method && t.description);
});
