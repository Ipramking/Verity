import { createHmac, timingSafeEqual } from "node:crypto";

/** How old a signed delivery may be before it is treated as a replay. */
const MAX_AGE_S = 300;

export interface SignedDelivery {
  timestamp: string;
  deliveryId: string;
  signature: string;
  body: string;
}

/** Checks `x-verity-signature`: HMAC-SHA256 over `timestamp.delivery_id.body`. */
export function isAuthentic(secret: string, delivery: SignedDelivery, nowS = Date.now() / 1000): boolean {
  const { timestamp, deliveryId, signature, body } = delivery;
  if (!/^\d+$/.test(timestamp) || Math.abs(nowS - Number(timestamp)) > MAX_AGE_S) return false;
  const expected = createHmac("sha256", secret).update(`${timestamp}.${deliveryId}.${body}`).digest();
  const given = Buffer.from(signature, "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** Verdicts after which `release()` moves money: to the seller, or back to the poster. */
const SETTLING = new Set(["submission.verified", "submission.slashed", "submission.expired_unverified"]);

export interface Deps {
  secret: string;
  /** Escrow id for a chain submission id, recorded when the escrow was created. */
  escrowFor(chainSubmissionId: string): Promise<bigint | null>;
  /** Signs and sends `release(escrow_id, submission_id)`. Idempotent on chain. */
  release(escrowId: bigint, chainSubmissionId: string): Promise<void>;
}

/** Returns the HTTP status to answer the webhook with. A thrown release leaves Verity to retry. */
export async function handleVerdict(deps: Deps, delivery: SignedDelivery): Promise<number> {
  if (!isAuthentic(deps.secret, delivery)) return 401;
  const { event, data } = JSON.parse(delivery.body) as {
    event: string;
    data?: { chain_submission_id?: string | null };
  };
  if (!SETTLING.has(event)) return 204;
  const id = data?.chain_submission_id;
  if (!id) return 204;
  const escrowId = await deps.escrowFor(id);
  if (escrowId === null) return 204;
  await deps.release(escrowId, id);
  return 200;
}
