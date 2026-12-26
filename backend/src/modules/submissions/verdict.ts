import type { SubmissionResolutionMethod, SubmissionStatus } from "@verity/db";
import { db } from "../../db.js";
import { readSubmission } from "../../chain/actions.js";
import { fromChainResolutionMethod } from "../../chain/mappers.js";
import { attemptDelivery, enqueueWebhook, sendEnqueued } from "../webhooks/dispatcher.js";

const TERMINAL = ["verified", "slashed", "expired_unverified"] as const satisfies readonly SubmissionStatus[];
type TerminalStatus = (typeof TERMINAL)[number];

export interface VerdictDeps {
  db?: typeof db;
  readSubmission?: typeof readSubmission;
  enqueueWebhook?: typeof enqueueWebhook;
  attemptDelivery?: typeof attemptDelivery;
}

export interface VerdictWebhookPayload {
  submission_id: string;
  chain_submission_id: string | null;
  escrow_ref: string;
  status: TerminalStatus;
  resolution_method: SubmissionResolutionMethod | null;
  tx_hash: string | null;
}

export function buildVerdictWebhookPayload(
  sub: {
    id: string;
    chain_submission_id: string | null;
    escrow_ref: string;
    resolution_method: SubmissionResolutionMethod | null;
  },
  status: TerminalStatus,
  txHash?: string | null
): VerdictWebhookPayload {
  return {
    submission_id: sub.id,
    chain_submission_id: sub.chain_submission_id,
    escrow_ref: sub.escrow_ref,
    status,
    resolution_method: sub.resolution_method,
    tx_hash: txHash ?? null,
  };
}

/** Single writer for "this submission reached a terminal on-chain verdict".
 * Called from every place a verdict can first be observed (the Finalized
 * event, the keeper's own finalize/resolve calls, the chain reconcile pass)
 * and safe to call repeatedly: the webhook fires only on the call that
 * actually moves the row into its terminal status.
 *
 * The transition and its webhook_delivery rows commit in one transaction, so
 * neither exists without the other; sending happens after the commit. The
 * chain read stays outside it: no connection is held across an RPC call.
 *
 * How the verdict was reached is read back from the contract, never assumed —
 * a window that elapsed without consensus must not be recorded as consensus.
 * The resolution_method is read before transitioning so that the terminal
 * status and resolution_method are written in the same atomic update, and
 * the webhook payload includes resolution_method. If the chain read or the
 * transaction fails, nothing has changed and the caller's retry path redoes
 * both (and the webhook still fires on that retry). */
export async function recordTerminalVerdict(
  submissionRowId: string,
  status: string,
  txHash?: string | null,
  closedAt?: Date,
  deps: VerdictDeps = {}
) {
  if (!TERMINAL.includes(status as TerminalStatus)) return;
  const terminal = status as TerminalStatus;
  const database = deps.db ?? db;
  const readOnChain = deps.readSubmission ?? readSubmission;
  const enqueue = deps.enqueueWebhook ?? enqueueWebhook;

  const sub = await database.selectFrom("submission").selectAll().where("id", "=", submissionRowId).executeTakeFirst();
  if (!sub) return;

  let resolutionMethod = sub.resolution_method;
  if (!resolutionMethod && sub.chain_submission_id) {
    const record = await readOnChain(sub.chain_submission_id);
    if (record) {
      resolutionMethod = fromChainResolutionMethod(record.resolution_method);
    }
  }

  const finalizeTxHash = sub.finalize_tx_hash ?? txHash ?? null;

  // Concurrent callers serialise on the row lock: the second one re-checks
  // `status != terminal` after the first commits, matches nothing and enqueues
  // nothing.
  const { transitioned, enqueued } = await database.transaction().execute(async (trx) => {
    const transitioned = await trx
      .updateTable("submission")
      .set({
        status: terminal,
        resolution_method: resolutionMethod,
        finalize_tx_hash: finalizeTxHash,
        updated_at: new Date(),
      })
      .where("id", "=", submissionRowId)
      .where("status", "!=", terminal)
      .returningAll()
      .executeTakeFirst();
    const enqueued = transitioned
      ? await enqueue(
          trx,
          transitioned.marketplace_id,
          `submission.${terminal}`,
          buildVerdictWebhookPayload(transitioned, terminal, txHash)
        )
      : [];
    return { transitioned, enqueued };
  });
  sendEnqueued(enqueued, deps.attemptDelivery);

  // Filled in whenever they are still missing, so a call that knows the
  // finalize transaction can complete a row first written by one that did not.
  if (!transitioned && (!sub.resolution_method || (!sub.finalize_tx_hash && finalizeTxHash))) {
    await database
      .updateTable("submission")
      .set({
        resolution_method: sub.resolution_method ?? resolutionMethod,
        finalize_tx_hash: sub.finalize_tx_hash ?? finalizeTxHash,
      })
      .where("id", "=", sub.id)
      .execute();
  }

  if (terminal === "expired_unverified") {
    // A challenge that lapsed without a resolution is closed out off-chain
    // too, as expired: a challenged submission only ends this way when its
    // challenge expired. The keeper gets here before the indexer has seen
    // ChallengeExpired, and both write the same outcome.
    await database
      .updateTable("challenge")
      .set({ resolved_at: closedAt ?? new Date(), resolution: "expired" })
      .where("submission_id", "=", sub.id)
      .where("resolved_at", "is", null)
      .execute();
  }
}

/** Keeps what the keeper paid for the transaction that finalized a submission.
 * Written only if that is the transaction on record: when somebody else's got
 * there first, the keeper's fee is not the cost of this verdict. */
export async function recordFinalizeFee(
  submissionRowId: string,
  { txHash, feeStroops }: { txHash: string | null; feeStroops: bigint | null }
): Promise<void> {
  if (txHash === null || feeStroops === null) return;
  await db
    .updateTable("submission")
    .set({ finalize_fee_stroops: feeStroops.toString() })
    .where("id", "=", submissionRowId)
    .where("finalize_tx_hash", "=", txHash)
    .execute();
}
