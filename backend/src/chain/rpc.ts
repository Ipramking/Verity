import { Address, FeeBumpTransaction, Keypair, rpc, scValToNative, StrKey, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { env } from "../config/env.js";
import { HttpError } from "../http-error.js";
import { contractErrorName } from "./actions.js";

export const server = new rpc.Server(env.SOROBAN_RPC_URL);

/**
 * Validates that the Soroban RPC endpoint serves the expected network passphrase.
 * Returns null if they match, or an error description string if they differ.
 */
export function checkNetwork(expectedPassphrase: string, rpcPassphrase: string): string | null {
  if (expectedPassphrase !== rpcPassphrase) {
    return `SOROBAN_RPC_URL serves "${rpcPassphrase}" but NETWORK_PASSPHRASE is "${expectedPassphrase}"`;
  }
  return null;
}

/**
 * Run once at startup, before the API listens. An RPC serving another network
 * stops the process. One that cannot be asked is not a disagreement: it is
 * logged, the backend starts, and /health reports the RPC until it answers.
 */
export async function assertRpcNetwork(deps: {
  read: () => Promise<string>;
  expected: string;
  warn: (message: string) => void;
  timeoutMs?: number;
}): Promise<void> {
  const timeoutMs = deps.timeoutMs ?? 10_000;
  let served: string;
  let timer: NodeJS.Timeout | undefined;
  try {
    served = await Promise.race([
      deps.read(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`no answer within ${timeoutMs} ms`)), timeoutMs);
      }),
    ]);
  } catch (err) {
    deps.warn(
      "Could not reach SOROBAN_RPC_URL, so the network it serves is not verified: " +
        `${err instanceof Error ? err.message : String(err)}`
    );
    return;
  } finally {
    clearTimeout(timer);
  }
  const problem = checkNetwork(deps.expected, served);
  if (problem) throw new Error(problem);
}

const FEE_READ_TIMEOUT_MS = 5_000;

/** The fee a confirmed transaction was charged, in stroops: `feeCharged` of
 * its TransactionResult, a bigint in stellar-sdk 17. This is what was paid,
 * not the maximum the transaction offered. The fee is only bookkeeping, so
 * this never throws: null, with a warning, when it cannot be read. */
export async function readFeeCharged(txHash: string, timeoutMs = FEE_READ_TIMEOUT_MS): Promise<bigint | null> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const got = await Promise.race([
      server.getTransaction(txHash),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`no answer within ${timeoutMs} ms`)), timeoutMs);
      }),
    ]);
    if (got.status === rpc.Api.GetTransactionStatus.NOT_FOUND) throw new Error("the RPC does not have it");
    return got.resultXdr.feeCharged;
  } catch (err) {
    console.warn(`could not read the fee of transaction ${txHash}: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export interface GateCall {
  /** Account that pays for and authorises the transaction. */
  source: string;
  fn: string;
  args: unknown[];
  /** Hex transaction hash. It does not cover signatures, so it is the same
   * for the unsigned transaction this backend built and the signed one. */
  hash: string;
  /** The contract call itself, as base64 XDR of its InvokeContractArgs. */
  invocation: string;
  /** The authorization entries carried by the operation. */
  auth: xdr.SorobanAuthorizationEntry[];
}

/** Decodes a transaction and requires it to be exactly one EscrowGate
 * contract call. The relay endpoints forward what a wallet signed; without
 * this they would forward any transaction at all on the caller's behalf. */
export function parseGateCall(signedXdr: string): GateCall {
  let tx;
  try {
    tx = TransactionBuilder.fromXDR(signedXdr, env.NETWORK_PASSPHRASE);
  } catch {
    throw new HttpError(400, "signed_transaction_xdr is not a valid transaction for this network");
  }
  if (tx instanceof FeeBumpTransaction) {
    throw new HttpError(400, "fee-bump transactions are not relayed");
  }
  if (tx.operations.length !== 1 || tx.operations[0].type !== "invokeHostFunction") {
    throw new HttpError(400, "transaction must be a single EscrowGate contract call");
  }
  const op = tx.operations[0];
  if (op.source && op.source !== tx.source) {
    throw new HttpError(400, "operation source must be the transaction source");
  }
  if (op.func.type !== "hostFunctionTypeInvokeContract") {
    throw new HttpError(400, "transaction must be a single EscrowGate contract call");
  }
  const invoke = op.func.invokeContract;
  const contract = Address.fromScAddress(invoke.contractAddress).toString();
  if (contract !== env.ESCROW_GATE_CONTRACT_ID) {
    throw new HttpError(400, "transaction does not call this deployment's EscrowGate contract");
  }
  return {
    source: tx.source,
    fn: invoke.functionName.toString(),
    args: invoke.args.map((a) => scValToNative(a)),
    hash: Buffer.from(tx.hash()).toString("hex"),
    invocation: invoke.toXDR("base64"),
    auth: op.auth ?? [],
  };
}

/** For a contract account: the call must carry that account's authorization
 * for exactly this call, and no one else's. */
function contractAuthProblem(call: GateCall, account: string): string | null {
  if (call.auth.length !== 1) return "transaction must carry one authorization entry, the contract account's";
  const [entry] = call.auth;
  const credentials = entry.credentials;
  const address =
    credentials.type === "sorobanCredentialsAddress"
      ? credentials.address.address
      : credentials.type === "sorobanCredentialsAddressV2"
        ? credentials.addressV2.address
        : null;
  if (!address || Address.fromScAddress(address).toString() !== account) {
    return "the authorization entry is not the authenticated account's";
  }
  const fn = entry.rootInvocation.function;
  if (fn.type !== "sorobanAuthorizedFunctionTypeContractFn" || fn.contractFn.toXDR("base64") !== call.invocation) {
    return "the authorization entry is for a different call";
  }
  return null;
}

/** Requires the signed transaction to be one of `fns` on EscrowGate, acting for
 * `account` (every user-facing entrypoint takes the acting address as its first
 * argument). A classic account must also be the sender. A contract account
 * cannot pay fees, so where `allowContract` is set another account sends the
 * transaction and the contract account's authorization entry is required. */
export function assertGateCall(
  signedXdr: string,
  expected: {
    account: string;
    fns: string[];
    allowContract?: boolean;
    check?: (call: GateCall) => string | null;
  }
): GateCall {
  const call = parseGateCall(signedXdr);
  if (!expected.fns.includes(call.fn)) {
    throw new HttpError(400, `this endpoint relays ${expected.fns.join(" / ")} only, not ${call.fn}`);
  }
  if (expected.allowContract && StrKey.isValidContract(expected.account)) {
    if (call.args[0] !== expected.account) {
      throw new HttpError(403, "transaction must act for the authenticated account");
    }
    assertNotKeeper(call.source);
    const denied = contractAuthProblem(call, expected.account);
    if (denied) throw new HttpError(403, denied);
  } else if (call.source !== expected.account || call.args[0] !== expected.account) {
    throw new HttpError(403, "transaction must be sent by, and act for, the authenticated account");
  }
  const problem = expected.check?.(call) ?? null;
  if (problem) throw new HttpError(400, problem);
  return call;
}

/** The backend never pays the fees of a user's transaction with its own key. */
function assertNotKeeper(account: string): void {
  if (account === Keypair.fromSecret(env.KEEPER_SECRET_KEY).publicKey()) {
    throw new HttpError(400, "the backend's own account cannot pay the fees of a user's transaction");
  }
}

/** Which account a gate call for `actor` is built from: the actor itself, or,
 * for a contract account, the classic account it names to pay the fee. */
export function feeSourceFor(actor: string, feeSource: string | undefined): string {
  if (!StrKey.isValidContract(actor)) {
    if (feeSource !== undefined && feeSource !== actor) {
      throw new HttpError(400, "fee_source is only for contract accounts");
    }
    return actor;
  }
  if (!feeSource) {
    throw new HttpError(400, "a contract account must name fee_source, a funded G... account that pays the fee");
  }
  assertNotKeeper(feeSource);
  return feeSource;
}

export async function relaySignedXdr(
  signedXdr: string
): Promise<{ hash: string; status: "SUCCESS"; returnValue: unknown }> {
  const tx = TransactionBuilder.fromXDR(signedXdr, env.NETWORK_PASSPHRASE);
  const sendResult = await server.sendTransaction(tx);
  if (sendResult.status === "ERROR") {
    const code = sendResult.errorResult?.result.type ?? "unknown";
    throw new HttpError(422, `The network rejected the transaction (${code}).`);
  }
  if (sendResult.status === "TRY_AGAIN_LATER") {
    throw new HttpError(503, "The network did not accept the transaction right now; nothing was submitted. Sign and relay it again in a moment.");
  }
  const hash = sendResult.hash;
  const deadline = Date.now() + 45_000;
  // PENDING and DUPLICATE both mean this hash is (or already was) in flight,
  // so both fall through to polling for the result.
  let lastPollError: unknown;
  while (Date.now() < deadline) {
    let got;
    try {
      got = await server.getTransaction(hash);
    } catch (err) {
      // A transient RPC failure must not abort the wait: the transaction was
      // accepted and may confirm on the next poll.
      lastPollError = err;
      await new Promise((r) => setTimeout(r, 1500));
      continue;
    }
    if (got.status === "SUCCESS") {
      const returnValue = got.returnValue ? scValToNative(got.returnValue) : null;
      return { hash, status: "SUCCESS", returnValue };
    }
    if (got.status === "FAILED") {
      throw new HttpError(422, `Transaction ${hash} was included but failed on-chain.`);
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  if (lastPollError !== undefined) {
    console.error(`polling transaction ${hash} failed:`, lastPollError);
  }
  throw new HttpError(504, `Timed out waiting for transaction ${hash} to confirm. It may still land; check before retrying.`);
}

/** Asserts that an assembled contract transaction's simulation succeeded before
 * creating drafts or storing rows in the database.
 * Throws an Error with contract message (for app.ts to map to 422 with contract_error),
 * HttpError 409 if state needs restoring, or HttpError 422 for other simulation errors. */
export function assertSimulated(assembled: { simulation?: rpc.Api.SimulateTransactionResponse }): void {
  if (!assembled.simulation) {
    throw new HttpError(422, "simulation missing from assembled transaction");
  }
  const sim = assembled.simulation;
  if (rpc.Api.isSimulationRestore(sim)) {
    throw new HttpError(409, "contract state expired and needs restoring");
  }
  if (rpc.Api.isSimulationError(sim)) {
    const errorStr = sim.error || "unknown simulation error";
    if (contractErrorName(errorStr)) {
      throw new Error(errorStr);
    }
    throw new HttpError(422, `simulation failed: ${errorStr}`);
  }
  if (!rpc.Api.isSimulationSuccess(sim)) {
    throw new HttpError(422, "simulation was not successful");
  }
}

/** Executes a transaction build and maps unfunded account errors (Account not found: G...)
 * to a friendly 400 Bad Request instead of an unhandled 500. */
export async function buildWithAccountCheck<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const m = /Account not found:\s*(G[A-Z0-9]{55})/.exec(msg);
    if (m) {
      throw new HttpError(400, `account ${m[1]} does not exist on this network; fund it first`);
    }
    throw err;
  }
}
