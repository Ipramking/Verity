/**
 * The decisions behind every bonded vote: what to re-execute, what counts as the
 * submission's fault, what to send on-chain and when to stop. Importing this
 * module reads no environment, exits nothing and opens no connection;
 * index.ts wires in the real dependencies.
 */
import { createHash } from "node:crypto";
import type { SubmissionRecord } from "escrow-gate";
import { contractErrorName } from "./contract-errors.js";
import { ReplayInfrastructureError, runDeterministicFunction } from "./sandbox/runner.js";
import {
  decideRetrievalTargetUnreachable,
  defaultInternetCheckUrl,
  hasConnectivity,
  RetrievalHostError,
  RetrievalTransientError,
  runRetrieval,
  type ConnectivityResult,
} from "./sandbox/retrieval.js";
import { NO_OUTPUT_HASH, voteMatches } from "./vote.js";
import { startHeartbeat, type Heartbeat } from "./heartbeat.js";
import { verifiedArtifact, extractArtifactHash } from "./artifact.js";
import type { WorkerEvents } from "./metrics.js";

const DEFAULT_VOTING_BLOCK_MS = 60_000;
const DEFAULT_RESYNC_COOLDOWN_MS = 60_000;
const MAX_BACKOFF_MS = 60_000;

/** A retrieval that has not settled yet: nothing is voted before `giveUpAtMs`,
 * and one attempt must still run at that moment. */
class RetrievalInconclusiveError extends Error {
  constructor(
    message: string,
    readonly giveUpAtMs: number,
    readonly retryAfterMs: number | undefined
  ) {
    super(message);
  }
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string
  ) {
    super(message);
  }
}

/** True when the backend rejected a request with 403 or 404 — meaning this
 * worker's cached `reexecutor.id` row no longer exists on the backend (e.g.
 * after a database reset or redeploy). */
export function isNotRecognised(err: unknown): boolean {
  if (typeof err === "object" && err !== null && "status" in err) {
    const status = (err as { status?: unknown }).status;
    if (status === 403 || status === 404) return true;
  }
  if (err instanceof Error) {
    return /(?:\bHTTP\s+|->\s*|\bstatus\s*[:=]?\s*|^)(403|404)\b/.test(err.message);
  }
  return false;
}

export type ApiFn = <T>(path: string, init?: { method?: string; body?: unknown }) => Promise<T>;

export interface Assignment {
  function_ref: string | null;
  input_ref: string | null;
  chain_submission_id: string;
}

export interface ReexecutorSyncRow {
  id: string;
  active: boolean;
  approved: boolean;
  stake_amount: string;
}

export type SubmissionLike = Pick<
  SubmissionRecord,
  "finalized" | "task_type" | "claimed_output_hash" | "input_hash" | "challenge_window_s" | "submitted_at"
>;

export interface EscrowGateLike {
  get_submission: (args: { id: bigint }) => Promise<{ result: SubmissionLike | undefined | null }>;
  /** Only used to order work on challenged submissions by their deadline. */
  get_challenge?: (args: { id: bigint }) => Promise<{ result: { opened_at: bigint } | undefined | null }>;
  attest_replay: (args: {
    reexecutor: string;
    submission_id: bigint;
    output_hash: Buffer;
    matched: boolean;
  }) => Promise<{
    signAndSend: () => Promise<{
      result?: { unwrap?: () => unknown };
      sendTransactionResponse?: { hash?: string };
    }>;
  }>;
}

export interface WorkerOptions {
  api: ApiFn;
  client: EscrowGateLike;
  publicKey: string;
  initialReexecutorId?: string;
  heartbeatIntervalMs?: number;
  votingBlockMs?: number;
  /** Base of the per-submission retry backoff. */
  pollIntervalMs?: number;
  /** Assignments worked on at the same time. Votes are still sent one at a time. */
  replayConcurrency?: number;
  /** Source of backoff jitter, in [0, 1). */
  random?: () => number;
  /** Once aborted, no further assignment is started. */
  stopping?: AbortSignal;
  /** Counts what the worker does, for the metrics endpoint. */
  events?: WorkerEvents;
  resyncCooldownMs?: number;
  retrievalRetryBudgetS?: number;
  connectivityCheckUrl?: string;
  /** Public endpoint that proves internet access when `connectivityCheckUrl` is a private address. */
  internetCheckUrl?: string;
  now?: () => number;
  reExecute?: (a: Assignment, record: SubmissionLike) => Promise<{ outputHash: string; engine: string }>;
  /** The sandbox, the retrieval client, the connectivity probe and the log.
   * Each defaults to the real one; tests pass fakes. */
  runDeterministicFunction?: (functionSource: string, input: unknown) => Promise<{ outputHash: string; engine: string }>;
  runRetrieval?: (spec: Parameters<typeof runRetrieval>[0]) => Promise<{ outputHash: string; engine: string }>;
  hasConnectivity?: (url: string) => Promise<ConnectivityResult>;
  log?: Pick<Console, "log" | "warn" | "error">;
}

export interface ReexecutorWorker {
  readonly reexecutorId: string;
  readonly votingBlockedUntil: number;
  sync: () => Promise<ReexecutorSyncRow>;
  resync: () => Promise<ReexecutorSyncRow | null>;
  pollOnce: () => Promise<void>;
  /** Submissions whose assignment failed or was postponed in the latest
   * `pollOnce` (an inconclusive retrieval included), in the order they failed.
   * Each is retried on a later poll. */
  failedInLastPoll: () => string[];
  /** Submissions being worked on right now. */
  inProgress: () => string[];
  beat: () => Promise<void>;
  startHeartbeat: () => Heartbeat;
  stop: () => void;
}

const noOutput = (why: string) => ({ outputHash: NO_OUTPUT_HASH, engine: why });

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

export function createWorker(options: WorkerOptions): ReexecutorWorker {
  const {
    api,
    client,
    publicKey,
    heartbeatIntervalMs = 15_000,
    votingBlockMs = DEFAULT_VOTING_BLOCK_MS,
    pollIntervalMs = 3000,
    replayConcurrency = 1,
    random = Math.random,
    stopping,
    events,
    resyncCooldownMs = DEFAULT_RESYNC_COOLDOWN_MS,
    retrievalRetryBudgetS = 120,
    connectivityCheckUrl = process.env.CONNECTIVITY_CHECK_URL ?? process.env.SOROBAN_RPC_URL ?? "https://soroban-testnet.stellar.org",
    internetCheckUrl = process.env.INTERNET_CHECK_URL ??
      defaultInternetCheckUrl(process.env.NETWORK_PASSPHRASE ?? "Test SDF Network ; September 2015"),
    now = Date.now,
    log = console,
  } = options;
  const replay = options.runDeterministicFunction ?? runDeterministicFunction;
  const retrieve = options.runRetrieval ?? runRetrieval;
  const probe = options.hasConnectivity ?? hasConnectivity;
  const usesRealClock = options.now === undefined;
  const tag = `[reexecutor ${publicKey.slice(0, 8)}]`;

  let reexecutorId = options.initialReexecutorId ?? "";
  let lastResyncAt: number | null = null;
  let resyncInFlight: Promise<ReexecutorSyncRow | null> | null = null;

  /** Submissions this process has already voted on. The backend keeps listing
   * an assignment until its indexer sees our ReplayAttested event a few
   * seconds later; without this we would re-run and re-send in the meantime.
   * Entries live only while the backend still lists the assignment (see
   * `pruneToListed`). */
  const attested = new Set<string>();

  /** When this process first failed to reach a submission's retrieval target.
   * Entries live only while the backend still lists the assignment (see
   * `pruneToListed`). */
  const firstUnreachableAt = new Map<string, number>();

  /** Submissions being worked on right now. */
  const running = new Set<string>();

  /** Retry state and deadline per submission. Only the deadline is remembered
   * from the chain; everything that can change is read again before acting.
   * Entries live only while the backend still lists the assignment (see
   * `pruneToListed`). */
  const schedule = new Map<string, { nextAttemptAt: number; attempts: number; deadline?: number }>();

  function entryFor(id: string) {
    let entry = schedule.get(id);
    if (!entry) schedule.set(id, (entry = { nextAttemptAt: 0, attempts: 0 }));
    return entry;
  }

  /** Set when the contract says this account may not vote at all (stake below
   * the floor, or not approved). Replaying is pointless until that changes, so
   * work and liveness reporting are paused for a while instead of being retried
   * every poll. */
  let votingBlockedUntil = 0;
  let blockTimer: ReturnType<typeof setTimeout> | null = null;
  let heartbeat: Heartbeat | null = null;

  function clearBlockTimer() {
    if (blockTimer !== null) {
      clearTimeout(blockTimer);
      blockTimer = null;
    }
  }

  function scheduleHeartbeatResume(delayMs: number) {
    clearBlockTimer();
    if (heartbeat === null) return;
    blockTimer = setTimeout(() => {
      blockTimer = null;
      if (usesRealClock || now() >= votingBlockedUntil) {
        votingBlockedUntil = 0;
        heartbeat?.start();
      } else {
        scheduleHeartbeatResume(Math.max(1, votingBlockedUntil - now()));
      }
    }, Math.max(0, delayMs));
    blockTimer.unref();
  }

  function blockVoting() {
    votingBlockedUntil = now() + votingBlockMs;
    heartbeat?.stop();
    scheduleHeartbeatResume(votingBlockMs);
  }

  async function sync(): Promise<ReexecutorSyncRow> {
    const { reexecutor } = await api<{
      reexecutor: ReexecutorSyncRow;
    }>("/v1/reexecutors/sync", { method: "POST" });
    reexecutorId = reexecutor.id;
    return reexecutor;
  }

  /** Rate-limited re-sync (at most once per `resyncCooldownMs`) triggered when
   * the assignments or heartbeat endpoint stops recognising `reexecutorId`. */
  async function resync(): Promise<ReexecutorSyncRow | null> {
    if (resyncInFlight) return resyncInFlight;
    const currentNow = now();
    if (lastResyncAt !== null && currentNow - lastResyncAt < resyncCooldownMs) {
      return null;
    }
    lastResyncAt = currentNow;
    resyncInFlight = sync().finally(() => {
      resyncInFlight = null;
    });
    return resyncInFlight;
  }

  async function fetchArtifact(ref: string): Promise<Buffer> {
    const contentHash = extractArtifactHash(ref);
    const { content_base64 } = await api<{ content_base64: string }>(`/v1/artifacts/${contentHash}`);
    return verifiedArtifact(ref, content_base64);
  }

  /**
   * Re-derives the output from the submission's own declared artifacts.
   *
   * A vote is bonded and irreversible, so the line between two kinds of
   * failure is the whole job here:
   *  - the *submission's* fault (it throws, exceeds the sandbox's limits, its
   *    spec is malformed, its target answers differently) resolves to a
   *    mismatch — an agent must not dodge a slash by submitting work that
   *    cannot be replayed;
   *  - *this worker's* trouble (backend or network unreachable, sandbox could
   *    not run on this host) throws instead. Nothing is voted and the
   *    assignment is retried on the next poll.
   *
   * What the agent committed to is read from the contract, not from the
   * backend: the task type, and the hash the input must have.
   */
  async function defaultReExecute(
    a: Assignment,
    record: SubmissionLike
  ): Promise<{ outputHash: string; engine: string }> {
    if (!a.input_ref) return noOutput("none (no input artifact declared)");
    const inputBytes = await fetchArtifact(a.input_ref);
    if (createHash("sha256").update(inputBytes).digest("hex") !== hex(record.input_hash)) {
      // Not the agent's doing: the contract holds the right hash, the backend
      // handed over something else. Refuse to vote on the wrong input.
      throw new Error("backend served an input artifact that does not match the on-chain input_hash");
    }

    if (record.task_type.tag === "Retrieval") {
      let spec;
      try {
        spec = JSON.parse(inputBytes.toString("utf8"));
      } catch {
        return noOutput("retrieval failed: the request spec is not JSON");
      }
      try {
        return await retrieve(spec);
      } catch (err) {
        // No route from this host to the target's address family: our
        // limitation, like a ReplayInfrastructureError. Nothing is voted.
        if (err instanceof RetrievalHostError) throw err;
        const message = (err as Error).message;
        if (!(err instanceof RetrievalTransientError)) return noOutput(`retrieval failed: ${message}`);
        events?.retrievalTransient();

        const nowS = now() / 1000;
        const first = firstUnreachableAt.get(a.chain_submission_id) ?? nowS;
        firstUnreachableAt.set(a.chain_submission_id, first);
        const budget = Math.min(retrievalRetryBudgetS, Number(record.challenge_window_s) / 2);
        const giveUpAt = Math.max(Number(record.submitted_at), first) + budget;
        if (nowS < giveUpAt) {
          throw new RetrievalInconclusiveError(
            `retrieval inconclusive (${message}); retrying for another ${Math.ceil(giveUpAt - nowS)}s before judging`,
            Math.ceil(giveUpAt * 1000),
            err.retryAfterMs
          );
        }
        return await decideRetrievalTargetUnreachable({
          message,
          budget,
          connectivityUrl: connectivityCheckUrl,
          internetUrl: internetCheckUrl,
          probe,
        });
      }
    }

    if (!a.function_ref) return noOutput("none (no function artifact declared)");
    const functionSource = (await fetchArtifact(a.function_ref)).toString("utf8");
    let input: unknown;
    try {
      input = JSON.parse(inputBytes.toString("utf8"));
    } catch {
      return noOutput("replay failed: the input artifact is not JSON");
    }
    try {
      return await replay(functionSource, input);
    } catch (err) {
      if (err instanceof ReplayInfrastructureError) {
        events?.replayInfrastructureError();
        throw err;
      }
      return noOutput(`replay failed: ${(err as Error).message}`);
    }
  }

  const reExecute = options.reExecute ?? defaultReExecute;

  async function readSubmission(id: string): Promise<SubmissionLike> {
    const record = (await client.get_submission({ id: BigInt(id) })).result;
    if (!record) throw new Error("submission is not on-chain (yet)");
    return record;
  }

  /** When votes on a submission stop counting, in chain seconds: the end of its
   * window, or of its challenge once the window has closed. Infinity when
   * neither can still happen, so it never delays work that can. */
  async function deadlineOf(id: string, record: SubmissionLike): Promise<number> {
    const windowS = Number(record.challenge_window_s);
    const windowEnd = Number(record.submitted_at) + windowS;
    if (now() / 1000 < windowEnd) return windowEnd;
    const challenge = (await client.get_challenge?.({ id: BigInt(id) }))?.result;
    return challenge ? Number(challenge.opened_at) + windowS : Infinity;
  }

  /** Schedules the next try of a failed assignment: exponential backoff with
   * jitter, or the target's Retry-After when that is longer. */
  function postpone(id: string, err: unknown) {
    const entry = entryFor(id);
    entry.attempts++;
    const exponential = Math.min(MAX_BACKOFF_MS, pollIntervalMs * 2 ** entry.attempts);
    let delay = exponential * (0.8 + 0.2 * random());
    // Never back off past the time left to vote.
    const leftMs = (entry.deadline ?? Infinity) * 1000 - now();
    if (leftMs > 0) delay = Math.min(delay, Math.max(pollIntervalMs, leftMs / 2));
    if (err instanceof RetrievalInconclusiveError) {
      delay = Math.max(delay, err.retryAfterMs ?? 0);
      entry.nextAttemptAt = Math.min(now() + delay, err.giveUpAtMs);
    } else {
      entry.nextAttemptAt = now() + delay;
    }
  }

  /** Votes from this account go out one at a time: two transactions built at
   * once would claim the same sequence number. */
  let lastVote: Promise<unknown> = Promise.resolve();
  function oneVoteAtATime<T>(send: () => Promise<T>): Promise<T> {
    const turn = lastVote.then(send);
    lastVote = turn.catch(() => {});
    return turn;
  }

  async function processAssignment(a: Assignment, record: SubmissionLike) {
    if (record.finalized) {
      attested.add(a.chain_submission_id);
      firstUnreachableAt.delete(a.chain_submission_id);
      schedule.delete(a.chain_submission_id);
      return;
    }

    const taskType = record.task_type.tag.toLowerCase();
    log.log(`${tag} re-executing ${taskType} submission #${a.chain_submission_id}`);
    const startedAt = now();
    const { outputHash, engine } = await reExecute(a, record).finally(() =>
      events?.replayFinished(taskType, (now() - startedAt) / 1000)
    );
    const claimed = hex(record.claimed_output_hash);
    const matched = voteMatches(outputHash, claimed);
    log.log(`${tag}   engine=${engine}`);
    log.log(`${tag}   output=${outputHash} claimed=${claimed} matched=${matched}`);

    try {
      const sent = await oneVoteAtATime(async () => {
        const tx = await client.attest_replay({
          reexecutor: publicKey,
          submission_id: BigInt(a.chain_submission_id),
          output_hash: Buffer.from(outputHash, "hex"),
          matched,
        });
        const result = await tx.signAndSend();
        result.result?.unwrap?.();
        return result;
      });
      events?.voteSent(taskType, matched);
      log.log(`${tag}   attest_replay tx: ${sent.sendTransactionResponse?.hash ?? "(confirmed)"}`);
    } catch (err) {
      const code = /Error\(Contract, #(\d+)\)/.exec((err as Error).message ?? "")?.[1];
      events?.voteRefused(code ?? "other");
      const reason = contractErrorName(err);
      if (reason === "ReexecutorNotActive" || reason === "ReexecutorNotApproved") {
        blockVoting();
        log.warn(
          `${tag}   EscrowGate refused the vote: this account is ${reason === "ReexecutorNotActive" ? "not active (stake below the floor)" : "not approved as a voter"}. Pausing work for 60s.`
        );
        await sync().catch((syncErr) =>
          log.warn(`${tag}   sync after vote refusal failed:`, (syncErr as Error).message)
        );
        return;
      }
      // AlreadyAttested: our vote is already on-chain. ChallengeWindowClosed:
      // the submission was finalized before we got to it, or its window closed
      // with no challenge open, after which the contract takes no more votes on
      // it. Either way there is nothing left for us to do for this submission,
      // and retrying would never succeed.
      if (reason !== "AlreadyAttested" && reason !== "ChallengeWindowClosed") throw err;
      log.log(`${tag}   nothing to do (already attested, or too late to vote)`);
    }
    attested.add(a.chain_submission_id);
    firstUnreachableAt.delete(a.chain_submission_id);
    schedule.delete(a.chain_submission_id);
  }

  /** Drops per-submission state for everything the backend no longer lists, so
   * a worker that runs for weeks only holds state for its current assignments.
   * Safe even if a pruned id is listed again later: `attest_replay` then fails
   * with #23 AlreadyAttested, which `processAssignment` already treats as
   * nothing to do, so the worst case is one redundant RPC call, never a second
   * vote. */
  function pruneToListed(listed: ReadonlySet<string>) {
    for (const id of attested) if (!listed.has(id)) attested.delete(id);
    for (const id of firstUnreachableAt.keys()) if (!listed.has(id)) firstUnreachableAt.delete(id);
    for (const id of schedule.keys()) if (!listed.has(id)) schedule.delete(id);
  }

  function failed(id: string, err: unknown) {
    postpone(id, err);
    failedThisPoll.add(id);
    log.error(`${tag}   assignment #${id} failed, will retry:`, (err as Error).message);
  }

  /** Runs the assignments that are due, the closest deadline first. */
  async function work(listed: Assignment[]) {
    const due = [...new Map(listed.map((a) => [a.chain_submission_id, a])).values()].filter(
      ({ chain_submission_id: id }) => !attested.has(id) && (schedule.get(id)?.nextAttemptAt ?? 0) <= now()
    );
    // Deadlines come from the chain, so submissions seen for the first time are
    // read before anything is ordered.
    const fresh = new Map<string, { record: SubmissionLike; at: number }>();
    const queue: Assignment[] = [];
    for (const a of due) {
      if (now() < votingBlockedUntil || stopping?.aborted) return;
      const id = a.chain_submission_id;
      const entry = entryFor(id);
      try {
        if (entry.deadline === undefined || entry.deadline * 1000 <= now()) {
          const record = await readSubmission(id);
          fresh.set(id, { record, at: now() });
          entry.deadline = await deadlineOf(id, record);
        }
        queue.push(a);
      } catch (err) {
        failed(id, err);
      }
    }
    const deadline = (a: Assignment) => schedule.get(a.chain_submission_id)?.deadline ?? Infinity;
    // `||`: two Infinity deadlines subtract to NaN and keep their order.
    queue.sort((a, b) => deadline(a) - deadline(b) || 0);

    const lane = async () => {
      for (let a = queue.shift(); a; a = queue.shift()) {
        if (now() < votingBlockedUntil || stopping?.aborted) return;
        const id = a.chain_submission_id;
        running.add(id);
        try {
          // A record older than one poll interval is read again: it may have
          // been finalized while other assignments ran.
          const seen = fresh.get(id);
          await processAssignment(a, seen && now() - seen.at < pollIntervalMs ? seen.record : await readSubmission(id));
        } catch (err) {
          failed(id, err);
        } finally {
          running.delete(id);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.floor(replayConcurrency)) }, lane));
  }

  /** Reset at the start of every poll; read by `--once` to set the exit code. */
  let failedThisPoll = new Set<string>();

  async function pollOnce() {
    failedThisPoll = new Set();
    // While voting is blocked, skip the assignment poll as well as the
    // heartbeat so the backend does not keep refreshing last_seen_at and
    // handing quorum seats to a worker that cannot cast a vote.
    if (now() < votingBlockedUntil || stopping?.aborted) return;
    clearBlockTimer();
    heartbeat?.start();

    let replay_assignments: Assignment[];
    let spot_check_assignments: Assignment[];
    if (!reexecutorId) {
      await sync().catch((err) => {
        events?.pollFailed();
        throw err;
      });
    }
    try {
      ({ replay_assignments, spot_check_assignments } = await api<{
        replay_assignments: Assignment[];
        spot_check_assignments: Assignment[];
      }>(`/v1/reexecutors/${reexecutorId}/assignments`));
    } catch (err) {
      events?.pollFailed();
      if (isNotRecognised(err)) {
        await resync();
        return;
      }
      throw err;
    }
    // Only after a successful fetch: if `api` throws, nothing is pruned.
    const listed = new Set([...replay_assignments, ...spot_check_assignments].map((a) => a.chain_submission_id));
    pruneToListed(listed);
    events?.pollSucceeded(listed.size);
    // A sampled spot-check and a full replay are the same job for the worker:
    // re-derive the output, then put a bonded vote on-chain.
    await work([...replay_assignments, ...spot_check_assignments]);
  }

  async function beat(): Promise<void> {
    if (now() < votingBlockedUntil) return;
    if (!reexecutorId) {
      await resync();
      return;
    }
    try {
      await api<unknown>(`/v1/reexecutors/${reexecutorId}/heartbeat`, { method: "POST" });
      events?.heartbeatSent(true);
    } catch (err) {
      // Every failure is counted; the log reports only the first of a run.
      events?.heartbeatSent(false);
      if (isNotRecognised(err)) {
        await resync();
        return;
      }
      throw err;
    }
  }

  function ensureHeartbeat(): Heartbeat {
    if (heartbeat === null) {
      heartbeat = startHeartbeat(
        beat,
        heartbeatIntervalMs,
        (err) => log.warn(`${tag} heartbeat failed (the assignment poll still reports liveness):`, err.message)
      );
    }
    if (now() < votingBlockedUntil) {
      heartbeat.stop();
      scheduleHeartbeatResume(votingBlockedUntil - now());
    } else {
      heartbeat.start();
    }
    return heartbeat;
  }

  function stop() {
    clearBlockTimer();
    heartbeat?.stop();
    heartbeat = null;
  }

  return {
    get reexecutorId() {
      return reexecutorId;
    },
    get votingBlockedUntil() {
      return votingBlockedUntil;
    },
    sync,
    resync,
    pollOnce,
    failedInLastPoll: () => [...failedThisPoll],
    inProgress: () => [...running],
    beat,
    startHeartbeat: ensureHeartbeat,
    stop,
  };
}
