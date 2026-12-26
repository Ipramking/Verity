/** How a submission's verdict was reached, as the API reports it: on a
 * submission, in webhook payloads and in an attestation's claim.
 *
 * - `reexecution_consensus`: a bonded supermajority of re-executors replayed
 *   the work and agreed.
 * - `window_elapsed`: the challenge window closed without a bonded consensus.
 *   The work was not replayed to quorum.
 * - `zk_proof`: settled by a proof. EscrowGate v1 refuses this method, so no
 *   submission resolves this way today. */
export type ResolutionMethod = "reexecution_consensus" | "window_elapsed" | "zk_proof";
