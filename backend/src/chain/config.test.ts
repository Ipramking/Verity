import "../test/env-setup.js";
import assert from "node:assert/strict";
import test from "node:test";

const { gateConfigSource, getGateConfig } = await import("./config.js");
const { handleEvent } = await import("../workers/indexer.js");

test("the config is cached until the indexer sees config_updated", async () => {
  let fetches = 0;
  gateConfigSource.fetch = async () => ({ min_stake_floor: BigInt(++fetches) }) as any;

  assert.equal((await getGateConfig()).min_stake_floor, 1n);
  assert.equal((await getGateConfig()).min_stake_floor, 1n);

  await handleEvent(["config_updated"], {}, 1, "tx", new Date());

  assert.equal((await getGateConfig()).min_stake_floor, 2n);
  assert.equal((await getGateConfig()).min_stake_floor, 2n);
  assert.equal(fetches, 2);
});
