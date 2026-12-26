"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useWallet } from "./wallet-provider";
import { Button } from "./ui/button";
import { LiveStatus } from "./live-status";
import { buildStakeWithdrawal, relayReexecutorStake, ActionTimeoutError } from "../lib/client-api";
import { assertWalletNetwork, signXdr, WalletError, wrongNetworkMessage } from "../lib/wallet";
import { explorerUrl, networkName } from "../lib/config";
import { amountFieldError, formatUnits, parseXlmAmount, resolveBondAsset } from "../lib/format";
import type { BondAsset } from "../lib/types";
import { ExternalLink } from "@/components/ui/external-link";

/** Lets a re-executor take stake back out. Renders nothing unless the
 * connected wallet is this re-executor's own account. */
export function WithdrawStake({
  reexecutorId,
  account,
  stakeStroops,
  floorStroops,
  networkPassphrase,
  bondAsset,
}: {
  reexecutorId: string;
  account: string;
  stakeStroops: string;
  floorStroops: string;
  networkPassphrase: string;
  bondAsset?: BondAsset | "native";
}) {
  const router = useRouter();
  const wallet = useWallet();
  const asset = resolveBondAsset(bondAsset);
  const [amountInput, setAmountInput] = useState("");
  const [busy, setBusy] = useState<null | "checking" | "building" | "signing" | "relaying">(null);
  const [error, setError] = useState<string | null>(null);
  const [outcomeUnknown, setOutcomeUnknown] = useState(false);
  const [txHash, setTxHash] = useState<string | null>(null);

  const hasStake = BigInt(stakeStroops) > BigInt(0);
  // After a full withdrawal the page refreshes to a stake of zero; the
  // confirmation and its transaction link have to outlive that.
  if (wallet.account !== account || (!hasStake && !txHash)) return null;

  const wrongNetworkNotice = !wallet.networkOk
    ? wallet.problem?.code === "wrong-network"
      ? wallet.problem.message
      : wrongNetworkMessage()
    : null;
  const displayError = wrongNetworkNotice ?? error;
  const amountError = amountFieldError(amountInput, asset.decimals);

  async function handleWithdraw() {
    if (!wallet.networkOk) return;
    setError(null);
    setTxHash(null);
    const parsed = parseXlmAmount(amountInput, asset.decimals);
    if (!parsed.ok) {
      setError(parsed.reason);
      return;
    }
    const amount = parsed.stroops;
    if (amount > BigInt(stakeStroops)) {
      setError(`You have ${formatUnits(stakeStroops, asset.decimals, asset.symbol)} staked.`);
      return;
    }
    try {
      setBusy("checking");
      await assertWalletNetwork(networkPassphrase);
      setBusy("building");
      const { unsigned_transaction_xdr } = await buildStakeWithdrawal(reexecutorId, amount.toString());
      setBusy("signing");
      const signed = await signXdr(unsigned_transaction_xdr, { networkPassphrase, address: account });
      setBusy("relaying");
      const { tx_hash } = await relayReexecutorStake(reexecutorId, signed);
      setTxHash(tx_hash);
      setAmountInput("");
      router.refresh();
    } catch (err) {
      if (err instanceof WalletError && err.code === "wrong-network") {
        wallet.reportWrongNetwork(err.message);
        return;
      }
      if (err instanceof ActionTimeoutError) {
        setOutcomeUnknown(true);
      } else {
        setOutcomeUnknown(false);
      }
      setError(err instanceof Error ? err.message : "The withdrawal could not be completed.");
    } finally {
      setBusy(null);
    }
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
            : "Withdraw stake";

  return (
    <div className="space-y-3">
      <LiveStatus message={busy !== null ? stepLabel : ""} />
      {hasStake && (
        <>
          <p className="max-w-prose text-sm text-text-secondary">
            This is your account. Stake above the {formatUnits(floorStroops, asset.decimals, asset.symbol)} floor can leave at
            any time; going below it stops new assignments, and the contract refuses that while any of
            your votes is on a submission that has not been finalized.
          </p>
          <div className="flex flex-wrap items-end gap-3">
            <div className="space-y-1.5">
              <label htmlFor="withdraw-amount" className="block text-sm text-text-secondary">
                Amount ({asset.symbol})
              </label>
              <div className="flex items-center gap-2">
                <input
                  id="withdraw-amount"
                  inputMode="decimal"
                  value={amountInput}
                  onChange={(e) => setAmountInput(e.target.value)}
                  placeholder={formatUnits(stakeStroops, asset.decimals)}
                  aria-describedby={amountError ? "withdraw-amount-error" : undefined}
                  aria-invalid={amountError ? true : undefined}
                  className="w-40 rounded-lg border border-border-strong bg-surface px-3 py-2 font-mono text-sm outline-none focus:border-accent"
                />
                <Button
                  variant="ghost"
                  type="button"
                  className="px-2 py-1 text-xs"
                  onClick={() => setAmountInput(formatUnits(stakeStroops, asset.decimals))}
                  disabled={busy !== null || !wallet.networkOk}
                >
                  Max
                </Button>
              </div>
            </div>
            <Button
              variant="secondary"
              onClick={handleWithdraw}
              disabled={busy !== null || !wallet.networkOk}
              aria-busy={busy !== null}
            >
              {stepLabel}
            </Button>
          </div>
          {amountError && (
            <p id="withdraw-amount-error" role="alert" className="text-xs text-status-slashed">
              {amountError}
            </p>
          )}
          {displayError && (
            <div role="alert" className="text-sm text-status-slashed space-y-2">
              <p>{displayError}</p>
              {outcomeUnknown && (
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
        </>
      )}
      {txHash && (
        <p role="status" className="text-sm">
          Withdrawal confirmed.{" "}
          <ExternalLink href={explorerUrl("tx", txHash, networkPassphrase)} className="text-accent underline-offset-2 hover:underline">
            View transaction
          </ExternalLink>
        </p>
      )}
    </div>
  );
}
