import "dotenv/config";
import "./net.js";
import { StrKey } from "@stellar/stellar-sdk";
import { z } from "zod";
import { BUILT_TX_VALIDITY_MS } from "../modules/submissions/supersede.js";

/** Headroom on top of a built transaction's validity for the relay: it polls
 * for the result for up to 45 s after the signed transaction is sent. */
const RELAY_HEADROOM_S = 60;

/** The shortest DRAFT_TTL_S that still outlives the transaction built for a
 * draft and the relay that lands it. A shorter TTL lets the purge delete a
 * draft the user is still signing (the relay then answers 404), or one whose
 * transaction is landing (the relay answers 500 and nothing matches the
 * on-chain submission). */
export const MIN_DRAFT_TTL_S = Math.ceil(BUILT_TX_VALIDITY_MS / 1000) + RELAY_HEADROOM_S;

const flag = (fallback: "true" | "false") =>
  z
    .enum(["true", "false"])
    .default(fallback)
    .transform((v) => v === "true");

const contractId = z
  .string()
  .refine((v) => StrKey.isValidContract(v), "must be a Soroban contract ID starting with C");

const secretSeed = z
  .string()
  .refine(
    (v) => StrKey.isValidEd25519SecretSeed(v),
    "must be a Stellar secret key starting with S"
  );

const databaseUrl = z
  .string()
  .refine(
    (v) => /^postgres(ql)?:\/\//.test(v),
    "must be a PostgreSQL connection URL starting with postgres:// or postgresql://"
  );

const HOST_WITH_PORT_RE =
  /^(?=.{1,253}(:\d{1,5})?$)[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:\d{1,5})?$/i;

function isValidHostWithPort(value: string): boolean {
  if (!HOST_WITH_PORT_RE.test(value)) return false;
  const colon = value.indexOf(":");
  if (colon === -1) return true;
  const port = Number(value.slice(colon + 1));
  return port >= 1 && port <= 65535;
}

const hostWithPort = z
  .string()
  .refine(
    isValidHostWithPort,
    "must be a host[:port] without scheme or path, e.g. api.verity.example"
  );

export const envSchema = z.object({
  SOROBAN_RPC_URL: z.string().url(),
  NETWORK_PASSPHRASE: z.string().min(1),
  ESCROW_GATE_CONTRACT_ID: contractId,
  ZK_VERIFIER_REGISTRY_CONTRACT_ID: contractId,
  BOND_ASSET_CONTRACT_ID: contractId,
  // The second, proof-settling gate and the RISC Zero verifier it calls.
  ESCROW_GATE_V2_CONTRACT_ID: contractId.optional(),
  RISC0_VERIFIER_CONTRACT_ID: contractId.optional(),
  DATABASE_URL: databaseUrl,
  KEEPER_SECRET_KEY: secretSeed,
  // Signs SEP-10 challenges. Defaults to the keeper key; give it its own so
  // the key that moves funds is not also the one answering every login.
  SEP10_SIGNING_SECRET: secretSeed.optional(),
  // The SEP-45 web-auth contract. Unset turns contract-account sign-in off.
  WEB_AUTH_CONTRACT_ID: contractId.optional(),
  // Signs verdict attestations. Defaults to the keeper key; give it its own so
  // rotating the fund-moving key does not change every future attestation's attestor.
  ATTESTATION_SIGNING_SECRET: secretSeed.optional(),
  JWT_SECRET: z.string().min(32, "must be at least 32 characters (openssl rand -hex 32)"),
  // Host (and port) users reach the auth endpoint on, without a scheme.
  WEB_AUTH_DOMAIN: hostWithPort,
  HOME_DOMAIN: hostWithPort,
  // Scheme the public sees: "https" behind any real reverse proxy.
  PUBLIC_SCHEME: z.enum(["http", "https"]).default("http"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3001),
  // Shown by /health so tooling can tell which deployment it is talking to.
  DEPLOYMENT_NAME: z.string().default("testnet"),
  ARTIFACT_STORAGE_DIR: z.string().default("./.artifacts"),
  ARTIFACT_MAX_BYTES: z.coerce.number().int().positive().default(262_144),
  /** Cap on everything in ARTIFACT_STORAGE_DIR; an upload that would pass it is refused (507). */
  ARTIFACT_MAX_TOTAL_BYTES: z.coerce.number().int().positive().default(10 * 1024 ** 3),
  /** Uploads per account (or address) per minute, tighter than the global limit. */
  ARTIFACT_UPLOADS_PER_MINUTE: z.coerce.number().int().positive().default(30),

  // The indexer and keeper share one account sequence and one chain cursor,
  // so exactly one process may run them. Extra API-only instances set false.
  RUN_WORKERS: flag("true"),
  // Set true only behind a reverse proxy you control, so the client address
  // used for rate limiting comes from X-Forwarded-For.
  TRUST_PROXY: flag("false"),
  RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(300),
  /** Sign-in requests per client address per minute. Minting an identity costs
   * a GET and a POST /auth, so this stays far below the general budget. */
  AUTH_REQUESTS_PER_MINUTE: z.coerce.number().int().positive().default(20),

  // A re-executor counts as online if its worker polled for work this recently.
  REEXECUTOR_LIVENESS_S: z.coerce.number().int().positive().default(60),
  // Extra re-executors assigned beyond quorum, so one slow or offline worker
  // does not cost a submission its consensus.
  REPLAY_OVERASSIGN: z.coerce.number().int().min(0).default(1),
  // An assignment unanswered for this long no longer counts toward quorum
  // and another re-executor is asked.
  REPLAY_REASSIGN_AFTER_S: z.coerce.number().int().positive().default(120),
  // Unsigned submission drafts older than this are deleted. Must outlast the
  // validity of the transaction built for them plus the relay's polling.
  DRAFT_TTL_S: z.coerce
    .number()
    .int()
    .min(
      MIN_DRAFT_TTL_S,
      `must be at least ${MIN_DRAFT_TTL_S} seconds so a draft outlives the transaction built for it and its relay`
    )
    .default(3600),
  // Validity and confirmation timeout in seconds for keeper transactions
  // (finalize, resolve_challenge, release_attestation_lock).
  KEEPER_TX_TIMEOUT_S: z.coerce.number().int().min(10).default(30),
});

export const preprocessedSchema = z.preprocess((val) => {
  if (typeof val !== "object" || val === null) return val;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(val)) {
    if (v !== "") {
      out[k] = v;
    }
  }
  return out;
}, envSchema.superRefine((env, ctx) => {
  if (env.RISC0_VERIFIER_CONTRACT_ID && !env.ESCROW_GATE_V2_CONTRACT_ID) {
    ctx.addIssue({
      code: "custom",
      path: ["RISC0_VERIFIER_CONTRACT_ID"],
      message: "RISC0_VERIFIER_CONTRACT_ID is set without ESCROW_GATE_V2_CONTRACT_ID",
    });
  }
}));

const parsed = preprocessedSchema.safeParse(process.env);
if (!parsed.success) {
  console.error("Invalid environment configuration:");
  for (const issue of parsed.error.issues) {
    const path = issue.path.join(".");
    console.error(`  - ${path}: ${issue.message}`);
  }
  process.exit(1);
}

export const env = parsed.data;

/**
 * The SEP-10 endpoint advertised in the SEP-1 file. Session tokens name it as
 * their issuer, so a token minted by a deployment with a different endpoint is
 * rejected even if both deployments happen to share JWT_SECRET.
 */
export const webAuthEndpoint = `${env.PUBLIC_SCHEME}://${env.WEB_AUTH_DOMAIN}/auth`;
