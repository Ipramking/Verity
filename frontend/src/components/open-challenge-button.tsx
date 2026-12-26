"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { useWallet } from "./wallet-provider";
import { Button } from "./ui/button";
import { LiveStatus } from "./live-status";
import { openChallenge, relayChallenge, ActionTimeoutError } from "../lib/client-api";
import { assertWalletNetwork, signXdr, WalletError, wrongNetworkMessage } from "../lib/wallet";
import { explorerUrl, networkName } from "../lib/config";
import {
  amountFieldError,
  challengeWindowState,
  formatUnits,
  mapTrustlineError,
  parseXlmAmount,
  resolveBondAsset,
  trustlineNote,
} from "../lib/format";
import type { BondAsset } from "../lib/types";
import { ExternalLink } from "@/components/ui/external-link";

const POLL_EVERY_MS = 3000;
const GIVE_UP_AFTER_MS = 60_000;

/**
 * Opens a bonded challenge. Rendered only for a pending, on-chain submission;
 * the window itself is checked here against the clock, because it can close
 * while the page is open and the contract would then reject the transaction.
 */
export function OpenChallengeButton({
  submissionId,
  deadlineIso,
  minBondStroops,
  networkPassphrase,
  bondAsset,
}: {
  submissionId: string;
  /** ISO timestamp when the challenge window closes; null while still being read from the contract. */
  deadlineIso: string | null;
  /** The contract's floor for this submission; null if not mirrored yet. */
  minBondStroops: string | null;
  networkPassphrase: string;
  bondAsset?: BondAsset | "native";
}) {
  const router = useRouter();
  const { account, restoring, connecting, networkOk, problem, login, reportWrongNetwork } = useWallet();
  const asset = resolveBondAsset(bondAsset);
  // Keep null until the visitor edits the field so a later refresh filling in
  // minBondStroops populates the default without overwriting user input.
  const [editedBondInput, setEditedBondInput] = useState<string | null>(null);
  const bondInput = editedBondInput ?? (minBondStroops ? formatUnits(minBondStroops, asset.decimals) : "");
  const [busy, setBusy] = useState<null | "checking" | "building" | "signing" | "relaying">(null);
  const [error, setError] = useState<string | null>(null);
  const [outcomeUnknown, setOutcomeUnknown] = useState(false);
  const [txHash, setTxHash] = useState<string | null>(null);
  const [stalled, setStalled] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const windowState = challengeWindowState(deadlineIso, nowMs);
  const bondFieldError = amountFieldError(bondInput, asset.decimals);

  const wrongNetworkNotice = !networkOk
    ? problem?.code === "wrong-network"
      ? problem.message
      : wrongNetworkMessage()
    : null;
  const displayError = wrongNetworkNotice ?? error;

  useEffect(() => {
    if (deadlineIso === null) return;
    const deadlineMs = Date.parse(deadlineIso);
    let intervalId: ReturnType<typeof setInterval> | undefined;
    const tick = () => {
      const now = Date.now();
      setNowMs(now);
      if (Number.isNaN(deadlineMs) || now >= deadlineMs) {
        if (intervalId !== undefined) clearInterval(intervalId);
      }
    };
    const syncId = setTimeout(tick, 0);
    intervalId = setInterval(tick, 1000);
    return () => {
      clearTimeout(syncId);
      if (intervalId !== undefined) clearInterval(intervalId);
    };
  }, [deadlineIso]);

  // The challenge row is written by the chain indexer a few seconds after
  // the transaction lands. Keep re-reading until the page shows it (at which
  // point this component is replaced by the challenge itself). Cap polling
  // to GIVE_UP_AFTER_MS so a stalled indexer does not poll forever.
  useEffect(() => {
    if (!txHash) return;
    const pollId = setInterval(() => router.refresh(), POLL_EVERY_MS);
    const timeoutId = setTimeout(() => {
      clearInterval(pollId);
      setStalled(true);
    }, GIVE_UP_AFTER_MS);

    return () => {
      clearInterval(pollId);
      clearTimeout(timeoutId);
    };
  }, [txHash, router]);

  async function handleChallenge() {
    if (!account || !networkOk) return;
    setError(null);
    const parsed = parseXlmAmount(bondInput, asset.decimals);
    if (!parsed.ok) {
      setError(parsed.reason);
      return;
    }
    const bond = parsed.stroops;
    if (minBondStroops && bond < BigInt(minBondStroops)) {
      setError(
        `The bond must be at least ${formatUnits(minBondStroops, asset.decimals, asset.symbol)} for this submission.`
      );
      return;
    }
    try {
      setBusy("checking");
      await assertWalletNetwork(networkPassphrase);
      setBusy("building");
      const { unsigned_transaction_xdr } = await openChallenge(submissionId, bond.toString());
      setBusy("signing");
      const signed = await signXdr(unsigned_transaction_xdr, {
        networkPassphrase,
        address: account,
      });
      setBusy("relaying");
      const { tx_hash } = await relayChallenge(submissionId, signed);
      setStalled(false);
      setTxHash(tx_hash);
    } catch (err) {
      if (err instanceof WalletError && err.code === "wrong-network") {
        reportWrongNetwork(err.message);
        return;
      }
      if (err instanceof ActionTimeoutError) {
        setOutcomeUnknown(true);
      } else {
        setOutcomeUnknown(false);
      }
      setError(err instanceof Error ? mapTrustlineError(err, asset.symbol) : "The challenge could not be opened.");
    } finally {
      setBusy(null);
    }
  }

  if (txHash) {
    return (
      <div className="space-y-2 text-sm" role="status">
        <p>
          {stalled
            ? "Still waiting for the indexer to record the challenge. Reload the page later, or check the transaction on stellar.expert."
            : `Challenge transaction confirmed on ${networkName(networkPassphrase)}. Waiting for the indexer to record it…`}
        </p>
        <ExternalLink
          href={explorerUrl("tx", txHash, networkPassphrase)}
          className="text-accent underline-offset-2 hover:underline"
        >
          View transaction on stellar.expert
        </ExternalLink>
      </div>
    );
  }

  if (windowState === "unknown") {
    return (
      <p className="text-sm text-text-tertiary" role="status">
        The challenge window is still being read from the contract. This page refreshes
        automatically and will show the challenge form once it is recorded.
      </p>
    );
  }

  if (windowState === "closed") {
    return (
      <p className="text-sm text-text-tertiary">
        The challenge window has closed. This submission is waiting to be finalized and can no
        longer be challenged.
      </p>
    );
  }

  if (restoring) {
    return (
      <Button variant="secondary" disabled aria-busy="true">
        Checking session...
      </Button>
    );
  }

  if (!account) {
    return (
      <Button variant="secondary" onClick={login} disabled={connecting} aria-busy={connecting}>
        {connecting ? "Connecting..." : "Connect wallet to open a challenge"}
      </Button>
    );
  }

  const stepLabel =
    busy === "checking"
      ? "Checking Freighter..."
      : busy === "building"
        ? "Building transaction..."
        : busy === "signing"
          ? "Awaiting signature in Freighter..."
          : busy === "relaying"
            ? `Submitting to ${networkName(networkPassphrase)}...`
            : "Open challenge";

  return (
    <div className="space-y-3">
      <LiveStatus message={busy !== null ? stepLabel : ""} />
      <p className="max-w-prose text-sm text-text-secondary">
        A challenge puts your bond against the agent&apos;s. If re-executors find the work wrong you
        get your bond back plus a share of theirs; if they find it right, your bond goes to the
        agent.
      </p>
      <div className="flex flex-wrap items-end gap-3">
        <div className="space-y-1.5">
          <label htmlFor="challenge-bond" className="block text-sm text-text-secondary">
            Your bond ({asset.symbol})
          </label>
          <input
            id="challenge-bond"
            inputMode="decimal"
            value={bondInput}
            onChange={(e) => setEditedBondInput(e.target.value)}
            aria-describedby={bondFieldError ? "challenge-bond-help challenge-bond-error" : "challenge-bond-help"}
            aria-invalid={bondFieldError ? true : undefined}
            className="w-36 rounded-lg border border-border-strong bg-surface px-3 py-2 font-mono text-sm outline-none focus:border-accent"
          />
        </div>
        <Button
          variant="danger"
          onClick={handleChallenge}
          disabled={busy !== null || !networkOk}
          aria-busy={busy !== null}
        >
          {stepLabel}
        </Button>
      </div>
      {bondFieldError && (
        <p id="challenge-bond-error" role="alert" className="text-xs text-status-slashed">
          {bondFieldError}
        </p>
      )}
      <p id="challenge-bond-help" className="text-xs text-text-tertiary">
        {minBondStroops
          ? `Minimum ${formatUnits(minBondStroops, asset.decimals, asset.symbol)} for this submission, set by the contract.`
          : "The contract sets a minimum in proportion to the escrow value."}
      </p>
      {asset.symbol !== "XLM" && (
        <p className="text-xs text-text-tertiary">{trustlineNote(asset.symbol)}</p>
      )}
      {displayError && (
        <div role="alert" className="text-sm text-status-slashed space-y-2">
          <p>{displayError}</p>
          {outcomeUnknown && account && (
            <p className="text-xs">
              The transaction may still be on-chain. Check your account on stellar.expert:{" "}
              <ExternalLink
                href={explorerUrl("account", account, networkPassphrase)}
                className="text-accent underline-offset-2 hover:underline"
              >
                {account.slice(0, 6)}…{account.slice(-4)}
              </ExternalLink>
            </p>
          )}
        </div>
      )}
    </div>
  );
}
