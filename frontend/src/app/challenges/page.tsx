import type { Metadata } from "next";
import Link from "next/link";
import { backendGet } from "../../lib/server-api";
import type { ChallengeListItem, GateConfig } from "../../lib/types";
import { Card, CardBody } from "../../components/ui/card";
import { Badge } from "../../components/ui/badge";
import { Truncated } from "../../components/truncated";
import { Pager, PAGE_SIZE, parsePage } from "../../components/pager";
import { RelativeTime } from "../../components/relative-time";
import { formatUnits, resolveBondAsset, truncateMiddle } from "../../lib/format";
import { explorerUrl } from "../../lib/config";
import { ExternalLink } from "@/components/ui/external-link";
import { cn } from "../../lib/utils";
import { describeChallenge } from "../../lib/challenge-outcome";

export const metadata: Metadata = { title: "Challenges" };

type State = "open" | "resolved";

const FILTERS: Array<{ value: State | null; label: string }> = [
  { value: null, label: "All" },
  { value: "open", label: "Open" },
  { value: "resolved", label: "Resolved" },
];

function hrefFor(state: State | null, page = 1) {
  const q = new URLSearchParams();
  if (state) q.set("state", state);
  if (page > 1) q.set("page", String(page));
  const qs = q.toString();
  return qs ? `/challenges?${qs}` : "/challenges";
}

export default async function ChallengesPage({
  searchParams,
}: {
  searchParams: Promise<{ state?: string | string[]; page?: string }>;
}) {
  const params = await searchParams;
  const rawState = Array.isArray(params.state) ? params.state[0] : params.state;
  const state = FILTERS.find((f) => f.value === rawState)?.value ?? null;
  const ignoredState = rawState && state === null ? rawState : null;
  const page = parsePage(params.page);

  const query = new URLSearchParams({
    limit: String(PAGE_SIZE + 1),
    offset: String((page - 1) * PAGE_SIZE),
  });
  if (state) query.set("resolved", String(state === "resolved"));
  const [rows, config] = await Promise.all([
    backendGet<ChallengeListItem[]>(`/v1/challenges?${query}`),
    backendGet<GateConfig>("/v1/config"),
  ]);
  const challenges = rows.slice(0, PAGE_SIZE);
  const asset = resolveBondAsset(config.bond_asset);

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Challenges</h1>
        <p className="mt-1 max-w-2xl text-sm text-text-secondary">
          Bonded disputes against submissions, newest first. A challenge is decided by a quorum of
          re-executors replaying the work or, where the gate accepts proofs, by a proof checked
          on-chain. If neither decides it in time, it expires and both bonds go back.
        </p>
      </div>

      <nav aria-label="Filter by state" className="flex flex-wrap gap-1">
        {FILTERS.map((f) => (
          <Link
            key={f.label}
            href={hrefFor(f.value)}
            aria-current={f.value === state ? "page" : undefined}
            className={cn(
              "rounded-md px-3 py-1.5 text-sm transition-colors",
              "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent",
              f.value === state
                ? "bg-surface-hover text-text-primary"
                : "text-text-secondary hover:text-text-primary"
            )}
          >
            {f.label}
          </Link>
        ))}
      </nav>

      {ignoredState && (
        <p role="status" className="text-sm text-text-secondary">
          Unknown state filter &ldquo;{truncateMiddle(ignoredState, 20, 20)}&rdquo; ignored. Showing all challenges.
        </p>
      )}

      {challenges.length === 0 ? (
        <Card>
          <CardBody className="py-12 text-center">
            <p className="text-sm text-text-secondary">
              {page > 1
                ? "No more challenges."
                : state
                  ? `No ${state} challenges.`
                  : "Nobody has challenged a submission on this deployment yet."}
            </p>
            {page === 1 && !state && (
              <p className="mx-auto mt-2 max-w-md text-sm text-text-tertiary">
                Any pending submission can be challenged from its own page while its window is open.
              </p>
            )}
          </CardBody>
        </Card>
      ) : (
        <ul className="space-y-3">
          {challenges.map((c) => {
            const o = describeChallenge(c);
            return (
              <li key={c.id}>
                <Card>
                  <CardBody className="flex flex-wrap items-center justify-between gap-4">
                    <div>
                      <Link
                        href={`/submissions/${c.submission_id}`}
                        className="font-mono text-sm text-accent underline-offset-2 hover:underline"
                      >
                        Submission #{c.chain_submission_id}
                      </Link>
                      <p className="mt-1 text-xs text-text-tertiary">
                        Challenger <Truncated value={c.challenger_account} />, opened{" "}
                        <RelativeTime iso={c.opened_at} />
                      </p>
                    </div>
                    <div className="flex items-center gap-4">
                      <div className="text-right">
                        <p className="font-mono text-sm">
                          {formatUnits(c.challenger_bond, asset.decimals, asset.symbol)} bond
                        </p>
                        <p className="text-xs text-text-tertiary">{o.note}</p>
                      </div>
                      <Badge tone={o.tone}>{o.label}</Badge>
                      {c.chain_tx_hash && (
                        <ExternalLink
                          href={explorerUrl("tx", c.chain_tx_hash, config.network_passphrase)}
                          className="text-xs text-accent underline-offset-2 hover:underline"
                        >
                          tx
                        </ExternalLink>
                      )}
                    </div>
                  </CardBody>
                </Card>
              </li>
            );
          })}
        </ul>
      )}

      <Pager
        page={page}
        hasNext={rows.length > PAGE_SIZE}
        hrefFor={(p) => hrefFor(state, p)}
      />
    </div>
  );
}
