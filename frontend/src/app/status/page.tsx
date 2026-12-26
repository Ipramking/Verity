import type { Metadata } from "next";
import { unstable_rethrow } from "next/navigation";
import { headers } from "next/headers";
import { z } from "zod";
import { backendGet } from "../../lib/server-api";
import type { GateConfig } from "../../lib/types";
import { BACKEND_READ_TIMEOUT_MS, BACKEND_URL, explorerUrl } from "../../lib/config";
import { formatRelativeTime, formatUnits, truncateMiddle } from "../../lib/format";
import { Card, CardBody, CardHeader } from "../../components/ui/card";

export const metadata: Metadata = { title: "Status" };

/** Below this the keeper is close to being unable to pay for finalizing: 100 XLM. */
const KEEPER_WARNING_STROOPS = 1_000_000_000n;

const healthSchema = z.object({
  ok: z.boolean(),
  deployment: z.string(),
  network_passphrase: z.string(),
  escrow_gate_contract_id: z.string(),
  checks: z.object({
    database: z.boolean(),
    rpc: z.boolean(),
    network: z.boolean(),
    indexer: z.boolean(),
    indexer_lag_ledgers: z.number().nullable(),
  }),
  keeper_balance_stroops: z.string().nullable(),
  reexecutors_online: z.number().nullable(),
  last_finalized_at: z.string().nullable(),
});

/** `/health` answers 503 with the same body when a check fails, so the status
 * code is not treated as an error here. Null means no readable answer. */
async function readHealth() {
  // Reading headers keeps this page dynamic: it must never be prerendered.
  await headers();
  try {
    const res = await fetch(`${BACKEND_URL}/health`, {
      cache: "no-store",
      signal: AbortSignal.timeout(BACKEND_READ_TIMEOUT_MS),
    });
    return healthSchema.parse(await res.json());
  } catch (err) {
    unstable_rethrow(err);
    console.error("Could not read backend health:", err);
    return null;
  }
}

async function readQuorum(): Promise<number | null> {
  try {
    return (await backendGet<GateConfig>("/v1/config")).quorum_min_reexecutors;
  } catch (err) {
    unstable_rethrow(err);
    return null;
  }
}

export default async function StatusPage() {
  const [health, quorum] = await Promise.all([readHealth(), readQuorum()]);

  if (!health) {
    return (
      <div className="space-y-6">
        <h1 className="text-2xl font-semibold tracking-tight">Status</h1>
        <p role="alert" className="max-w-prose text-sm text-status-slashed">
          The backend could not be reached, so the state of this deployment is unknown.
        </p>
      </div>
    );
  }

  const { checks } = health;
  const balance = health.keeper_balance_stroops;
  const online = health.reexecutors_online;
  const rows: Array<[string, boolean]> = [
    ["Database", checks.database],
    ["Soroban RPC", checks.rpc],
    ["Network", checks.network],
    ["Indexer", checks.indexer],
  ];

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Status</h1>
        <p className="mt-1 max-w-2xl text-sm text-text-secondary">
          Deployment &ldquo;{health.deployment}&rdquo;,{" "}
          {health.ok ? "all checks passing." : "at least one check is failing."}
        </p>
      </div>

      <Card>
        <CardHeader>
          <h2 className="font-medium">Checks</h2>
        </CardHeader>
        <CardBody>
          <ul className="space-y-2 text-sm">
            {rows.map(([label, passing]) => (
              <li key={label} className="flex justify-between gap-4">
                <span>{label}</span>
                <span className={passing ? "text-status-verified" : "text-status-slashed"}>
                  {passing ? "Passing" : "Failing"}
                </span>
              </li>
            ))}
          </ul>
        </CardBody>
      </Card>

      <Card>
        <CardHeader>
          <h2 className="font-medium">Operations</h2>
        </CardHeader>
        <CardBody>
          <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-[max-content_1fr]">
            <dt className="text-text-tertiary">EscrowGate contract</dt>
            <dd>
              <a
                href={explorerUrl("contract", health.escrow_gate_contract_id, health.network_passphrase)}
                target="_blank"
                rel="noreferrer"
                className="font-mono text-accent underline-offset-2 hover:underline"
              >
                {truncateMiddle(health.escrow_gate_contract_id, 6, 6)}
              </a>
            </dd>
            <dt className="text-text-tertiary">Indexer lag</dt>
            <dd className="tabular-nums">
              {checks.indexer_lag_ledgers === null ? "Unknown" : `${checks.indexer_lag_ledgers} ledgers`}
            </dd>
            <dt className="text-text-tertiary">Re-executors online</dt>
            <dd className="tabular-nums">
              {online ?? "Unknown"}
              {quorum !== null && ` (quorum ${quorum})`}
              {online !== null && quorum !== null && online < quorum && (
                <span className="text-status-slashed">, too few to reach consensus</span>
              )}
            </dd>
            <dt className="text-text-tertiary">Keeper balance</dt>
            <dd className="tabular-nums">
              {balance === null ? "Unknown" : formatUnits(balance, 7, "XLM")}
              {balance !== null && BigInt(balance) < KEEPER_WARNING_STROOPS && (
                <span className="text-status-slashed">, below the 100 XLM warning level</span>
              )}
            </dd>
            <dt className="text-text-tertiary">Last finalized submission</dt>
            <dd>{health.last_finalized_at ? formatRelativeTime(health.last_finalized_at) : "None recorded"}</dd>
          </dl>
        </CardBody>
      </Card>
    </div>
  );
}
