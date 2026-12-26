import type { Challenge } from "./types";

export type ChallengeTone = "pending" | "slashed" | "verified" | "expired";

export interface ChallengeOutcome {
  /** Badge text: Upheld, Rejected, Expired or Open. */
  label: string;
  tone: ChallengeTone;
  /** One line, for the challenges list. */
  note: string;
  /** A sentence or two, for the submission page's Challenge card. */
  detail: string;
}

const UPHELD_BONDS = "The challenger got their bond back plus a share of the agent's.";
const REJECTED_BONDS = "The challenger's bond went to the agent.";

/** What happened to a challenge, worded from how it was decided.
 *
 * An upheld or rejected challenge credits the method that decided it:
 * re-execution consensus or a proof checked on-chain. When the method is null
 * or unknown (not mirrored from the contract yet), it says "Resolved on-chain"
 * rather than guess, as `describeVerdict` does. A challenge closed with no
 * resolution expired. An open one names both ways it can be decided, without
 * claiming the deployment in front of you accepts proofs. */
export function describeChallenge(
  c: Pick<Challenge, "resolution" | "resolution_method" | "resolved_at">
): ChallengeOutcome {
  const method = c.resolution_method;
  if (c.resolution === "upheld") {
    const label = "Upheld";
    const tone = "slashed";
    if (method === "reexecution_consensus") {
      return {
        label,
        tone,
        note: "Re-execution consensus found the work wrong",
        detail: `Upheld by bonded re-execution consensus: the work was found wrong. ${UPHELD_BONDS}`,
      };
    }
    if (method === "zk_proof") {
      return {
        label,
        tone,
        note: "A proof showed a different output",
        detail: `Upheld: a proof that the work was re-run was checked on-chain and showed a different output. ${UPHELD_BONDS}`,
      };
    }
    return { label, tone, note: "Resolved on-chain", detail: `Upheld. Resolved on-chain: the work was found wrong. ${UPHELD_BONDS}` };
  }
  if (c.resolution === "rejected") {
    const label = "Rejected";
    const tone = "verified";
    if (method === "reexecution_consensus") {
      return {
        label,
        tone,
        note: "Re-execution consensus found the work right",
        detail: `Rejected by bonded re-execution consensus: the work was found right. ${REJECTED_BONDS}`,
      };
    }
    if (method === "zk_proof") {
      return {
        label,
        tone,
        note: "A proof showed the claimed output",
        detail: `Rejected: the proof showed the claimed output. ${REJECTED_BONDS}`,
      };
    }
    return { label, tone, note: "Resolved on-chain", detail: `Rejected. Resolved on-chain: the work was found right. ${REJECTED_BONDS}` };
  }
  if (c.resolved_at) {
    return {
      label: "Expired",
      tone: "expired",
      note: "Not decided in time; both bonds returned",
      detail: "Expired: it was not decided within a further window. Both bonds were returned.",
    };
  }
  return {
    label: "Open",
    tone: "pending",
    note: "Awaiting re-execution consensus or a proof",
    detail:
      "Open. It is decided when a quorum of re-executors reaches consensus, or by a proof checked on-chain where the gate accepts proofs. Otherwise it expires one window after it was opened.",
  };
}
