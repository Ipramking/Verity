/**
 * Optional health and Prometheus endpoint (METRICS_PORT). Labels only ever
 * carry values from small fixed sets: no submission ids, keys or URLs.
 */
import http from "node:http";
import { createRequire } from "node:module";
import { ENGINE_VERSION, INSTRUMENTED_WASM_SHA256, LIMITS } from "./sandbox/runner.js";

const AGENT_VERSION: string = createRequire(import.meta.url)("../package.json").version;

type Labels = Record<string, string>;

interface Series {
  labels: Labels;
  value: number;
}

interface HistogramSeries {
  labels: Labels;
  /** Cumulative counts, one per bucket bound. */
  counts: number[];
  sum: number;
  count: number;
}

const DEFAULT_BUCKETS = [0.05, 0.1, 0.5, 1, 2.5, 5, 10, 20, 30];

const sameLabels = (a: Labels, b: Labels) =>
  Object.keys(a).length === Object.keys(b).length && Object.keys(a).every((k) => a[k] === b[k]);

function seriesFor<T extends { labels: Labels }>(all: T[], labels: Labels, create: () => T): T {
  let found = all.find((s) => sameLabels(s.labels, labels));
  if (!found) all.push((found = create()));
  return found;
}

const escapeLabelValue = (value: string) => value.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/"/g, '\\"');

function formatLabels(labels: Labels): string {
  const pairs = Object.entries(labels).map(([k, v]) => `${k}="${escapeLabelValue(v)}"`);
  return pairs.length ? `{${pairs.join(",")}}` : "";
}

export class MetricsRegistry {
  private counters = new Map<string, { help: string; series: Series[] }>();
  private gauges = new Map<string, { help: string; series: Series[]; collect?: () => number }>();
  private histograms = new Map<string, { help: string; buckets: number[]; series: HistogramSeries[] }>();

  /** `initial` lists the label sets that exist, at 0, from the start. */
  registerCounter(name: string, help: string, initial: Labels[] = []) {
    this.counters.set(name, { help, series: initial.map((labels) => ({ labels, value: 0 })) });
  }

  /** With `collect`, the value is read when the metrics are rendered. */
  registerGauge(name: string, help: string, collect?: () => number) {
    this.gauges.set(name, { help, series: [], collect });
  }

  registerHistogram(name: string, help: string, buckets: number[] = DEFAULT_BUCKETS) {
    this.histograms.set(name, { help, buckets: [...buckets].sort((a, b) => a - b), series: [] });
  }

  incCounter(name: string, labels: Labels = {}, amount = 1) {
    const metric = this.counters.get(name);
    if (metric) seriesFor(metric.series, labels, () => ({ labels, value: 0 })).value += amount;
  }

  setGauge(name: string, value: number, labels: Labels = {}) {
    const metric = this.gauges.get(name);
    if (metric) seriesFor(metric.series, labels, () => ({ labels, value: 0 })).value = value;
  }

  observeHistogram(name: string, value: number, labels: Labels = {}) {
    const metric = this.histograms.get(name);
    if (!metric) return;
    const series = seriesFor(metric.series, labels, () => ({
      labels,
      counts: metric.buckets.map(() => 0),
      sum: 0,
      count: 0,
    }));
    series.count++;
    series.sum += value;
    metric.buckets.forEach((bound, i) => {
      if (value <= bound) series.counts[i]++;
    });
  }

  /** Prometheus text exposition format. */
  render(): string {
    const lines: string[] = [];
    const header = (name: string, help: string, type: string) =>
      lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
    for (const [name, { help, series }] of this.counters) {
      header(name, help, "counter");
      for (const s of series) lines.push(`${name}${formatLabels(s.labels)} ${s.value}`);
    }
    for (const [name, { help, series, collect }] of this.gauges) {
      header(name, help, "gauge");
      for (const s of collect ? [{ labels: {}, value: collect() }] : series) {
        lines.push(`${name}${formatLabels(s.labels)} ${s.value}`);
      }
    }
    for (const [name, { help, buckets, series }] of this.histograms) {
      header(name, help, "histogram");
      for (const s of series) {
        buckets.forEach((bound, i) => {
          lines.push(`${name}_bucket${formatLabels({ ...s.labels, le: String(bound) })} ${s.counts[i]}`);
        });
        lines.push(`${name}_bucket${formatLabels({ ...s.labels, le: "+Inf" })} ${s.count}`);
        lines.push(`${name}_sum${formatLabels(s.labels)} ${s.sum}`);
        lines.push(`${name}_count${formatLabels(s.labels)} ${s.count}`);
      }
    }
    return lines.length ? lines.join("\n") + "\n" : "";
  }
}

export interface HealthState {
  lastPollOkAt: number | null;
  pollIntervalMs: number;
  votingBlockedUntil: number;
  heartbeatFailing: boolean;
}

/** Healthy while the last successful assignment poll is less than three poll
 * intervals old. */
export function computeHealth(state: HealthState, now = Date.now()) {
  const { lastPollOkAt, pollIntervalMs, votingBlockedUntil, heartbeatFailing } = state;
  const healthy = lastPollOkAt !== null && now - lastPollOkAt < 3 * pollIntervalMs;
  return {
    status: healthy ? 200 : 503,
    body: {
      healthy,
      last_poll_ok_at: lastPollOkAt === null ? null : new Date(lastPollOkAt).toISOString(),
      voting_blocked_until: votingBlockedUntil > now ? new Date(votingBlockedUntil).toISOString() : null,
      heartbeat_failing: heartbeatFailing,
    },
  };
}

/** What the worker reports; see createWorkerMetrics for the metric behind each. */
export interface WorkerEvents {
  pollSucceeded: (assignments: number) => void;
  pollFailed: () => void;
  replayFinished: (taskType: string, seconds: number) => void;
  replayInfrastructureError: () => void;
  retrievalTransient: () => void;
  voteSent: (taskType: string, matched: boolean) => void;
  voteRefused: (code: string) => void;
  heartbeatSent: (ok: boolean) => void;
}

export function createWorkerMetrics(options: {
  pollIntervalMs: number;
  votingBlockedUntil: () => number;
  now?: () => number;
}) {
  const { pollIntervalMs, votingBlockedUntil, now = Date.now } = options;
  const registry = new MetricsRegistry();
  const name = (suffix: string) => `verity_reexecutor_${suffix}`;
  let lastPollOkAt: number | null = null;
  let heartbeatFailing = false;

  registry.registerCounter(name("polls_total"), "Assignment polls", [{ result: "ok" }, { result: "error" }]);
  registry.registerCounter(name("votes_total"), "Votes confirmed on-chain");
  registry.registerCounter(name("vote_errors_total"), "Votes that failed, by contract error code");
  registry.registerHistogram(name("replay_duration_seconds"), "Time spent re-executing a submission");
  registry.registerCounter(name("replay_infrastructure_errors_total"), "Replays this host could not run", [{}]);
  registry.registerCounter(name("retrieval_transient_total"), "Inconclusive retrieval attempts", [{}]);
  registry.registerGauge(name("assignments_pending"), "Assignments listed by the last successful poll");
  registry.registerGauge(name("voting_blocked"), "1 while the contract refuses this account's votes", () =>
    votingBlockedUntil() > now() ? 1 : 0
  );
  registry.registerCounter(name("heartbeat_failures_total"), "Failed heartbeats", [{}]);
  registry.registerGauge(name("last_poll_success_timestamp_seconds"), "Unix time of the last successful poll");

  // Fixed for the life of the process, so these labels stay a single series.
  registry.registerGauge(name("build_info"), "Replay engine this worker runs (always 1)");
  registry.setGauge(name("build_info"), 1, {
    agent_version: AGENT_VERSION,
    engine: "quickjs-emscripten",
    engine_version: ENGINE_VERSION,
    wasm_sha256: INSTRUMENTED_WASM_SHA256,
    fuel: String(LIMITS.fuel),
  });

  const events: WorkerEvents = {
    pollSucceeded(assignments) {
      lastPollOkAt = now();
      registry.incCounter(name("polls_total"), { result: "ok" });
      registry.setGauge(name("assignments_pending"), assignments);
      registry.setGauge(name("last_poll_success_timestamp_seconds"), lastPollOkAt / 1000);
    },
    pollFailed: () => registry.incCounter(name("polls_total"), { result: "error" }),
    replayFinished: (taskType, seconds) =>
      registry.observeHistogram(name("replay_duration_seconds"), seconds, { task_type: taskType }),
    replayInfrastructureError: () => registry.incCounter(name("replay_infrastructure_errors_total")),
    retrievalTransient: () => registry.incCounter(name("retrieval_transient_total")),
    voteSent: (taskType, matched) =>
      registry.incCounter(name("votes_total"), { task_type: taskType, matched: String(matched) }),
    voteRefused: (code) => registry.incCounter(name("vote_errors_total"), { code }),
    heartbeatSent(ok) {
      heartbeatFailing = !ok;
      if (!ok) registry.incCounter(name("heartbeat_failures_total"));
    },
  };

  const health = (): HealthState => ({
    lastPollOkAt,
    pollIntervalMs,
    votingBlockedUntil: votingBlockedUntil(),
    heartbeatFailing,
  });

  return { registry, events, health };
}

/** Serves GET /healthz and GET /metrics. Never keeps the process alive. */
export function startMetricsServer(
  port: number,
  host: string,
  getHealthState: () => HealthState,
  registry: MetricsRegistry,
  now: () => number = Date.now
): Promise<http.Server> {
  const server = http.createServer((req, res) => {
    const path = req.url?.split("?")[0];
    if (req.method === "GET" && path === "/healthz") {
      const { status, body } = computeHealth(getHealthState(), now());
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    } else if (req.method === "GET" && path === "/metrics") {
      res.writeHead(200, { "content-type": "text/plain; version=0.0.4; charset=utf-8" });
      res.end(registry.render());
    } else {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("Not Found\n");
    }
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      server.unref();
      resolve(server);
    });
  });
}
