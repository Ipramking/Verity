/**
 * SEP-45: sign-in for contract accounts (C... addresses).
 *
 * The server hands out two authorization entries for `web_auth_verify` on the
 * web-auth contract: its own, already signed, and one for the client account to
 * sign. A login is accepted only when the network, simulating that call with
 * authorization enforced, runs the account's own `__check_auth` and accepts it.
 */
import { randomBytes } from "node:crypto";
import {
  Account,
  Address,
  Keypair,
  nativeToScVal,
  Operation,
  rpc,
  StrKey,
  TransactionBuilder,
  xdr,
  authorizeEntry,
} from "@stellar/stellar-sdk";
import { env } from "../config/env.js";
import { server } from "../chain/rpc.js";
import { db } from "../db.js";
import { HttpError } from "../http-error.js";
import { sep10Keypair } from "./sep10.js";

/** About five minutes of ledgers to sign and return a challenge. */
const VALID_LEDGERS = 60;
const VALID_MS = 5 * 60 * 1000;
const WEB_AUTH_FN = "web_auth_verify";

export interface Sep45Rpc {
  getLatestLedger(): Promise<{ sequence: number }>;
  simulateTransaction: rpc.Server["simulateTransaction"];
}

export function webAuthContractId(): string {
  if (!env.WEB_AUTH_CONTRACT_ID) {
    throw new HttpError(404, "this deployment does not offer contract-account sign-in");
  }
  return env.WEB_AUTH_CONTRACT_ID;
}

/** The single map argument of `web_auth_verify`. Keys are in the sorted order
 * the host requires of a map. */
function webAuthArgs(account: string, nonce: string): xdr.ScVal {
  const entries: Array<[string, string]> = [
    ["account", account],
    ["home_domain", env.HOME_DOMAIN],
    ["nonce", nonce],
    ["web_auth_domain", env.WEB_AUTH_DOMAIN],
    ["web_auth_domain_account", sep10Keypair.publicKey()],
  ];
  return xdr.ScVal.scvMap(
    entries.map(
      ([key, val]) =>
        new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val: nativeToScVal(val, { type: "string" }) })
    )
  );
}

function invocationArgs(contractId: string, args: xdr.ScVal): xdr.InvokeContractArgs {
  return new xdr.InvokeContractArgs({
    contractAddress: new Address(contractId).toScAddress(),
    functionName: WEB_AUTH_FN,
    args: [args],
  });
}

function unsignedEntry(address: string, call: xdr.InvokeContractArgs): xdr.SorobanAuthorizationEntry {
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: new Address(address).toScAddress(),
        nonce: randomBytes(8).readBigInt64BE(),
        signatureExpirationLedger: 0,
        signature: xdr.ScVal.scvVoid(),
      })
    ),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(call),
      subInvocations: [],
    }),
  });
}

export async function buildContractChallenge(account: string, rpcServer: Sep45Rpc = server) {
  const contractId = webAuthContractId();
  if (!StrKey.isValidContract(account)) {
    throw new HttpError(400, "account must be a contract address (C...)");
  }
  const nonce = randomBytes(24).toString("base64url");
  const call = invocationArgs(contractId, webAuthArgs(account, nonce));
  const validUntil = (await rpcServer.getLatestLedger()).sequence + VALID_LEDGERS;
  const serverEntry = await authorizeEntry(
    unsignedEntry(sep10Keypair.publicKey(), call),
    sep10Keypair,
    validUntil,
    env.NETWORK_PASSPHRASE
  );

  await db.deleteFrom("sep45_challenge").where("expires_at", "<", new Date()).execute();
  await db
    .insertInto("sep45_challenge")
    .values({
      nonce,
      account,
      server_entry_xdr: serverEntry.toXDR("base64"),
      valid_until_ledger: validUntil,
      expires_at: new Date(Date.now() + VALID_MS),
    })
    .execute();

  return {
    authorization_entries: xdr.encodeArray(
      xdr.SorobanAuthorizationEntry,
      [serverEntry, unsignedEntry(account, call)],
      "base64"
    ),
    network_passphrase: env.NETWORK_PASSPHRASE,
  };
}

const invalid = (why: string) => new HttpError(400, `invalid challenge: ${why}`);

function addressCredentials(entry: xdr.SorobanAuthorizationEntry): xdr.SorobanAddressCredentials {
  const credentials = entry.credentials;
  if (credentials.type === "sorobanCredentialsAddress") return credentials.address;
  if (credentials.type === "sorobanCredentialsAddressV2") return credentials.addressV2;
  throw invalid("every entry needs address credentials");
}

/** The nonce argument of an entry's root invocation. */
function nonceOf(entry: xdr.SorobanAuthorizationEntry): string {
  const fn = entry.rootInvocation.function;
  if (fn.type !== "sorobanAuthorizedFunctionTypeContractFn") throw invalid("not a contract call");
  const arg = fn.contractFn.args[0];
  const found =
    arg?.type === "scvMap" ? arg.map?.find((e) => e.key.type === "scvSymbol" && e.key.sym.toString() === "nonce") : null;
  if (found?.val.type !== "scvString") throw invalid("no nonce");
  return found.val.str.toString();
}

/** True if the simulated call would consume an authorization nonce of
 * `account`, which happens only if the contract asked the account to
 * authorize it. */
function consumesNonceOf(sim: rpc.Api.SimulateTransactionSuccessResponse, account: string): boolean {
  const written = sim.transactionData.build().resources.footprint.readWrite;
  return written.some(
    (key) =>
      key.type === "contractData" &&
      key.contractData.key.type === "scvLedgerKeyNonce" &&
      Address.fromScAddress(key.contractData.contract).toString() === account
  );
}

/** Checks a signed challenge and returns the contract account it proves. */
export async function verifyContractChallenge(
  authorizationEntries: string,
  rpcServer: Sep45Rpc = server
): Promise<{ account: string }> {
  const contractId = webAuthContractId();
  let entries: xdr.SorobanAuthorizationEntry[];
  try {
    entries = xdr.decodeArray(xdr.SorobanAuthorizationEntry, authorizationEntries, "base64");
  } catch {
    throw invalid("authorization_entries is not valid XDR");
  }
  if (entries.length !== 2) throw invalid("expected the server's entry and the client's");

  const nonce = nonceOf(entries[0]);
  // Deleting on the way in makes a challenge single use, also under concurrency.
  const challenge = await db
    .deleteFrom("sep45_challenge")
    .where("nonce", "=", nonce)
    .where("expires_at", ">", new Date())
    .returningAll()
    .executeTakeFirst();
  if (!challenge) throw invalid("unknown, expired or already used");

  const serverEntry = entries.find((e) => e.toXDR("base64") === challenge.server_entry_xdr);
  if (!serverEntry) throw invalid("the server's signed entry is missing or changed");
  const clientEntry = entries.find((e) => e !== serverEntry)!;
  const credentials = addressCredentials(clientEntry);
  if (Address.fromScAddress(credentials.address).toString() !== challenge.account) {
    throw invalid("the client entry is not for the account that asked");
  }
  if (clientEntry.rootInvocation.toXDR("base64") !== serverEntry.rootInvocation.toXDR("base64")) {
    throw invalid("the client entry authorizes a different call");
  }
  if (credentials.signatureExpirationLedger > challenge.valid_until_ledger) {
    throw invalid("the signature outlives the challenge");
  }

  const fn = serverEntry.rootInvocation.function;
  if (fn.type !== "sorobanAuthorizedFunctionTypeContractFn") throw invalid("not a contract call");
  // A source account that exists nowhere: it can authorize nothing by itself.
  const tx = new TransactionBuilder(new Account(Keypair.random().publicKey(), "0"), {
    fee: "100",
    networkPassphrase: env.NETWORK_PASSPHRASE,
  })
    .addOperation(
      Operation.invokeHostFunction({
        func: xdr.HostFunction.hostFunctionTypeInvokeContract(
          invocationArgs(contractId, fn.contractFn.args[0])
        ),
        auth: entries,
      })
    )
    .setTimeout(60)
    .build();

  let sim: rpc.Api.SimulateTransactionResponse;
  try {
    sim = await rpcServer.simulateTransaction(tx, undefined, "enforce");
  } catch (err) {
    console.error("[sep45] could not simulate the challenge:", err);
    throw new HttpError(503, "Soroban RPC unavailable: could not verify the signature, request a new challenge");
  }
  if (rpc.Api.isSimulationError(sim) || rpc.Api.isSimulationRestore(sim)) {
    throw invalid("the account did not accept the signature");
  }
  if (!consumesNonceOf(sim, challenge.account)) {
    console.error(`[sep45] ${contractId} did not require authorization from ${challenge.account}`);
    throw invalid("the account's authorization was never checked");
  }
  return { account: challenge.account };
}
