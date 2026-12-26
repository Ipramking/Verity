import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { computeHealth, createWorkerMetrics, MetricsRegistry, startMetricsServer } from "./metrics.js";
import { REPLAY_ENGINE, ReplayInfrastructureError } from "./sandbox/runner.js";
import { RetrievalTransientError } from "./sandbox/retrieval.js";
import { startWorker } from "./worker-process.fixture.js";
import { createWorker, type WorkerOptions } from "./worker.js";

describe("MetricsRegistry", () => {
  it("renders valid Prometheus text for counters, gauges, and histograms", () => {
    const reg = new MetricsRegistry();
    reg.registerCounter("verity_reexecutor_polls_total", "Total poll attempts");
    reg.registerGauge("verity_reexecutor_assignments_pending", "Pending assignments count");
    reg.registerHistogram("verity_reexecutor_replay_duration_seconds", "Replay duration in seconds", [0.1, 1, 5]);

    reg.incCounter("verity_reexecutor_polls_total", { result: "ok" });
    reg.incCounter("verity_reexecutor_polls_total", { result: "error" }, 2);
    reg.setGauge("verity_reexecutor_assignments_pending", 3);
    reg.observeHistogram("verity_reexecutor_replay_duration_seconds", 0.5, { task_type: "deterministic" });

    const output = reg.render();

    assert(output.includes("# HELP verity_reexecutor_polls_total Total poll attempts"));
    assert(output.includes("# TYPE verity_reexecutor_polls_total counter"));
    assert(output.includes('verity_reexecutor_polls_total{result="ok"} 1'));
    assert(output.includes('verity_reexecutor_polls_total{result="error"} 2'));

    assert(output.includes("# HELP verity_reexecutor_assignments_pending Pending assignments count"));
    assert(output.includes("# TYPE verity_reexecutor_assignments_pending gauge"));
    assert(output.includes("verity_reexecutor_assignments_pending 3"));

    assert(output.includes("# HELP verity_reexecutor_replay_duration_seconds Replay duration in seconds"));
    assert(output.includes("# TYPE verity_reexecutor_replay_duration_seconds histogram"));
    assert(output.includes('verity_reexecutor_replay_duration_seconds_bucket{task_type="deterministic",le="0.1"} 0'));
    assert(output.includes('verity_reexecutor_replay_duration_seconds_bucket{task_type="deterministic",le="1"} 1'));
    assert(output.includes('verity_reexecutor_replay_duration_seconds_bucket{task_type="deterministic",le="5"} 1'));
    assert(output.includes('verity_reexecutor_replay_duration_seconds_bucket{task_type="deterministic",le="+Inf"} 1'));
    assert(output.includes('verity_reexecutor_replay_duration_seconds_sum{task_type="deterministic"} 0.5'));
    assert(output.includes('verity_reexecutor_replay_duration_seconds_count{task_type="deterministic"} 1'));
  });

  it("escapes label values correctly in Prometheus output", () => {
    const reg = new MetricsRegistry();
    reg.registerCounter("test_metric", "test");
    reg.incCounter("test_metric", { msg: 'line1\nline2 and "quotes" and \\backslashes\\' });

    const output = reg.render();
    assert(output.includes('test_metric{msg="line1\\nline2 and \\"quotes\\" and \\\\backslashes\\\\"} 1'));
  });
});

describe("computeHealth", () => {
  it("returns 200 when last poll was recent within 3x interval", () => {
    const now = 100_000;
    const res = computeHealth(
      {
        lastPollOkAt: 95_000,
        pollIntervalMs: 3_000, // threshold 9_000 -> 91_000
        votingBlockedUntil: 0,
        heartbeatFailing: false,
      },
      now
    );
    assert.equal(res.status, 200);
    assert.equal(res.body.healthy, true);
  });

  it("returns 503 when last poll is older than 3x interval", () => {
    const now = 100_000;
    const res = computeHealth(
      {
        lastPollOkAt: 85_000, // 15s ago, > 9s
        pollIntervalMs: 3_000,
        votingBlockedUntil: 0,
        heartbeatFailing: false,
      },
      now
    );
    assert.equal(res.status, 503);
    assert.equal(res.body.healthy, false);
  });

  it("returns 503 when no poll has completed yet", () => {
    const now = 100_000;
    const res = computeHealth(
      {
        lastPollOkAt: null,
        pollIntervalMs: 3_000,
        votingBlockedUntil: 0,
        heartbeatFailing: false,
      },
      now
    );
    assert.equal(res.status, 503);
    assert.equal(res.body.healthy, false);
  });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A worker over one fake submission, reporting into real metrics. */
function measured(overrides: Partial<WorkerOptions> & { retrieval?: boolean; attestError?: string } = {}) {
  const input = Buffer.from(JSON.stringify({ url: "https://example.com/" }));
  const ref = createHash("sha256").update(input).digest("hex");
  const state = { nowMs: 1_050_000, backendDown: false, heartbeatDown: false };
  const { retrieval, attestError, ...options } = overrides;
  const metrics = createWorkerMetrics({
    pollIntervalMs: 3000,
    votingBlockedUntil: () => worker.votingBlockedUntil,
    now: () => state.nowMs,
  });
  const worker = createWorker({
    publicKey: "GAAAAAAA",
    initialReexecutorId: "rex-1",
    events: metrics.events,
    now: () => state.nowMs,
    random: () => 1,
    log: { log: () => {}, warn: () => {}, error: () => {} },
    runDeterministicFunction: async () => ({ outputHash: "b".repeat(64), engine: "fake" }),
    client: {
      get_submission: async () => ({
        result: {
          finalized: false,
          task_type: { tag: retrieval ? "Retrieval" : "Deterministic", values: undefined },
          claimed_output_hash: Buffer.from("b".repeat(64), "hex"),
          input_hash: Buffer.from(ref, "hex"),
          challenge_window_s: 3600n,
          submitted_at: 1000n,
        },
      }),
      attest_replay: async () => {
        if (attestError) throw new Error(attestError);
        return { signAndSend: async () => ({}) };
      },
    },
    api: async <T>(path: string): Promise<T> => {
      if (path.endsWith("/heartbeat")) {
        if (state.heartbeatDown) throw new Error("heartbeat refused");
        return {} as T;
      }
      if (path.endsWith("/sync")) return { reexecutor: { id: "rex-1" } } as T;
      if (state.backendDown) throw new Error("network down");
      if (path.endsWith("/assignments")) {
        return {
          replay_assignments: [{ chain_submission_id: "1", input_ref: ref, function_ref: ref }],
          spot_check_assignments: [],
        } as T;
      }
      return { content_base64: input.toString("base64") } as T;
    },
    ...options,
  });
  const value = (line: string) => {
    const found = metrics.registry.render().split("\n").find((l) => l.startsWith(`${line} `));
    return found === undefined ? undefined : Number(found.slice(line.length + 1));
  };
  return { worker, metrics, state, value };
}

describe("what the worker counts", () => {
  it("counts polls, votes, replay time and the last successful poll", async () => {
    const { worker, state, value } = measured();
    assert.equal(value('verity_reexecutor_polls_total{result="ok"}'), 0);
    await worker.pollOnce();
    assert.equal(value('verity_reexecutor_polls_total{result="ok"}'), 1);
    assert.equal(value('verity_reexecutor_votes_total{task_type="deterministic",matched="true"}'), 1);
    assert.equal(value('verity_reexecutor_replay_duration_seconds_count{task_type="deterministic"}'), 1);
    assert.equal(value("verity_reexecutor_assignments_pending"), 1);
    assert.equal(value("verity_reexecutor_last_poll_success_timestamp_seconds"), 1050);

    state.backendDown = true;
    await assert.rejects(() => worker.pollOnce());
    assert.equal(value('verity_reexecutor_polls_total{result="error"}'), 1);
  });

  it("counts every transient retrieval attempt", async () => {
    const { worker, state, value } = measured({
      retrieval: true,
      runRetrieval: async () => {
        throw new RetrievalTransientError("HTTP 503");
      },
    });
    await worker.pollOnce();
    state.nowMs += 60_000;
    await worker.pollOnce();
    assert.equal(value("verity_reexecutor_retrieval_transient_total"), 2);
  });

  it("counts replays this host could not run", async () => {
    const { worker, value } = measured({
      runDeterministicFunction: async () => {
        throw new ReplayInfrastructureError("kill switch");
      },
    });
    await worker.pollOnce();
    assert.equal(value("verity_reexecutor_replay_infrastructure_errors_total"), 1);
  });

  it("counts a refused vote by code and shows voting as blocked", async () => {
    const { worker, value } = measured({ attestError: "Error(Contract, #20)" });
    assert.equal(value("verity_reexecutor_voting_blocked"), 0);
    await worker.pollOnce();
    assert.equal(value('verity_reexecutor_vote_errors_total{code="20"}'), 1);
    assert.equal(value("verity_reexecutor_voting_blocked"), 1);
    worker.stop();
  });

  it("counts every failed heartbeat, not just the first of a run", async () => {
    const { worker, state, metrics, value } = measured();
    state.heartbeatDown = true;
    await assert.rejects(() => worker.beat());
    await assert.rejects(() => worker.beat());
    await assert.rejects(() => worker.beat());
    assert.equal(value("verity_reexecutor_heartbeat_failures_total"), 3);
    assert.equal(metrics.health().heartbeatFailing, true);
    state.heartbeatDown = false;
    await worker.beat();
    assert.equal(metrics.health().heartbeatFailing, false);
  });
});

describe("the metrics server", () => {
  it("answers /healthz with 503 once the last successful poll is too old", async () => {
    let nowMs = 100_000;
    const server = await startMetricsServer(
      0,
      "127.0.0.1",
      () => ({ lastPollOkAt: 100_000, pollIntervalMs: 3000, votingBlockedUntil: 0, heartbeatFailing: false }),
      new MetricsRegistry(),
      () => nowMs
    );
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/healthz`;
      nowMs = 108_999;
      assert.equal((await fetch(url)).status, 200);
      nowMs = 109_000;
      const res = await fetch(url);
      assert.equal(res.status, 503);
      assert.deepEqual(await res.json(), {
        healthy: false,
        last_poll_ok_at: new Date(100_000).toISOString(),
        voting_blocked_until: null,
        heartbeat_failing: false,
      });
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});

/** Ports this process listens on, from /proc (Linux only). */
function listeningPorts(pid: number): number[] {
  const sockets = new Set<string>();
  for (const fd of readdirSync(`/proc/${pid}/fd`)) {
    try {
      const inode = /^socket:\[(\d+)\]$/.exec(readlinkSync(`/proc/${pid}/fd/${fd}`))?.[1];
      if (inode) sockets.add(inode);
    } catch {
      // Closed while we looked.
    }
  }
  return ["tcp", "tcp6"].flatMap((table) =>
    readFileSync(`/proc/${pid}/net/${table}`, "utf8")
      .split("\n")
      .slice(1)
      .map((line) => line.trim().split(/\s+/))
      // Column 3 is the state (0A = listening), column 9 the socket inode.
      .filter((cols) => cols[3] === "0A" && sockets.has(cols[9]))
      .map((cols) => parseInt(cols[1].split(":")[1], 16))
  );
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

describe("the worker process", () => {
  it("opens no port when METRICS_PORT is unset", { timeout: 90_000, skip: process.platform !== "linux" }, async () => {
    const worker = await startWorker([], 0, { METRICS_PORT: "" });
    try {
      await worker.until(() => worker.counts.polls >= 2, "second poll");
      assert.deepEqual(listeningPorts(worker.proc.pid!), []);
    } finally {
      worker.cleanUp();
    }
  });

  it("serves a rising poll counter and a healthy /healthz with METRICS_PORT set", { timeout: 90_000 }, async () => {
    const port = await freePort();
    const worker = await startWorker([], 0, { METRICS_PORT: String(port), METRICS_HOST: "" });
    try {
      await worker.until(() => worker.counts.polls >= 1, "first poll");
      // Also shows that the port check above can see a listener.
      if (process.platform === "linux") assert.deepEqual(listeningPorts(worker.proc.pid!), [port]);
      const polls = async () => {
        const text = await (await fetch(`http://127.0.0.1:${port}/metrics`)).text();
        return Number(/verity_reexecutor_polls_total\{result="ok"\} (\d+)/.exec(text)?.[1]);
      };
      const before = await polls();
      const seen = worker.counts.polls;
      await worker.until(() => worker.counts.polls >= seen + 2, "two more polls");
      assert.ok((await polls()) > before, "poll counter did not move");
      await sleep(50);
      assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).status, 200);
    } finally {
      worker.cleanUp();
    }
  });
});

describe("build_info", () => {
  it("reports the engine and the WASM hash the startup log prints", () => {
    const { registry } = createWorkerMetrics({ pollIntervalMs: 3000, votingBlockedUntil: () => 0 });
    const hash = /sha256:([0-9a-f]{64})/.exec(REPLAY_ENGINE)?.[1];
    const version = /quickjs-emscripten@(\S+)/.exec(REPLAY_ENGINE)?.[1];

    assert(
      registry
        .render()
        .includes(
          `verity_reexecutor_build_info{agent_version="0.1.0",engine="quickjs-emscripten",engine_version="${version}",wasm_sha256="${hash}",fuel="25000000"} 1`,
        ),
    );
  });
});
