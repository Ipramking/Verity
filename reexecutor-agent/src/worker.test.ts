import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { ReplayInfrastructureError } from "./sandbox/runner.js";
import { RetrievalHostError, RetrievalTransientError } from "./sandbox/retrieval.js";
import { NO_OUTPUT_HASH } from "./vote.js";
import { createWorker, type Assignment, type SubmissionLike, type WorkerOptions } from "./worker.js";

const PUBLIC_KEY = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const OUTPUT_HASH = "b".repeat(64);

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest();
const INPUT = Buffer.from(JSON.stringify({ n: 42 }));
const FUNCTION = Buffer.from("return { result: input.n * 2 };");
const SPEC = Buffer.from(JSON.stringify({ url: "https://example.com/api" }));

function submission(input: Buffer, overrides: Partial<SubmissionLike> = {}): SubmissionLike {
  return {
    finalized: false,
    task_type: { tag: "Deterministic", values: undefined },
    claimed_output_hash: Buffer.from("a".repeat(64), "hex"),
    input_hash: sha256(input),
    challenge_window_s: 3600n,
    submitted_at: 1000n,
    ...overrides,
  };
}

interface Scenario {
  /** Bytes of the input artifact named by the assignment's ref. */
  input?: Buffer;
  /** What the backend actually serves for the input ref. */
  servedInput?: Buffer;
  record?: Partial<SubmissionLike>;
  /** The backend has no input artifact: its GET answers 404. */
  missingInput?: boolean;
  attestError?: string;
  options?: Partial<WorkerOptions>;
}

/** A worker over a fake backend, a fake contract and a fake clock. */
function harness(scenario: Scenario = {}) {
  const input = scenario.input ?? INPUT;
  const artifacts = new Map<string, Buffer>([
    [sha256(input).toString("hex"), scenario.servedInput ?? input],
    [sha256(FUNCTION).toString("hex"), FUNCTION],
  ]);
  if (scenario.missingInput) artifacts.delete(sha256(input).toString("hex"));
  const assignment: Assignment = {
    chain_submission_id: "1",
    input_ref: sha256(input).toString("hex"),
    function_ref: sha256(FUNCTION).toString("hex"),
  };

  const state = {
    nowMs: 1_050_000,
    listed: [assignment] as Assignment[],
    pollFails: false,
    reads: 0,
    errors: [] as string[],
    votes: [] as Array<{ id: bigint; outputHash: string; matched: boolean }>,
  };

  const worker = createWorker({
    publicKey: PUBLIC_KEY,
    initialReexecutorId: "rex-1",
    retrievalRetryBudgetS: 120,
    connectivityCheckUrl: "https://control.example",
    internetCheckUrl: "https://internet.example",
    now: () => state.nowMs,
    log: {
      log: () => {},
      warn: () => {},
      error: (...args: unknown[]) => state.errors.push(args.join(" ")),
    },
    runDeterministicFunction: async () => ({ outputHash: OUTPUT_HASH, engine: "fake-sandbox" }),
    runRetrieval: async () => ({ outputHash: OUTPUT_HASH, engine: "fake-retrieval" }),
    hasConnectivity: async () => ({ reachable: true, public: true }),
    client: {
      get_submission: async () => {
        state.reads++;
        return { result: submission(input, scenario.record) };
      },
      attest_replay: async ({ submission_id, output_hash, matched }) => {
        if (scenario.attestError) throw new Error(scenario.attestError);
        state.votes.push({ id: submission_id, outputHash: output_hash.toString("hex"), matched });
        return { signAndSend: async () => ({ result: { unwrap: () => {} }, sendTransactionResponse: { hash: "tx" } }) };
      },
    },
    api: async <T>(path: string): Promise<T> => {
      if (path === "/v1/reexecutors/rex-1/assignments") {
        if (state.pollFails) throw new Error("network down");
        return { replay_assignments: state.listed, spot_check_assignments: [] } as T;
      }
      if (path === "/v1/reexecutors/sync") {
        return { reexecutor: { id: "rex-1", active: true, approved: true, stake_amount: "1" } } as T;
      }
      const hash = /^\/v1\/artifacts\/([0-9a-f]{64})$/.exec(path)?.[1];
      const bytes = hash ? artifacts.get(hash) : undefined;
      if (bytes) return { content_base64: bytes.toString("base64") } as T;
      if (hash) throw new Error(`GET ${path} failed: HTTP 404`);
      throw new Error(`unexpected API call: ${path}`);
    },
    ...scenario.options,
  });

  return { worker, state };
}

const retrieval = (overrides: Partial<SubmissionLike> = {}): Partial<SubmissionLike> => ({
  task_type: { tag: "Retrieval", values: undefined },
  ...overrides,
});

const unreachable = async () => {
  throw new RetrievalTransientError("gateway timeout HTTP 504");
};

describe("worker assignment and vote logic", () => {
  it("casts a matching vote when the replayed output equals the claim", async () => {
    const { worker, state } = harness({ record: { claimed_output_hash: Buffer.from(OUTPUT_HASH, "hex") } });
    await worker.pollOnce();
    assert.deepEqual(state.votes, [{ id: 1n, outputHash: OUTPUT_HASH, matched: true }]);
  });

  it("refuses to vote when the input bytes do not match the on-chain input_hash", async () => {
    // The served bytes are consistent with their own ref but not with the chain.
    const { worker, state } = harness({ record: { input_hash: Buffer.alloc(32, 7) } });
    await worker.pollOnce();
    assert.equal(state.votes.length, 0);
    assert.match(state.errors.join("\n"), /does not match the on-chain input_hash/);
  });

  it("refuses to vote when the backend serves bytes that do not match the artifact ref", async () => {
    const { worker, state } = harness({ servedInput: Buffer.from("corrupted input data") });
    await worker.pollOnce();
    assert.equal(state.votes.length, 0);
    assert.match(state.errors.join("\n"), /whose sha256 is/);
  });

  it("votes mismatch with NO_OUTPUT_HASH when a deterministic input is not JSON", async () => {
    const { worker, state } = harness({ input: Buffer.from("invalid json {{{") });
    await worker.pollOnce();
    assert.deepEqual(state.votes, [{ id: 1n, outputHash: NO_OUTPUT_HASH, matched: false }]);
  });

  it("votes mismatch with NO_OUTPUT_HASH when a retrieval spec is not JSON", async () => {
    const { worker, state } = harness({ input: Buffer.from("not a spec"), record: retrieval() });
    await worker.pollOnce();
    assert.deepEqual(state.votes, [{ id: 1n, outputHash: NO_OUTPUT_HASH, matched: false }]);
  });

  it("does not vote on a transient retrieval failure before giveUpAt", async () => {
    const { worker, state } = harness({
      input: SPEC,
      record: retrieval(),
      options: { runRetrieval: unreachable },
    });
    await worker.pollOnce();
    assert.equal(state.votes.length, 0);
    assert.match(state.errors.join("\n"), /retrying for another 120s/);
  });

  it("votes mismatch after giveUpAt when this host has connectivity", async () => {
    const { worker, state } = harness({
      input: SPEC,
      record: retrieval(),
      options: { runRetrieval: unreachable },
    });
    await worker.pollOnce();
    state.nowMs += 119_000;
    await worker.pollOnce();
    assert.equal(state.votes.length, 0);
    state.nowMs += 1_000;
    await worker.pollOnce();
    assert.deepEqual(state.votes, [{ id: 1n, outputHash: NO_OUTPUT_HASH, matched: false }]);
  });

  it("does not vote after giveUpAt when this host has no connectivity", async () => {
    const { worker, state } = harness({
      input: SPEC,
      record: retrieval(),
      options: { runRetrieval: unreachable, hasConnectivity: async () => ({ reachable: false, public: false }) },
    });
    await worker.pollOnce();
    state.nowMs += 200_000;
    await worker.pollOnce();
    assert.equal(state.votes.length, 0);
    assert.match(state.errors.join("\n"), /no outbound connectivity; not voting/);
  });

  it("never votes on a RetrievalHostError, however long it lasts and with connectivity", async () => {
    const { worker, state } = harness({
      input: SPEC,
      record: retrieval(),
      options: {
        runRetrieval: async () => {
          throw new RetrievalHostError("this host has no route to the target");
        },
      },
    });
    await worker.pollOnce();
    state.nowMs += 10_000_000;
    await worker.pollOnce();
    assert.equal(state.votes.length, 0);
    assert.match(state.errors.join("\n"), /no route to the target/);
  });

  it("caps the retry budget at half the challenge window", async () => {
    const { worker, state } = harness({
      input: SPEC,
      record: retrieval({ challenge_window_s: 60n }),
      options: { runRetrieval: unreachable },
    });
    await worker.pollOnce();
    assert.match(state.errors.join("\n"), /retrying for another 30s/);
    state.nowMs += 30_000;
    await worker.pollOnce();
    assert.equal(state.votes.length, 1);
  });

  it("counts the retry budget from submitted_at when that is later than the first failure", async () => {
    const { worker, state } = harness({
      input: SPEC,
      record: retrieval({ submitted_at: 2000n }),
      options: { runRetrieval: unreachable },
    });
    await worker.pollOnce(); // first failure at t=1050, giveUpAt = 2000 + 120
    state.nowMs = 2_119_000;
    await worker.pollOnce();
    assert.equal(state.votes.length, 0);
    state.nowMs = 2_120_000;
    await worker.pollOnce();
    assert.equal(state.votes.length, 1);
  });

  it("votes mismatch with NO_OUTPUT_HASH on a guest error", async () => {
    const { worker, state } = harness({
      options: {
        runDeterministicFunction: async () => {
          throw new Error("guest threw");
        },
      },
    });
    await worker.pollOnce();
    assert.deepEqual(state.votes, [{ id: 1n, outputHash: NO_OUTPUT_HASH, matched: false }]);
  });

  it("does not vote on a ReplayInfrastructureError", async () => {
    const { worker, state } = harness({
      options: {
        runDeterministicFunction: async () => {
          throw new ReplayInfrastructureError("host failed to spawn worker thread");
        },
      },
    });
    await worker.pollOnce();
    assert.equal(state.votes.length, 0);
    assert.match(state.errors.join("\n"), /host failed to spawn worker thread/);
  });

  for (const code of ["23", "32"]) {
    it(`marks the submission done on contract error #${code}`, async () => {
      const { worker, state } = harness({ attestError: `HostError: Error(Contract, #${code})` });
      await worker.pollOnce();
      await worker.pollOnce();
      assert.equal(state.reads, 1);
      assert.deepEqual(state.errors, []);
    });
  }

  it("retries after any other contract error", async () => {
    const { worker, state } = harness({ attestError: "HostError: Error(Contract, #99)" });
    await worker.pollOnce();
    state.nowMs += 60_000;
    await worker.pollOnce();
    assert.equal(state.reads, 2);
  });

  for (const code of ["20", "27"]) {
    it(`pauses voting for 60s on contract error #${code}`, async () => {
      const { worker, state } = harness({ attestError: `HostError: Error(Contract, #${code})` });
      await worker.pollOnce();
      assert.equal(worker.votingBlockedUntil, state.nowMs + 60_000);
      await worker.pollOnce();
      assert.equal(state.reads, 1);
      state.nowMs += 60_000;
      await worker.pollOnce();
      assert.equal(state.reads, 2);
      worker.stop();
    });
  }

  it("marks a finalized submission done without voting", async () => {
    const { worker, state } = harness({ record: { finalized: true } });
    await worker.pollOnce();
    await worker.pollOnce();
    assert.equal(state.votes.length, 0);
    assert.equal(state.reads, 1);
  });

  it("prunes per-submission state only after a successful poll", async () => {
    const { worker, state } = harness();
    await worker.pollOnce();
    assert.equal(state.reads, 1);
    const listed = state.listed;

    // A failed poll prunes nothing: submission 1 is still remembered as done.
    state.pollFails = true;
    await assert.rejects(() => worker.pollOnce(), /network down/);
    state.pollFails = false;
    await worker.pollOnce();
    assert.equal(state.reads, 1);

    // A successful poll that no longer lists it drops the state.
    state.listed = [];
    await worker.pollOnce();
    state.listed = listed;
    await worker.pollOnce();
    assert.equal(state.reads, 2);
  });
});

describe("failedInLastPoll (what --once exits on)", () => {
  it("is empty when the assignment was voted", async () => {
    const { worker, state } = harness({ record: { claimed_output_hash: Buffer.from(OUTPUT_HASH, "hex") } });
    await worker.pollOnce();
    assert.equal(state.votes.length, 1);
    assert.deepEqual(worker.failedInLastPoll(), []);
  });

  it("is empty when there was nothing to do", async () => {
    const { worker, state } = harness();
    state.listed = [];
    await worker.pollOnce();
    assert.deepEqual(worker.failedInLastPoll(), []);
  });

  it("names an assignment whose input artifact is missing (404)", async () => {
    const { worker, state } = harness({ missingInput: true });
    await worker.pollOnce();
    assert.equal(state.votes.length, 0);
    assert.match(state.errors.join("\n"), /assignment #1 failed, will retry:.*HTTP 404/);
    assert.deepEqual(worker.failedInLastPoll(), ["1"]);
  });

  it("names an inconclusive retrieval that will be retried", async () => {
    const { worker, state } = harness({ input: SPEC, record: retrieval(), options: { runRetrieval: unreachable } });
    await worker.pollOnce();
    assert.equal(state.votes.length, 0);
    assert.deepEqual(worker.failedInLastPoll(), ["1"]);
  });

  it("names an assignment whose chain read failed", async () => {
    const { worker } = harness({
      options: {
        client: {
          get_submission: async () => {
            throw new Error("rpc unreachable");
          },
          attest_replay: async () => {
            throw new Error("not reached");
          },
        },
      },
    });
    await worker.pollOnce();
    assert.deepEqual(worker.failedInLastPoll(), ["1"]);
  });

  it("starts empty on each poll", async () => {
    const { worker, state } = harness({ missingInput: true });
    await worker.pollOnce();
    assert.deepEqual(worker.failedInLastPoll(), ["1"]);
    state.listed = [];
    await worker.pollOnce();
    assert.deepEqual(worker.failedInLastPoll(), []);
  });
});
