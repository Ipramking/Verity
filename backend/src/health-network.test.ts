import assert from "node:assert/strict";
import test, { after, type TestContext } from "node:test";
import { Keypair, Networks, StrKey } from "@stellar/stellar-sdk";
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from "kysely";
import type { Database } from "@verity/db";

// /health against a stubbed RPC and database: only the network check varies.
Object.assign(process.env, {
  SOROBAN_RPC_URL: "https://soroban-testnet.stellar.org", // never contacted
  NETWORK_PASSPHRASE: Networks.TESTNET,
  ESCROW_GATE_CONTRACT_ID: StrKey.encodeContract(Buffer.alloc(32)),
  ZK_VERIFIER_REGISTRY_CONTRACT_ID: StrKey.encodeContract(Buffer.alloc(32)),
  BOND_ASSET_CONTRACT_ID: StrKey.encodeContract(Buffer.alloc(32)),
  DATABASE_URL: "postgres://unused:unused@127.0.0.1:1/unused",
  KEEPER_SECRET_KEY: Keypair.random().secret(),
  JWT_SECRET: "j".repeat(32),
  WEB_AUTH_DOMAIN: "localhost:3001",
  HOME_DOMAIN: "localhost",
  RUN_WORKERS: "false",
});

const { buildApp } = await import("./app.js");
const { server } = await import("./chain/rpc.js");
const { db } = await import("./db.js");

after(() => db.destroy());

/** Answers every query with no rows. */
const emptyDb = new Kysely<Database>({
  dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (database) => new PostgresIntrospector(database),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  },
});

async function health(t: TestContext, getNetwork: () => Promise<{ passphrase: string }>) {
  t.mock.method(server, "getAccountEntry", async () => ({ balance: 0n }) as any);
  t.mock.method(db, "getExecutor", () => emptyDb.getExecutor());
  t.mock.method(db, "selectFrom", emptyDb.selectFrom.bind(emptyDb));
  t.mock.method(server, "getLatestLedger", async () => ({ sequence: 100 }));
  t.mock.method(server, "getNetwork", getNetwork);
  // A new app each time: readiness is cached per app.
  const app = await buildApp();
  const res = await app.inject({ method: "GET", url: "/health" });
  await app.close();
  return { status: res.statusCode, checks: res.json().checks };
}

test("/health is 200 with checks.network true on the configured network", async (t) => {
  const { status, checks } = await health(t, async () => ({ passphrase: Networks.TESTNET }));
  assert.equal(status, 200);
  assert.equal(checks.network, true);
});

test("/health is 503 with checks.network false when the RPC serves another network", async (t) => {
  const { status, checks } = await health(t, async () => ({ passphrase: Networks.FUTURENET }));
  assert.equal(status, 503);
  assert.equal(checks.network, false);
  assert.equal(checks.rpc, true);
  assert.equal(checks.database, true);
});

test("/health is 503 with checks.network false when the RPC cannot say which network it serves", async (t) => {
  const { status, checks } = await health(t, async () => {
    throw new Error("unreachable");
  });
  assert.equal(status, 503);
  assert.equal(checks.network, false);
});

test("/health reports the keeper balance and online re-executors, null when unknown", async (t) => {
  t.mock.method(db, "getExecutor", () => emptyDb.getExecutor());
  t.mock.method(server, "getLatestLedger", async () => ({ sequence: 100 }));
  t.mock.method(server, "getNetwork", async () => ({ passphrase: Networks.TESTNET }));
  const balance = t.mock.method(server, "getAccountEntry", async () => ({ balance: 1234567n }) as any);
  t.mock.method(db, "selectFrom", ((table: string) => {
    const query: any = {
      select: () => query,
      where: () => query,
      executeTakeFirst: async () =>
        table === "reexecutor" ? { online: "3" } : table === "submission" ? { at: new Date(0) } : undefined,
    };
    return query;
  }) as any);

  const app = await buildApp();
  const body = (await app.inject({ method: "GET", url: "/health" })).json();
  await app.close();
  assert.equal(body.keeper_balance_stroops, "1234567");
  assert.equal(body.reexecutors_online, 3);
  assert.equal(body.last_finalized_at, "1970-01-01T00:00:00.000Z");

  balance.mock.mockImplementation(async () => {
    throw new Error("unreachable");
  });
  const again = await buildApp();
  const res = await again.inject({ method: "GET", url: "/health" });
  await again.close();
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().keeper_balance_stroops, null);
});
