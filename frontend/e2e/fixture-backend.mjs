// A small stand-in for the backend's read endpoints, so the dashboard renders in
// the browser tests without a chain or a database. Test data only. The shapes
// follow frontend/src/lib/types.ts.
import { createServer } from "node:http";

const PORT = Number(process.env.E2E_FIXTURE_PORT ?? 3901);
const hex = (c) => c.repeat(64);
const account = (c) => `G${c.repeat(55)}`;
const AT = "2026-01-05T12:00:00.000Z";
const uuid = (n) => `00000000-0000-4000-8000-00000000000${n}`;

const submission = (n, status, extra = {}) => {
  const open = status === "pending" || status === "disputed";
  return {
    id: uuid(n),
    escrow_ref: hex("e"),
    marketplace_id: uuid("a"),
    agent_id: uuid("b"),
    task_type: "deterministic",
    input_hash: hex("1"),
    input_ref: null,
    function_hash: hex("2"),
    function_ref: null,
    claimed_output_hash: hex("3"),
    claimed_output_ref: null,
    bond_amount: "500000000",
    bond_asset: "native",
    submitted_at: AT,
    challenge_window_s: 3600,
    status,
    chain_submission_id: n,
    chain_tx_hash: hex("4"),
    idempotency_key: null,
    finalize_attempted_at: null,
    settled_at: open ? null : AT,
    resolution_method: open ? null : "reexecution_consensus",
    finalize_tx_hash: null,
    escrow_value: "10000000000",
    min_challenger_bond: "500000000",
    created_at: AT,
    updated_at: AT,
    ...extra,
  };
};

const submissions = [
  submission("1", "pending"),
  submission("2", "verified", { resolution_method: "window_elapsed" }),
  submission("3", "slashed"),
  submission("4", "disputed"),
];

const challenge = {
  id: uuid("c"),
  submission_id: uuid("4"),
  challenger_account: account("C"),
  challenger_bond: "500000000",
  opened_at: AT,
  resolved_at: null,
  resolution: null,
  resolution_method: null,
  chain_tx_hash: hex("5"),
};

const reexecutor = {
  id: uuid("a"),
  stellar_account: account("A"),
  stake_amount: "6000000000",
  stake_asset: "native",
  active: true,
  approved: true,
  can_vote: true,
  online: true,
  slashed_count: 0,
  chain_stake_tx_hash: hex("6"),
  last_seen_at: AT,
  joined_at: AT,
  stats: { attested: 3, agreed: 3, disagreed: 0, missed: 0 },
};

const routes = {
  "/v1/config": {
    deployment: "e2e",
    network_passphrase: "Test SDF Network ; September 2015",
    escrow_gate_contract_id: `C${"A".repeat(55)}`,
    public_api_url: `http://localhost:${PORT}`,
    bond_asset: "native",
    min_stake_floor: "5000000000",
    quorum_min_reexecutors: 3,
    quorum_supermajority_bps: 6700,
    agent_bond_min_bps: 500,
    challenger_bond_min_bps: 500,
    window_tier_small_ceiling: "10000000000",
    window_tier_small_s: 3600,
    window_tier_large_s: 86400,
    slash_split_challenger_bps: 5000,
    reexecutor_slash_bps: 1000,
    reexecutor_allowlist: true,
    reexecutor_liveness_s: 120,
  },
  "/health": { status: "ok", checks: {} },
  "/v1/submissions": submissions,
  "/v1/challenges": [
    { ...challenge, escrow_ref: hex("e"), task_type: "deterministic", status: "disputed", chain_submission_id: "4" },
  ],
  "/v1/reexecutors": [reexecutor],
  [`/v1/reexecutors/${reexecutor.id}`]: { reexecutor, slashing_events: [] },
  "/v1/taxonomy": {
    version: 2,
    task_types: ["deterministic", "retrieval", "unverifiable"].map((type) => ({
      type,
      verification_method: "Re-execution",
      description: `How ${type} work is checked.`,
      dispute_resolution: ["reexecution_consensus"],
    })),
  },
  "/v1/reports/verification-rates": {
    by_marketplace_task_status: [
      {
        marketplace_id: uuid("a"),
        marketplace_name: "Example marketplace",
        marketplace_account: account("B"),
        task_type: "deterministic",
        status: "verified",
        count: "12",
      },
    ],
    slashing_events_total: 1,
    false_accept_rate: 0,
  },
};

for (const s of submissions) {
  routes[`/v1/submissions/${s.id}`] = {
    submission: s,
    replays: [],
    spot_checks: [],
    challenge: s.id === challenge.submission_id ? challenge : null,
    has_attestation: false,
  };
}

createServer((req, res) => {
  const path = new URL(req.url ?? "/", `http://localhost:${PORT}`).pathname;
  const body = routes[path] ?? (path.endsWith("/slashing-events") ? [] : undefined);
  res.writeHead(body === undefined ? 404 : 200, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body ?? { error: "Not found" }));
}).listen(PORT);
