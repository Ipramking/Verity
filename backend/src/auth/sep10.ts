import { Keypair, StrKey, WebAuth, xdr } from "@stellar/stellar-sdk";
import jwt from "jsonwebtoken";
import { env, webAuthEndpoint } from "../config/env.js";
import { keeperKeypair } from "../chain/keeper.js";
import { server } from "../chain/rpc.js";
import { HttpError } from "../http-error.js";

/** Verity's own SEP-10 signing key. Signing a WebAuth challenge grants no
 * on-chain authority, so falling back to the keeper key is safe — but a
 * deployment should set SEP10_SIGNING_SECRET so the key that pays for keeper
 * transactions is not the one exercised by every login. */
const serverKeypair: Keypair = env.SEP10_SIGNING_SECRET
  ? Keypair.fromSecret(env.SEP10_SIGNING_SECRET)
  : keeperKeypair;
export const sep10SigningKey = serverKeypair.publicKey();
/** Also signs the server's side of SEP-45 challenges. */
export const sep10Keypair = serverKeypair;

export function buildChallenge(clientAccountId: string, homeDomain: string) {
  return WebAuth.buildChallengeTx(
    serverKeypair,
    clientAccountId,
    homeDomain,
    300,
    env.NETWORK_PASSPHRASE,
    env.WEB_AUTH_DOMAIN
  );
}

/** The account's ledger entry, or null when the account does not exist. */
export type AccountLookup = (clientAccountId: string) => Promise<xdr.AccountEntry | null>;

/** How long a sign-in waits for the ledger before it is answered with 503. */
const ACCOUNT_LOOKUP_TIMEOUT_MS = 10_000;

/**
 * Reads the account from the ledger. Only an answer with no entry means the
 * account does not exist. An RPC error or an unexpected entry throws: "could
 * not tell" must never be taken for "no such account", which would let the
 * master key sign in on its own whatever its weight is.
 */
export async function defaultAccountLookup(
  clientAccountId: string,
  ledger: Pick<typeof server, "getLedgerEntries"> = server
): Promise<xdr.AccountEntry | null> {
  const key = xdr.LedgerKey.account(
    new xdr.LedgerKeyAccount({ accountId: Keypair.fromPublicKey(clientAccountId).xdrPublicKey() })
  );
  const [entry] = (await ledger.getLedgerEntries(key)).entries;
  if (!entry) return null;
  if (entry.val.type !== "account") {
    throw new Error(`expected an account ledger entry, got ${entry.val.type}`);
  }
  return entry.val.account;
}

/** The lookup, bounded in time, with every failure turned into a 503. */
async function lookUpAccount(
  clientAccountId: string,
  accountLookup: AccountLookup,
  timeoutMs: number
): Promise<xdr.AccountEntry | null> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      accountLookup(clientAccountId),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`no answer within ${timeoutMs} ms`)), timeoutMs);
      }),
    ]);
  } catch (err) {
    // The cause can name the RPC endpoint, so it is logged and not returned.
    console.error(`[sep10] could not read account ${clientAccountId}:`, err);
    throw new HttpError(503, "Soroban RPC unavailable: could not read the account's signers, try again");
  } finally {
    clearTimeout(timer);
  }
}

/** The account's ed25519 signers with their weights, master key included (at
 * weight 0 once revoked, so its signature counts for nothing). Pre-authorised
 * transaction and hash signers cannot sign a challenge, so they are left out. */
function signerSummary(accountId: string, account: xdr.AccountEntry) {
  const signers = [{ key: accountId, weight: account.thresholds.value[0], type: "ed25519_public_key" }];
  for (const signer of account.signers) {
    if (signer.key.type !== "signerKeyTypeEd25519") continue;
    const key = StrKey.encodeEd25519PublicKey(signer.key.ed25519.value);
    signers.push({ key, weight: signer.weight, type: "ed25519_public_key" });
  }
  return signers;
}

/**
 * Verifies a returned challenge as SEP-10 requires. For an account that exists
 * on the ledger, the signatures must carry its medium threshold in weight from
 * its on-chain signers, and at least 1 when that threshold is 0, so a revoked
 * key (weight 0) cannot sign in. An account that does not exist yet has no
 * signers, so its own master key must have signed. The server's signature never
 * counts towards either, even if the account lists that key as a signer.
 * A ledger that cannot be read is a 503, never a login.
 */
export async function verifyChallenge(
  signedChallengeXdr: string,
  accountLookup: AccountLookup = defaultAccountLookup,
  lookupTimeoutMs: number = ACCOUNT_LOOKUP_TIMEOUT_MS
): Promise<{ account: string }> {
  const { tx, clientAccountID } = WebAuth.readChallengeTx(
    signedChallengeXdr,
    serverKeypair.publicKey(),
    env.NETWORK_PASSPHRASE,
    [env.HOME_DOMAIN],
    env.WEB_AUTH_DOMAIN
  );

  const account = await lookUpAccount(clientAccountID, accountLookup, lookupTimeoutMs);

  if (!account) {
    const signers = WebAuth.verifyChallengeTxSigners(
      tx.toXDR(),
      serverKeypair.publicKey(),
      env.NETWORK_PASSPHRASE,
      [clientAccountID],
      [env.HOME_DOMAIN],
      env.WEB_AUTH_DOMAIN
    );
    if (!signers.includes(clientAccountID)) {
      throw new Error("Challenge transaction was not signed by the claimed account");
    }
    return { account: clientAccountID };
  }

  WebAuth.verifyChallengeTxThreshold(
    tx.toXDR(),
    serverKeypair.publicKey(),
    env.NETWORK_PASSPHRASE,
    Math.max(1, account.thresholds.value[2]),
    signerSummary(clientAccountID, account),
    [env.HOME_DOMAIN],
    env.WEB_AUTH_DOMAIN
  );
  return { account: clientAccountID };
}

/**
 * Issues an HS256 session token that names this deployment as its issuer, so
 * another deployment's token (same JWT_SECRET, different WEB_AUTH_ENDPOINT) is
 * not accepted here. Signing in again is required after this shipped.
 */
export function issueJwt(account: string): string {
  return jwt.sign({ sub: account }, env.JWT_SECRET, {
    algorithm: "HS256",
    issuer: webAuthEndpoint,
    expiresIn: "1h",
  });
}

/**
 * Pins the algorithm and the issuer rather than trusting whatever the token
 * header and claims say, and requires the subject to be a real Stellar
 * account: the rate limiter and requireAuth both key off it.
 */
export function verifyJwt(token: string): { sub: string } {
  const payload = jwt.verify(token, env.JWT_SECRET, {
    algorithms: ["HS256"],
    issuer: webAuthEndpoint,
  });
  if (typeof payload !== "object") {
    throw new Error("JWT payload is not an object");
  }
  const { sub } = payload;
  if (typeof sub !== "string" || !(StrKey.isValidEd25519PublicKey(sub) || StrKey.isValidContract(sub))) {
    throw new Error("JWT subject is not a Stellar account");
  }
  return { sub };
}
