import type { Metadata } from "next";
import Link from "next/link";
import { notFound, unstable_rethrow } from "next/navigation";
import { backendGet, backendGetOrNull } from "../../../lib/server-api";
import { parseProofStatus } from "../../../lib/proof";
import type { Attestation, GateConfig, SubmissionDetail } from "../../../lib/types";
import { Card, CardBody, CardHeader } from "../../../components/ui/card";
import { Badge } from "../../../components/ui/badge";
import { ScrollRegion } from "../../../components/ui/scroll-region";
import { VerdictBadge } from "../../../components/verdict-badge";
import { AutoRefresh } from "../../../components/auto-refresh";
import {
  truncateMiddle,
  formatDuration,
  recordedWindowDeadlineIso,
  formatUnits,
  resolveBondAsset,
} from "../../../lib/format";
import { explorerUrl, NETWORK_PASSPHRASE } from "../../../lib/config";
import { ChallengeWindowCountdown } from "../../../components/challenge-window-countdown";
import { OpenChallengeButton } from "../../../components/open-challenge-button";
import { CopyButton } from "../../../components/copy-button";
import { Truncated } from "../../../components/truncated";
import { AttestationCheck } from "../../../components/attestation-check";
import { RelativeTime } from "../../../components/relative-time";
import { submissionFingerprint } from "../../../lib/submission-status";
import { lastGood } from "../../../lib/last-good";
import { loadSubmissionDetail } from "../../../lib/submission-detail";
import { verdictSentence } from "../../../lib/share-card";
import { describeVerdict } from "../../../lib/verdict";
import { ARTIFACT_HASH, previewArtifact } from "../../../lib/artifact-cache";
import { loadArtifact } from "../../../lib/artifacts";
import { ExternalLink } from "@/components/ui/external-link";
import { describeChallenge } from "../../../lib/challenge-outcome";
import { GLOSSARY_ANCHORS } from "../../../lib/glossary";

/** The deployment's rules are read on every render too, so a refresh needs a
 * stand-in for them as well. */
async function loadConfig(): Promise<GateConfig> {
  try {
    const config = await backendGet<GateConfig>("/v1/config");
    lastGood.config.keep("config", config);
    return config;
  } catch (err) {
    unstable_rethrow(err);
    const kept = lastGood.config.get("config");
    if (!kept) throw err;
    console.error("submission page: config could not be read; rendering the last copy", err);
    return kept;
  }
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ id: string }>;
}): Promise<Metadata> {
  try {
    const { id } = await params;
    const detail = await loadSubmissionDetail(id);
    if (!detail) return { title: "Submission" };
    const { submission, challenge } = detail;
    if (submission.chain_submission_id == null) return { title: "Unsigned draft" };
    const title = `Submission #${submission.chain_submission_id}`;
    const description = verdictSentence(
      describeVerdict(submission.status, submission.resolution_method, challenge !== null)
    );
    // The image comes from opengraph-image.tsx beside this file.
    return {
      title,
      description,
      openGraph: { type: "website", siteName: "Verity", title, description },
      twitter: { card: "summary_large_image", title, description },
    };
  } catch (err) {
    unstable_rethrow(err);
    return { title: "Submission" };
  }
}

const linkClass = "text-accent underline-offset-2 hover:underline";

/** A small link from a section heading to its glossary entry. The hidden text
 * names the topic, so a screen reader's list of links tells them apart. */
function WhatIsThis({ anchor, topic }: { anchor: string; topic: string }) {
  return (
    <Link href={`/glossary#${anchor}`} className={`shrink-0 text-xs ${linkClass}`}>
      What is this?<span className="sr-only"> {topic}, in the glossary</span>
    </Link>
  );
}

type ArtifactPreview = ReturnType<typeof previewArtifact> & { href: string };

/** The start of the stored artifact behind a storage_ref. Null when there is
 * none. Throws when it cannot be read, or does not match its hash. */
async function loadArtifactPreview(ref: string | null): Promise<ArtifactPreview | null> {
  const hash = ref?.split(/[\\/]/).pop();
  if (!hash || !ARTIFACT_HASH.test(hash)) return null;
  const content = await loadArtifact(hash);
  return content && { ...previewArtifact(content), href: `/api/artifacts/${hash}` };
}

type Loaded<T> = { ok: true; value: T } | { ok: false };

/** Runs one optional read so its failure only blanks its own section. A 404/400 is still a
 * value (null); anything else is logged and reported as not loaded. */
async function settle<T>(what: string, work: Promise<T>): Promise<Loaded<T>> {
  try {
    return { ok: true, value: await work };
  } catch (err) {
    unstable_rethrow(err);
    console.error(`submission page: could not load ${what}`, err);
    return { ok: false };
  }
}

export default async function SubmissionDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const [detail, config] = await Promise.all([
    loadSubmissionDetail(id),
    loadConfig(),
  ]);
  if (!detail) notFound();
  const { submission, replays, spot_checks, challenge } = detail;
  const asset = resolveBondAsset(config.bond_asset);

  const isDraft = submission.chain_submission_id === null;

  const [proof, attestation, input, functionBody, output] = await Promise.all([
    settle(`/v1/submissions/${id}/proof`, backendGetOrNull<unknown>(`/v1/submissions/${id}/proof`)),
    settle(
      `/v1/submissions/${id}/attestation`,
      detail.has_attestation
        ? backendGetOrNull<Attestation>(`/v1/submissions/${id}/attestation`)
        : Promise.resolve(null)
    ),
    settle(`artifact ${submission.input_ref}`, loadArtifactPreview(submission.input_ref)),
    settle(`artifact ${submission.function_ref}`, loadArtifactPreview(submission.function_ref)),
    settle(`artifact ${submission.claimed_output_ref}`, loadArtifactPreview(submission.claimed_output_ref)),
  ]);
  const networkPassphrase = config.network_passphrase || NETWORK_PASSPHRASE;

  const deadline = recordedWindowDeadlineIso(submission.submitted_at, submission.challenge_window_s);
  const open = submission.status === "pending" || submission.status === "disputed";
  // Keep reading until the verdict is in and its settlement has been recorded.
  const live = !isDraft && (open || (submission.chain_submission_id !== null && !submission.settled_at));
  const votes = replays.filter((r) => r.status === "confirmed_onchain");

  return (
    <div className="space-y-6">
      {live && (
        <AutoRefresh
          statusPath={`/api/submissions/${id}/status`}
          initialFingerprint={submissionFingerprint(detail)}
        />
      )}

      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <Link href="/submissions" className="text-xs text-text-tertiary hover:text-text-secondary">
            ← Submissions
          </Link>
          <h1 className="mt-2 font-mono text-xl">
            {submission.chain_submission_id ? `Submission #${submission.chain_submission_id}` : "Unsigned draft"}
          </h1>
          <p className="mt-1 break-words text-sm text-text-secondary">{submission.escrow_ref}</p>
        </div>
        {isDraft ? (
          <div className="flex flex-col items-end text-right gap-1">
            <Badge tone="neutral">Not submitted on-chain</Badge>
            <p className="max-w-xs text-xs text-text-tertiary">
              This draft was never signed. Reload this page if you have just signed it.
            </p>
          </div>
        ) : (
          <VerdictBadge
            status={submission.status}
            resolutionMethod={submission.resolution_method}
            hasChallenge={challenge !== null}
            align="end"
          />
        )}
      </div>

      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <Stat label="Task type" value={submission.task_type} capitalize />
        <Stat
          label="Agent bond"
          value={formatUnits(submission.bond_amount, asset.decimals, asset.symbol)}
          mono
        />
        <Stat label={isDraft ? "Drafted" : "Submitted"} value={<RelativeTime iso={submission.submitted_at} />} />
        <Card>
          <CardBody>
            {isDraft ? (
              <StatBody label="Challenge window" value="Not started" />
            ) : deadline === null ? (
              <StatBody label="Challenge window" value="Being read from the contract" />
            ) : submission.status === "pending" && !challenge ? (
              <ChallengeWindowCountdown deadlineIso={deadline} />
            ) : (
              <StatBody label="Challenge window" value={formatDuration(submission.challenge_window_s)} />
            )}
          </CardBody>
        </Card>
      </div>

      <dl className="grid grid-cols-1 gap-x-8 gap-y-3 text-sm sm:grid-cols-2">
        <Fact label="Agent">
          <ExternalLink href={explorerUrl("account", submission.agent_id, networkPassphrase)} className={`font-mono text-xs ${linkClass}`}>
            <Truncated value={submission.agent_id} head={8} tail={8} label="Agent account" />
          </ExternalLink>
        </Fact>
        {submission.escrow_value && (
          <Fact label="Declared escrow value">
            <span className="font-mono">
              {formatUnits(submission.escrow_value, asset.decimals, asset.symbol)}
            </span>
          </Fact>
        )}
        {submission.chain_tx_hash && submission.chain_submission_id && (
          <Fact label="Submit transaction">
            <div className="flex flex-wrap items-center gap-2">
              <ExternalLink href={explorerUrl("tx", submission.chain_tx_hash, networkPassphrase)} className={`font-mono text-xs ${linkClass}`}>
                <Truncated value={submission.chain_tx_hash} head={8} tail={8} label="Submit transaction" />
              </ExternalLink>
              <CopyButton value={submission.chain_tx_hash} what="submit transaction hash" />
            </div>
          </Fact>
        )}
        {submission.finalize_tx_hash && (
          <Fact label="Finalize transaction">
            <div className="flex flex-wrap items-center gap-2">
              <ExternalLink href={explorerUrl("tx", submission.finalize_tx_hash, networkPassphrase)} className={`font-mono text-xs ${linkClass}`}>
                <Truncated value={submission.finalize_tx_hash} head={8} tail={8} label="Finalize transaction" />
              </ExternalLink>
              <CopyButton value={submission.finalize_tx_hash} what="finalize transaction hash" />
            </div>
          </Fact>
        )}
      </dl>

      <Card>
        <CardHeader>
          <h2 className="font-medium">What was declared</h2>
          <p className="mt-1 max-w-prose text-xs text-text-tertiary">
            The artifacts re-executors fetch and replay. Each is stored under its own sha256 hash;
            the input and claimed-output hashes are the ones committed on-chain. The function is
            not committed on-chain, so a verdict means &ldquo;consistent with these artifacts&rdquo;.
          </p>
        </CardHeader>
        <CardBody className="space-y-5">
          <ArtifactBlock
            label={submission.task_type === "retrieval" ? "Request spec" : "Input"}
            hashName="input hash"
            hash={submission.input_hash}
            artifact={input.ok ? input.value : null}
            failed={!input.ok}
          />
          {submission.task_type === "deterministic" && (
            <ArtifactBlock
              label="Function body"
              hashName="function hash"
              hash={submission.function_hash}
              artifact={functionBody.ok ? functionBody.value : null}
              failed={!functionBody.ok}
            />
          )}
          <ArtifactBlock
            label="Claimed output"
            hashName="claimed output hash"
            hash={submission.claimed_output_hash}
            artifact={output.ok ? output.value : null}
            failed={!output.ok}
          />
        </CardBody>
      </Card>

      <Card>
        <CardHeader>
          <div className="flex items-baseline justify-between gap-3">
            <h2 className="font-medium">Replay attestations</h2>
            <WhatIsThis anchor={GLOSSARY_ANCHORS.attestation} topic="replay attestations" />
          </div>
          {replays.length > 0 && (
            <p className="mt-1 text-xs text-text-tertiary">
              {votes.length} of {replays.length} assigned re-executor{replays.length === 1 ? "" : "s"} voted on-chain.
            </p>
          )}
        </CardHeader>
        <CardBody className="p-0">
          {replays.length === 0 ? (
            <p className="px-5 py-8 text-center text-sm text-text-tertiary">
              {isDraft
                ? "Not on-chain yet, so no re-executor can be assigned."
                : submission.task_type === "retrieval"
                  ? "A retrieval task is spot-checked first. It is only replayed by a full quorum if that check fails or someone challenges it."
                  : open
                    ? "No re-executor has been assigned yet. Assignment waits for one to be online."
                    : "No re-executor replayed this submission."}
            </p>
          ) : (
            <ul className="divide-y divide-border-subtle">
              {replays.map((r) => (
                <li key={r.id} className="flex flex-wrap items-center justify-between gap-3 px-5 py-3 text-sm">
                  <Link href={`/reexecutors/${r.reexecutor_id}`} className={`font-mono text-xs ${linkClass}`}>
                    <Truncated value={r.reexecutor_account} label="Re-executor" />
                  </Link>
                  <div className="flex items-center gap-4">
                    {r.status === "confirmed_onchain" && r.match !== null ? (
                      <span className={r.match ? "text-status-verified" : "text-status-slashed"}>
                        {r.match ? "Match" : "Mismatch"}
                      </span>
                    ) : (
                      <span className="text-text-tertiary">
                        {r.status === "missed" ? "Did not vote" : "Assigned, no vote yet"}
                      </span>
                    )}
                    {r.slash_tx_hash && (
                      <ExternalLink href={explorerUrl("tx", r.slash_tx_hash, networkPassphrase)} className="text-xs text-status-slashed underline-offset-2 hover:underline">
                        slashed
                      </ExternalLink>
                    )}
                    {r.tx_hash && (
                      <ExternalLink href={explorerUrl("tx", r.tx_hash, networkPassphrase)} className={`text-xs ${linkClass}`}>
                        vote tx
                      </ExternalLink>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </CardBody>
      </Card>

      {submission.task_type === "retrieval" && (
        <Card>
          <CardHeader>
            <h2 className="font-medium">Spot check</h2>
          </CardHeader>
          <CardBody className="p-0">
            {spot_checks.length === 0 ? (
              <p className="px-5 py-8 text-center text-sm text-text-tertiary">
                {isDraft
                  ? "Not on-chain yet, so nothing has been sampled."
                  : open
                    ? "Waiting for a re-executor to be online to sample this."
                    : "This submission was not sampled."}
              </p>
            ) : (
              <ul className="divide-y divide-border-subtle">
                {spot_checks.map((s) => (
                  <li key={s.id} className="flex items-center justify-between gap-3 px-5 py-3 text-sm">
                    <Link href={`/reexecutors/${s.reexecutor_id}`} className={`font-mono text-xs ${linkClass}`}>
                      <Truncated value={s.reexecutor_account} label="Re-executor" />
                    </Link>
                    <span
                      className={
                        s.result === "match"
                          ? "text-status-verified"
                          : s.result === "mismatch"
                            ? "text-status-slashed"
                            : "text-text-tertiary"
                      }
                    >
                      {s.result === "match"
                        ? "Match"
                        : s.result === "mismatch"
                          ? "Mismatch, escalated to a full quorum"
                          : open
                            ? "Sampled, no result yet"
                            : "No result"}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </CardBody>
        </Card>
      )}

      <Card>
        <CardHeader>
          <div className="flex items-baseline justify-between gap-3">
            <h2 className="font-medium">Challenge</h2>
            <WhatIsThis anchor={GLOSSARY_ANCHORS.challenge} topic="challenges" />
          </div>
        </CardHeader>
        <CardBody className="space-y-3">
          {challenge ? (
            <div className="space-y-2 text-sm">
              <p>
                <ExternalLink href={explorerUrl("account", challenge.challenger_account, networkPassphrase)} className={`font-mono text-xs ${linkClass}`}>
                  <Truncated value={challenge.challenger_account} label="Challenger account" />
                </ExternalLink>{" "}
                bonded{" "}
                <span className="font-mono">
                  {formatUnits(challenge.challenger_bond, asset.decimals, asset.symbol)}
                </span>{" "}
                against this submission <RelativeTime iso={challenge.opened_at} />.
              </p>
              <p className="text-text-secondary">{describeChallenge(challenge).detail}</p>
              {challenge.chain_tx_hash && (
                <ExternalLink href={explorerUrl("tx", challenge.chain_tx_hash, networkPassphrase)} className={`text-xs ${linkClass}`}>
                  View challenge transaction
                </ExternalLink>
              )}
            </div>
          ) : !submission.chain_submission_id ? (
            <p className="text-sm text-text-tertiary">
              This draft was never signed, so it is not on-chain and there is nothing to challenge.
            </p>
          ) : submission.status === "pending" ? (
            <OpenChallengeButton
              submissionId={submission.id}
              deadlineIso={deadline}
              minBondStroops={submission.min_challenger_bond}
              networkPassphrase={networkPassphrase}
              bondAsset={config.bond_asset}
            />
          ) : (
            <p className="text-sm text-text-tertiary">
              This submission was finalized without a challenge and can no longer be challenged.
            </p>
          )}
        </CardBody>
      </Card>

      {attestation.ok && attestation.value && (
        <Card>
          <CardHeader>
            <h2 className="font-medium">Signed attestation</h2>
            <p className="mt-1 max-w-prose text-xs text-text-tertiary">
              Verity&apos;s signed record of this verdict. The signature covers the canonical JSON of the
              payload, so anyone can check it against the signer&apos;s key. It is stored and served
              here; it has not been pushed to any external registry.
            </p>
          </CardHeader>
          <CardBody className="space-y-3 text-sm">
            <dl className="grid grid-cols-1 gap-x-8 gap-y-3 sm:grid-cols-2">
              {attestation.value.signer && (
                <Fact label="Signer">
                  <ExternalLink href={explorerUrl("account", attestation.value.signer, networkPassphrase)} className={`font-mono text-xs ${linkClass}`}>
                    <Truncated value={attestation.value.signer} head={8} tail={8} label="Signer account" />
                  </ExternalLink>
                </Fact>
              )}
              <Fact label="Signature (ed25519, base64)">
                <span className="break-all font-mono text-xs text-text-secondary">{attestation.value.signature}</span>
              </Fact>
            </dl>
            <ScrollRegion
              as="pre"
              label="Signed attestation payload"
              className="max-h-64 overflow-auto rounded-lg border border-border-subtle bg-surface p-3 font-mono text-xs leading-relaxed text-text-secondary"
            >
              {JSON.stringify(attestation.value.payload, null, 2)}
            </ScrollRegion>
            <AttestationCheck
              attestation={attestation.value}
              chainSubmissionId={submission.chain_submission_id}
            />
          </CardBody>
        </Card>
      )}

      {detail.has_attestation && !attestation.ok && (
        <Card>
          <CardHeader>
            <h2 className="font-medium">Signed attestation</h2>
          </CardHeader>
          <CardBody>
            <p className="text-sm text-text-tertiary">
              The signed attestation could not be loaded. Reload the page to try again.
            </p>
          </CardBody>
        </Card>
      )}

      <Card>
        <CardHeader>
          <div className="flex items-baseline justify-between gap-3">
            <h2 className="font-medium">Proof status</h2>
            <WhatIsThis anchor={GLOSSARY_ANCHORS.proof} topic="proofs of re-execution" />
          </div>
        </CardHeader>
        <CardBody>
          {!proof.ok ? (
            <p className="max-w-prose text-sm text-text-tertiary">Proof status could not be loaded right now.</p>
          ) : (
            <ProofRecord json={proof.value} passphrase={networkPassphrase} />
          )}
        </CardBody>
      </Card>
    </div>
  );
}

function ProofRecord({ json, passphrase }: { json: unknown; passphrase: string }) {
  // A 404 arrives as null: nothing is recorded.
  const proof = json === null ? ({ kind: "none", reason: null } as const) : parseProofStatus(json);

  if (proof.kind === "unknown") {
    console.error("Unrecognised proof status response:", json);
    return <p className="max-w-prose text-sm text-text-tertiary">Proof status could not be read.</p>;
  }
  if (proof.kind === "none") {
    return (
      <p className="max-w-prose text-sm text-text-secondary">
        {proof.reason ??
          "ZK proving is not active in Phase 1. Verdicts come from bonded re-execution, not cryptographic proof."}
      </p>
    );
  }

  const link = "text-accent underline-offset-2 hover:underline";
  const ms = proof.proving_time_ms;
  return (
    <div className="space-y-3 text-sm">
      <p className={proof.verified_onchain === true ? "text-status-verified" : "text-text-secondary"}>
        {proof.verified_onchain === true ? "Checked on-chain" : "Recorded, not verified on-chain"}
      </p>
      <dl className="grid gap-x-6 gap-y-1 text-text-secondary sm:grid-cols-[max-content_1fr]">
        {proof.proof_system && (
          <>
            <dt className="text-text-tertiary">Proof system</dt>
            <dd>{proof.proof_system}</dd>
          </>
        )}
        {proof.verifier_contract && (
          <>
            <dt className="text-text-tertiary">Verifier contract</dt>
            <dd>
              <a
                href={explorerUrl("contract", proof.verifier_contract, passphrase)}
                target="_blank"
                rel="noreferrer"
                className={`font-mono ${link}`}
              >
                {truncateMiddle(proof.verifier_contract, 6, 6)}
              </a>
            </dd>
          </>
        )}
        {proof.tx_hash && (
          <>
            <dt className="text-text-tertiary">Transaction</dt>
            <dd>
              <a
                href={explorerUrl("tx", proof.tx_hash, passphrase)}
                target="_blank"
                rel="noreferrer"
                className={`font-mono ${link}`}
              >
                {truncateMiddle(proof.tx_hash, 6, 6)}
              </a>
            </dd>
          </>
        )}
        {ms !== null && (
          <>
            <dt className="text-text-tertiary">Proving time</dt>
            <dd className="tabular-nums">{ms < 1000 ? `${ms} ms` : formatDuration(Math.round(ms / 1000))}</dd>
          </>
        )}
        {proof.cost !== null && (
          <>
            <dt className="text-text-tertiary">Cost</dt>
            <dd className="tabular-nums">{proof.cost}</dd>
          </>
        )}
      </dl>
    </div>
  );
}

function StatBody({ label, value, mono, capitalize }: { label: string; value: React.ReactNode; mono?: boolean; capitalize?: boolean }) {
  return (
    <>
      <p className="text-xs uppercase tracking-wide text-text-tertiary">{label}</p>
      <p className={`mt-2 text-sm ${mono ? "font-mono" : ""} ${capitalize ? "capitalize" : ""}`}>{value}</p>
    </>
  );
}

function Stat(props: { label: string; value: React.ReactNode; mono?: boolean; capitalize?: boolean }) {
  return (
    <Card>
      <CardBody>
        <StatBody {...props} />
      </CardBody>
    </Card>
  );
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <dt className="text-xs text-text-tertiary">{label}</dt>
      <dd className="mt-1">{children}</dd>
    </div>
  );
}

function ArtifactBlock({
  label,
  hashName,
  hash,
  artifact,
  failed,
}: {
  label: string;
  hashName: string;
  hash: string | null;
  artifact: ArtifactPreview | null;
  failed?: boolean;
}) {
  return (
    <div>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-sm text-text-secondary">{label}</h3>
        {hash && (
          <div className="flex flex-wrap items-center gap-2 font-mono text-xs text-text-tertiary">
            <span>
              sha256 <Truncated value={hash} head={10} tail={10} />
            </span>
            <CopyButton value={hash} what={hashName} />
          </div>
        )}
      </div>
      {failed ? (
        <p className="mt-2 text-sm text-text-tertiary">Could not be loaded right now.</p>
      ) : artifact === null ? (
        <p className="mt-2 text-sm text-text-tertiary">Not stored on this deployment.</p>
      ) : (
        <>
          <ScrollRegion
            as="pre"
            label={`${label} artifact`}
            className="mt-2 max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border-subtle bg-surface p-3 font-mono text-xs leading-relaxed"
          >
            {artifact.preview}
          </ScrollRegion>
          {artifact.truncated && (
            <p className="mt-2 text-xs text-text-tertiary">
              Shortened.{" "}
              <ExternalLink href={artifact.href} className={linkClass}>
                Show all ({Math.ceil(artifact.bytes / 1024)} KB)
              </ExternalLink>
            </p>
          )}
        </>
      )}
    </div>
  );
}
