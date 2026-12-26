/** The deployment's numbers, already formatted. The glossary itself holds no
 * number: every rate, length and amount comes from `/v1/config` through
 * these, so the page cannot drift from the contract it describes. */
export interface GlossaryValues {
  /** Minimum agent bond as a share of the escrow value, e.g. "5%". */
  agentBond: string;
  /** Minimum challenger bond as a share of the escrow value. */
  challengerBond: string;
  /** How long the window is, e.g. "1 hour for every submission". */
  window: string;
  /** Minimum stake for a re-executor's votes to count, e.g. "500 XLM". */
  minStake: string;
  /** Fewest votes a verdict needs, e.g. "3". */
  quorum: string;
  /** Bonded supermajority, e.g. "66%". */
  supermajority: string;
  /** An upheld challenger's share of the agent's bond, e.g. "20%". */
  challengerShare: string;
  /** Share of its stake a re-executor loses for a vote proven wrong. */
  reexecutorSlash: string;
}

export interface GlossaryTerm {
  /** The anchor: `/glossary#<id>`. */
  id: string;
  term: string;
  definition: string;
}

export interface GlossarySection {
  title: string;
  note?: string;
  terms: GlossaryTerm[];
}

/** Anchors other pages link to. */
export const GLOSSARY_ANCHORS = {
  attestation: "attestation",
  challenge: "challenge",
  proof: "proof-of-re-execution",
} as const;

/** Every term, in plain words, grouped the way a visitor meets them. */
export function glossary(v: GlossaryValues): GlossarySection[] {
  return [
    {
      title: "Submissions and verdicts",
      terms: [
        {
          id: "bond",
          term: "Bond",
          definition: `Tokens an agent locks in the contract when it submits work, at least ${v.agentBond} of the escrow value it declares. The agent gets the bond back when the work is verified or expires, and loses it when the work is slashed. A challenger posts a bond too.`,
        },
        {
          id: "challenge-window",
          term: "Challenge window",
          definition: `How long anyone can challenge a submission after it is made: ${v.window}. If it closes with no challenge and no quorum, the work is verified by default.`,
        },
        {
          id: "verified-by-default",
          term: "Verified by default",
          definition:
            "The challenge window closed with no challenge and no quorum of re-executors, so the work was not replayed to quorum. The agent's bond is returned, and the verdict says it was reached this way.",
        },
        {
          id: "slashed",
          term: "Slashed",
          definition: `A bonded supermajority of re-executors replayed the work and found the claimed output wrong. The agent's bond is forfeited: a challenger who disputed the work gets their own bond back plus ${v.challengerShare} of the agent's, and the rest goes to the treasury.`,
        },
        {
          id: "expired-unverified",
          term: "Expired, unverified",
          definition:
            "Nothing was established either way: a challenge that no quorum could decide, or a window that closed with a mismatch reported but no quorum. Every bond is returned and nobody is slashed.",
        },
      ],
    },
    {
      title: "Challenges and re-execution",
      terms: [
        {
          id: "challenge",
          term: "Challenge",
          definition: `A bonded dispute that anyone but the agent can open while the window is open, with a bond of at least ${v.challengerBond} of the escrow value. It is decided by a quorum of re-executors replaying the work or, where the gate accepts proofs, by a proof checked on-chain. If nothing decides it within one further window, it expires and both bonds go back.`,
        },
        {
          id: "re-executor",
          term: "Re-executor",
          definition: `An independent operator, with at least ${v.minStake} staked, that runs the submitted work again and votes on-chain whether it got the claimed output. Its stake is behind every vote: one that a consensus proves wrong costs it ${v.reexecutorSlash} of that stake.`,
        },
        {
          id: "quorum",
          term: "Quorum",
          definition: `What a verdict by re-execution needs: at least ${v.quorum} re-executor votes, with ${v.supermajority} of their staked weight on one side. Short of that, nothing is decided by vote.`,
        },
        {
          id: "attestation",
          term: "Attestation",
          definition:
            "A re-executor's vote on a submission, recorded on-chain: match or mismatch, with the output hash it computed. Verity also signs an attestation of each final verdict, which anyone can check against the API's published signing key.",
        },
      ],
    },
    {
      title: "Proofs (EscrowGate v2)",
      note: "Proof-settled disputes belong to EscrowGate v2. A deployment that runs v1 produces and accepts no proofs, and decides every dispute by re-execution.",
      terms: [
        {
          id: "task-program",
          term: "Task program",
          definition:
            "The program a proof-settled task runs, registered before any submission uses it. A proof shows that this program, and no other, produced the output.",
        },
        {
          id: "image-id",
          term: "Image ID",
          definition:
            "The hash that names a task program. A proof is checked against the image ID the task allows, so a proof of some other program is refused.",
        },
        {
          id: "proof-of-re-execution",
          term: "Proof of re-execution",
          definition:
            "A succinct proof that the task program ran on an input with the submitted hash and produced the claimed output. It covers the computation, not the input data: it cannot show that the input itself was correct, current or the one a buyer meant.",
        },
        {
          id: "verifier-contract",
          term: "Verifier contract",
          definition:
            "An on-chain contract that checks proofs of one proof system. A registry maps each proof system to its verifier contract, so the gate checks a proof there rather than taking anyone's word for it.",
        },
      ],
    },
  ];
}
