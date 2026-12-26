import "../test/env-setup.js";
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { Asset, StrKey } from "@stellar/stellar-sdk";

const { env } = await import("../config/env.js");
const { readTokenInfo, resetTokenInfoCache, tokenReader } = await import("./token-info.js");

const native = Asset.native().contractId(env.NETWORK_PASSPHRASE);
const other = StrKey.encodeContract(Buffer.alloc(32, 7));
const down = async () => {
  throw new Error("RPC down");
};

beforeEach(() => resetTokenInfoCache());

test("a successful read is returned and cached", async () => {
  let reads = 0;
  tokenReader.read = async (_id, method) => {
    reads++;
    return method === "symbol" ? "USDC" : 7;
  };
  const expected = { contract_id: other, symbol: "USDC", decimals: 7 };
  assert.deepEqual(await readTokenInfo(other), expected);
  assert.deepEqual(await readTokenInfo(other), expected);
  assert.equal(reads, 2);
});

test("a failed read of the native SAC falls back to native", async (t) => {
  t.mock.method(console, "warn", () => {});
  tokenReader.read = down;
  assert.equal((await readTokenInfo(native)).symbol, "native");
});

test("a failed read of another asset never claims XLM and is retried", async (t) => {
  t.mock.method(console, "warn", () => {});
  tokenReader.read = down;
  assert.equal((await readTokenInfo(other)).symbol, "tokens");
  tokenReader.read = async (_id, method) => (method === "symbol" ? "USDC" : 7);
  assert.equal((await readTokenInfo(other)).symbol, "USDC");
});
