import "dotenv/config";
import "./net.js";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Keypair } from "@stellar/stellar-sdk";
import { basicNodeSigner } from "@stellar/stellar-sdk/contract";
import { Client as EscrowGateClient } from "escrow-gate";
import { REPLAY_ENGINE } from "./sandbox/runner.js";
import { defaultInternetCheckUrl, warnIfProbePrivateAndNoInternet } from "./sandbox/retrieval.js";
import {
  isInsecureBackendUrl,
  requestSep10Token,
  resolveSep10ServerConfig,
  verifySep10Challenge,
  type Sep10ServerConfig,
} from "./sep10.js";
import { findConfigMismatches, type BackendConfig } from "./config.js";
import { ApiError, createWorker } from "./worker.js";
import { createWorkerMetrics, startMetricsServer } from "./metrics.js";
import { handleStopSignals, runUntilStopped, SHUTDOWN_GRACE_MS } from "./shutdown.js";

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`[reexecutor-agent] ${name} is required (see reexecutor-agent/.env.example)`);
    process.exit(1);
  }
  return value;
}

/** Reads the signing key from REEXECUTOR_SECRET_KEY or from the file named by
 * REEXECUTOR_SECRET_KEY_FILE (trimmed), so container deployments can mount a
 * secret file instead of exposing the key in `docker inspect` or process.env.
 * Refuses to start when both are set, when neither is set, or when the file is
 * unreadable or empty. */
function secretKeyEnv(): string {
  const fromEnv = process.env.REEXECUTOR_SECRET_KEY;
  const fromFile = process.env.REEXECUTOR_SECRET_KEY_FILE;
  const hasEnv = fromEnv !== undefined && fromEnv !== "";
  const hasFile = fromFile !== undefined && fromFile !== "";
  if (hasEnv && hasFile) {
    console.error("[reexecutor-agent] set either REEXECUTOR_SECRET_KEY or REEXECUTOR_SECRET_KEY_FILE, not both");
    process.exit(1);
  }
  if (hasFile) {
    const filePath = fromFile.trim();
    let key: string;
    try {
      key = readFileSync(filePath, "utf8").trim();
    } catch (err) {
      console.error(
        `[reexecutor-agent] failed to read REEXECUTOR_SECRET_KEY_FILE (${filePath}): ${(err as Error).message}`
      );
      process.exit(1);
    }
    if (!key) {
      console.error(`[reexecutor-agent] REEXECUTOR_SECRET_KEY_FILE (${filePath}) is empty`);
      process.exit(1);
    }
    return key;
  }
  const key = fromEnv?.trim();
  if (key) return key;
  console.error(
    "[reexecutor-agent] REEXECUTOR_SECRET_KEY or REEXECUTOR_SECRET_KEY_FILE is required (see reexecutor-agent/.env.example)"
  );
  process.exit(1);
}

/** A numeric setting: unset or empty uses `fallback`; anything else must be a
 * finite number >= `min`, or the agent refuses to start. A bare `Number(...)`
 * turned a typo into NaN, i.e. a 1 ms poll loop or no retrieval retry wait. */
export function numberEnv(name: string, fallback: number, min: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min) {
    console.error(`[reexecutor-agent] ${name} must be a number >= ${min} (got "${raw}")`);
    process.exit(1);
  }
  return value;
}

export {
  ApiError,
  createWorker,
  isNotRecognised,
  type ApiFn,
  type Assignment,
  type EscrowGateLike,
  type ReexecutorSyncRow,
  type ReexecutorWorker,
  type SubmissionLike,
  type WorkerOptions,
} from "./worker.js";

async function verifyBackendConfig(backendUrl: string, contractId: string, networkPassphrase: string): Promise<void> {
  const res = await fetch(`${backendUrl}/v1/config`);
  if (!res.ok) throw new Error(`GET /v1/config failed: HTTP ${res.status}`);
  const remote: unknown = await res.json();
  if (!remote || typeof remote !== "object") {
    throw new Error("GET /v1/config returned an unexpected payload");
  }
  const mismatches = findConfigMismatches(
    { contractId, networkPassphrase },
    remote as BackendConfig
  );
  if (mismatches.length > 0) {
    console.error(`[reexecutor-agent] refusing to start: backend at ${backendUrl} does not match this worker's configuration:`);
    for (const mismatch of mismatches) {
      console.error(`[reexecutor-agent]   ${mismatch}`);
    }
    process.exit(1);
  }
}

async function main() {
  const backendUrl = process.env.BACKEND_URL ?? "http://localhost:3001";
  const networkPassphrase = process.env.NETWORK_PASSPHRASE ?? "Test SDF Network ; September 2015";
  const rpcUrl = process.env.SOROBAN_RPC_URL ?? "https://soroban-testnet.stellar.org";
  const contractId = requireEnv("ESCROW_GATE_CONTRACT_ID");
  const pollMs = numberEnv("POLL_INTERVAL_MS", 3000, 250);
  /** Well inside the backend's REEXECUTOR_LIVENESS_S (default 60 s). */
  const heartbeatMs = numberEnv("HEARTBEAT_INTERVAL_MS", 15_000, 1000);
  // How long a retrieval target may stay unreachable before this worker
  // concludes it is the target's fault (never longer than half the window).
  const retrievalRetryBudgetS = numberEnv("RETRIEVAL_RETRY_BUDGET_S", 120, 1);
  // Assignments replayed at the same time; each replay has its own thread.
  const replayConcurrency = numberEnv("REPLAY_CONCURRENCY", 1, 1);
  // Any endpoint this worker must be able to reach anyway. If even this fails,
  // the problem is our network, and an unreachable target proves nothing.
  const connectivityCheckUrl = process.env.CONNECTIVITY_CHECK_URL || rpcUrl;
  // When CONNECTIVITY_CHECK_URL is a private address, this public endpoint must
  // be reachable to prove internet access before voting mismatch on an unreachable target.
  const internetCheckUrl = process.env.INTERNET_CHECK_URL || defaultInternetCheckUrl(networkPassphrase);
  const once = process.argv.includes("--once");
  // Opt-in health and metrics listener: nothing listens without METRICS_PORT.
  // `||`, not `??`: an empty METRICS_HOST would listen on every interface.
  const metricsPort = process.env.METRICS_PORT ? numberEnv("METRICS_PORT", 0, 1) : undefined;
  const metricsHost = process.env.METRICS_HOST || "127.0.0.1";
  // SEP-10 trust anchors. All three are optional: anything missing is
  // discovered once from the backend's /.well-known/stellar.toml at startup,
  // so pnpm dev and the compose fleet need no extra configuration. Set them to
  // pin the server instead of trusting the toml (see reexecutor-agent/.env.example).
  const sep10ServerKey = process.env.SEP10_SERVER_KEY;
  const sep10HomeDomain = process.env.SEP10_HOME_DOMAIN;
  const sep10WebAuthDomain = process.env.SEP10_WEB_AUTH_DOMAIN;

  const keypair = Keypair.fromSecret(secretKeyEnv());
  const publicKey = keypair.publicKey();
  const tag = `[reexecutor ${publicKey.slice(0, 8)}]`;

  const client = new EscrowGateClient({
    contractId,
    networkPassphrase,
    rpcUrl,
    publicKey,
    ...basicNodeSigner(keypair, networkPassphrase),
  });

  let token: string | null = null;

  /** The server key and domains a challenge must match, discovered once from
   * the backend's stellar.toml unless pinned in the environment. Resolved at
   * startup (below) so a misconfigured worker fails before it signs
   * anything; login reuses the same resolution. */
  let sep10ConfigPromise: Promise<Sep10ServerConfig> | null = null;
  function sep10Config(): Promise<Sep10ServerConfig> {
    sep10ConfigPromise ??= resolveSep10ServerConfig({
      backendUrl,
      serverKey: sep10ServerKey,
      homeDomain: sep10HomeDomain,
      webAuthDomain: sep10WebAuthDomain,
    });
    return sep10ConfigPromise;
  }

  function login(): Promise<string> {
    return requestSep10Token(backendUrl, publicKey, async (transaction) => {
      // The challenge is only signed once it proves it came from the expected
      // server, for the expected domains, inside its time bounds — a challenge
      // from any other server is refused here, before the signature exists.
      const tx = verifySep10Challenge(transaction, await sep10Config(), networkPassphrase, publicKey);
      tx.sign(keypair);
      return tx.toXDR();
    });
  }

  /** The backend's JWT lives for an hour and this process lives for weeks, so
   * every call transparently re-authenticates once on a 401. */
  async function api<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      token ??= await login();
      const res = await fetch(`${backendUrl}${path}`, {
        method: init.method ?? "GET",
        headers: {
          authorization: `Bearer ${token}`,
          ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
        },
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      });
      if (res.status === 401 && attempt === 0) {
        token = null;
        continue;
      }
      const data = (await res.json().catch(() => ({}))) as T & { error?: string };
      if (!res.ok) {
        throw new ApiError(res.status, `${init.method ?? "GET"} ${path} -> ${res.status}: ${data.error ?? "request failed"}`);
      }
      return data;
    }
  }

  // Handlers go in before anything runs: as PID 1 in a container the process
  // would otherwise ignore SIGTERM until Docker kills it.
  const stopping = new AbortController();
  let polling = false;

  const metrics = createWorkerMetrics({
    pollIntervalMs: pollMs,
    votingBlockedUntil: () => worker.votingBlockedUntil,
  });

  const worker = createWorker({
    stopping: stopping.signal,
    events: metrics.events,
    api,
    client,
    publicKey,
    heartbeatIntervalMs: heartbeatMs,
    pollIntervalMs: pollMs,
    replayConcurrency,
    retrievalRetryBudgetS,
    connectivityCheckUrl,
    internetCheckUrl,
  });

  handleStopSignals(stopping, (signal) => {
    // Still starting up: there is nothing to finish.
    if (!polling) {
      console.log(`[reexecutor-agent] ${signal} received, stopped`);
      process.exit(0);
    }
    const busy = worker.inProgress();
    console.log(
      `[reexecutor-agent] ${signal} received, stopping` +
        (busy.length ? `; waiting up to ${SHUTDOWN_GRACE_MS / 1000}s for submission #${busy.join(", #")}` : "")
    );
    // No more heartbeats, so the backend stops handing this worker seats.
    worker.stop();
  });

  console.log(`[reexecutor-agent] starting as ${publicKey}`);
  console.log(`[reexecutor-agent] replay engine: ${REPLAY_ENGINE}`);
  if (metricsPort !== undefined) {
    // Up before the first backend call, so /healthz answers 503 during startup.
    await startMetricsServer(metricsPort, metricsHost, metrics.health, metrics.registry);
    console.log(`[reexecutor-agent] health and metrics on http://${metricsHost}:${metricsPort}`);
  }
  await warnIfProbePrivateAndNoInternet(connectivityCheckUrl, internetCheckUrl);
  if (isInsecureBackendUrl(backendUrl)) {
    console.warn(
      `[reexecutor-agent] BACKEND_URL is plain http to a public host (${backendUrl}) — a challenge fetched over it can be swapped on the path. Prefer https.`
    );
  }
  // Fail fast on a server we cannot trust, before the first login signs anything.
  const sep10 = await sep10Config();
  console.log(
    `[reexecutor-agent] SEP-10 server key ${sep10.serverKey.slice(0, 8)}… home domain ${sep10.homeDomain} web-auth domain ${sep10.webAuthDomain}`
  );
  await verifyBackendConfig(backendUrl, contractId, networkPassphrase);
  // Mirrors this account's real on-chain stake into the backend, so an
  // account staked by script (or long ago) is assignable without re-staking.
  const reexecutor = await worker.sync();
  console.log(
    `[reexecutor-agent] reexecutor_id=${reexecutor.id} stake=${reexecutor.stake_amount} stroops active=${reexecutor.active} approved=${reexecutor.approved}`
  );
  if (!reexecutor.active) {
    console.warn("[reexecutor-agent] stake is below the on-chain floor — no work will be assigned until it is topped up");
  }
  if (!reexecutor.approved) {
    console.warn("[reexecutor-agent] not approved as a voter — on a deployment with the allow-list on, no work is assigned until the admin approves this account");
  }

  polling = true;
  // A replay can run for minutes; the assignment poll cannot, so liveness
  // is reported on its own timer. A backend that predates the endpoint
  // answers 404 and the poll keeps the worker online as before.
  if (!once) worker.startHeartbeat();
  const finished = await runUntilStopped({
    pollOnce: () => worker.pollOnce(),
    pollMs,
    stopping: stopping.signal,
    once,
    onPollError: (err) => {
      if (once) throw err;
      console.error(`${tag} poll failed, will retry:`, (err as Error).message);
    },
  });
  if (!stopping.signal.aborted) {
    // --once runs from cron or CI, where the exit code is all anyone sees: an
    // assignment that failed or was postponed in that poll fails the run.
    const failed = once ? worker.failedInLastPoll() : [];
    if (failed.length > 0) {
      console.error(
        `${tag} --once: ${failed.length} assignment(s) failed or were postponed, not voted: submission #${failed.join(", #")}`
      );
      process.exitCode = 1;
    }
    return;
  }
  worker.stop();
  if (!finished) {
    const busy = worker.inProgress();
    console.warn(
      `[reexecutor-agent] not finished after ${SHUTDOWN_GRACE_MS / 1000}s, abandoning ` +
        (busy.length ? `submission #${busy.join(", #")} (a vote already sent may still land)` : "the poll in progress")
    );
  }
  console.log("[reexecutor-agent] stopped");
  // Explicit: abandoned work would otherwise keep the process alive.
  process.exit(0);
}

const isMain =
  process.argv[1] !== undefined &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
