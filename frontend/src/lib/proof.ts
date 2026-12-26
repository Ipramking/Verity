import { z } from "zod";

/** `GET /v1/submissions/:id/proof` when no proof has been recorded. */
const none = z.object({ available: z.literal(false), reason: z.string().optional() });

/** The stored `zk_proof` row, which carries no `available` field. */
const recorded = z.object({
  id: z.string(),
  submission_id: z.string(),
  proof_system: z.string().nullable(),
  verifier_contract: z.string().nullable(),
  tx_hash: z.string().nullable(),
  verified_onchain: z.boolean().nullable(),
  cost: z.string().nullable(),
  proving_time_ms: z.number().nullable(),
});

export type ProofStatus =
  | { kind: "none"; reason: string | null }
  | ({ kind: "recorded" } & z.infer<typeof recorded>)
  | { kind: "unknown" };

export function parseProofStatus(json: unknown): ProofStatus {
  const absent = none.safeParse(json);
  if (absent.success) return { kind: "none", reason: absent.data.reason ?? null };
  const row = recorded.safeParse(json);
  if (row.success) return { kind: "recorded", ...row.data };
  return { kind: "unknown" };
}
