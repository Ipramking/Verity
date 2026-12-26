import "../test/env-setup.js";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { Address, authorizeEntry, Keypair, StrKey, xdr, type Transaction } from "@stellar/stellar-sdk";

const webAuth = StrKey.encodeContract(Buffer.alloc(32, 1));
process.env.WEB_AUTH_CONTRACT_ID = webAuth;
const { dbTests, setupTestDb, teardownTestDb } = await import("../test/db-harness.js");

const { env } = await import("../config/env.js");
const database = await import("../db.js");
const { buildContractChallenge, verifyContractChallenge } = await import("./sep45.js");
const { issueJwt, verifyJwt } = await import("./sep10.js");

const account = StrKey.encodeContract(Buffer.alloc(32, 2));
const owner = Keypair.random();
type Entry = xdr.SorobanAuthorizationEntry;

const credentialsOf = (e: Entry) => (e.credentials as xdr.SorobanCredentialsAddress).address;
const addressOf = (e: Entry) => Address.fromScAddress(credentialsOf(e).address).toString();

/** Stands in for the network: the account accepts exactly the entry its owner's
 * key signs, and a successful call writes the account's nonce. */
function chain(opts: { consumesNonce?: boolean; down?: boolean } = {}) {
  return {
    getLatestLedger: async () => ({ sequence: 1000 }),
    simulateTransaction: (async (tx: Transaction, _resources: unknown, authMode: string) => {
      if (opts.down) throw new Error("RPC down");
      assert.equal(authMode, "enforce");
      const op = tx.operations[0] as { auth: Entry[] };
      const client = op.auth.find((e) => addressOf(e) === account)!;
      const expected = await authorizeEntry(
        client,
        owner,
        credentialsOf(client).signatureExpirationLedger,
        env.NETWORK_PASSPHRASE,
        undefined
      );
      if (expected.toXDR("base64") !== client.toXDR("base64")) return { error: "Error(Auth, InvalidAction)" };
      const nonce = xdr.LedgerKey.contractData(
        new xdr.LedgerKeyContractData({
          contract: new Address(account).toScAddress(),
          key: xdr.ScVal.scvLedgerKeyNonce(new xdr.ScNonceKey({ nonce: credentialsOf(client).nonce })),
          durability: xdr.ContractDataDurability.temporary,
        })
      );
      const readWrite = opts.consumesNonce === false ? [] : [nonce];
      return { transactionData: { build: () => ({ resources: { footprint: { readWrite } } }) } };
    }) as never,
  };
}

/** `signAsOwner` signs with the account's own signer format, which needs the
 * signing key's address; the fake account only compares bytes. */
async function sign(entries: string, key: Keypair = owner, validUntil = 1050) {
  const decoded = xdr.decodeArray(xdr.SorobanAuthorizationEntry, entries, "base64");
  const signed = await Promise.all(
    decoded.map((e) => (addressOf(e) === account ? authorizeEntry(e, key, validUntil, env.NETWORK_PASSPHRASE) : e))
  );
  return xdr.encodeArray(xdr.SorobanAuthorizationEntry, signed, "base64");
}

const challenge = async () => (await buildContractChallenge(account, chain())).authorization_entries;
const rejected = (p: Promise<unknown>, why: RegExp, status = 400) =>
  assert.rejects(p, (err: any) => err.statusCode === status && why.test(err.message));

before(async () => {
  if (!dbTests.skip) await setupTestDb();
});
after(teardownTestDb);

test("a signed challenge signs in the contract account, once", dbTests, async () => {
  const signed = await sign(await challenge());
  assert.deepEqual(await verifyContractChallenge(signed, chain()), { account });
  await rejected(verifyContractChallenge(signed, chain()), /already used/);
  assert.equal(verifyJwt(issueJwt(account)).sub, account);
});

test("a signature the account does not accept is refused", dbTests, async () => {
  await rejected(verifyContractChallenge(await sign(await challenge(), Keypair.random()), chain()), /did not accept/);
});

test("an unsigned client entry is refused", dbTests, async () => {
  await rejected(verifyContractChallenge(await challenge(), chain()), /did not accept/);
});

test("a challenge whose domain was changed is refused", dbTests, async () => {
  const decoded = xdr.decodeArray(xdr.SorobanAuthorizationEntry, await challenge(), "base64");
  const tampered = decoded.map((e) =>
    xdr.SorobanAuthorizationEntry.fromXDR(
      Buffer.from(
        Buffer.from(e.toXDR()).toString("latin1").replaceAll("localhost:3001", "localhost:9999"),
        "latin1"
      )
    )
  );
  const entries = xdr.encodeArray(xdr.SorobanAuthorizationEntry, tampered, "base64");
  await rejected(verifyContractChallenge(await sign(entries), chain()), /server's signed entry/);
});

test("an expired challenge is refused", dbTests, async () => {
  const signed = await sign(await challenge());
  await database.db.updateTable("sep45_challenge").set({ expires_at: new Date(Date.now() - 1000) }).execute();
  await rejected(verifyContractChallenge(signed, chain()), /expired/);
});

test("a signature that outlives the challenge is refused", dbTests, async () => {
  await rejected(verifyContractChallenge(await sign(await challenge(), owner, 100_000), chain()), /outlives/);
});

test("a login is refused if the account was never asked to authorize", dbTests, async () => {
  const signed = await sign(await challenge());
  await rejected(verifyContractChallenge(signed, chain({ consumesNonce: false })), /never checked/);
});

test("an unreachable RPC is a 503, never a login", dbTests, async () => {
  await rejected(verifyContractChallenge(await sign(await challenge()), chain({ down: true })), /unavailable/, 503);
});

test("only contract addresses get a challenge", dbTests, async () => {
  await rejected(buildContractChallenge(owner.publicKey(), chain()), /contract address/);
});
