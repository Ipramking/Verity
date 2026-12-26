import { createHash } from "node:crypto";
import { canonicalHash, type AttestationPayload } from "@verity/sdk";
import { FUNCTION_SOURCE, type Input } from "./analyze.js";

/** A balance change as Horizon lists it on a contract invocation. */
export interface BalanceChange {
  type: string;
  asset_code?: string;
  asset_issuer?: string;
  from?: string;
  to?: string;
  amount: string;
}

/** "0.1000000" -> 1000000n. Stellar amounts have seven decimals. */
export function toStroops(amount: string): bigint {
  const [whole, fraction = ""] = amount.split(".");
  return BigInt(whole) * 10_000_000n + BigInt(fraction.padEnd(7, "0").slice(0, 7));
}

/** True if the changes of a transaction include this exact payment. */
export function paid(
  changes: BalanceChange[],
  payment: { from: string; to: string; amount: bigint; assetCode: string; assetIssuer: string }
): boolean {
  return changes.some(
    (c) =>
      c.type === "transfer" &&
      c.from === payment.from &&
      c.to === payment.to &&
      c.asset_code === payment.assetCode &&
      c.asset_issuer === payment.assetIssuer &&
      toStroops(c.amount) === payment.amount
  );
}

/**
 * Says what, if anything, makes a verdict about something other than the call
 * the buyer paid for. A valid signature alone is not enough: the seller chooses
 * what it submits, so every part of it is compared with what the buyer sent,
 * received and paid.
 */
export function mismatches(
  attestation: AttestationPayload,
  submission: Record<string, unknown>,
  expected: { paymentHash: string; seller: string; input: Input; response: unknown }
): string[] {
  const found: string[] = [];
  const differs = (what: string, got: unknown, want: string) => {
    if (got !== want) found.push(`${what} is ${String(got)}, expected ${want}`);
  };
  differs("escrow_ref", attestation.subject.escrow_ref, expected.paymentHash);
  differs("agent", attestation.subject.agent_stellar_account, expected.seller);
  differs("verdict", attestation.claim?.verdict, String(submission.status));
  differs("input_hash", submission.input_hash, canonicalHash(expected.input));
  differs("function_hash", submission.function_hash, createHash("sha256").update(FUNCTION_SOURCE).digest("hex"));
  differs("claimed_output_hash", submission.claimed_output_hash, canonicalHash(expected.response));
  return found;
}
