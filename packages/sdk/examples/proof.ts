/**
 * Reads a submission's verdict and its proof record from a running deployment
 * (`pnpm dev`), and checks that the two agree. It needs no key and sends no
 * transaction.
 *
 *   SUBMISSION_ID      the submission's UUID (required)
 *   VERITY_API_URL     default http://localhost:3001
 *   VERITY_DEPLOYMENT  default testnet: deployments/<name>.json
 *
 * Exits 1 when the verdict says it was settled by `zk_proof` but no proof
 * record says it was verified on-chain. It does not re-verify the proof.
 */
import { readFileSync } from "node:fs";
import { VerityClient } from "../src/index.js";

/** stellar.expert's name for a network, from the trusted deployment record. */
function explorerNetwork(passphrase: string): string | null {
  if (passphrase === "Test SDF Network ; September 2015") return "testnet";
  if (passphrase === "Public Global Stellar Network ; September 2015") return "public";
  return null;
}

async function main() {
  const id = process.env.SUBMISSION_ID;
  if (!id) throw new Error("Set SUBMISSION_ID to a submission's UUID");

  // The network comes from the deployment record, never from the API being
  // checked, as in examples/submit.ts.
  const name = process.env.VERITY_DEPLOYMENT ?? "testnet";
  const deployment = JSON.parse(
    readFileSync(new URL(`../../../deployments/${name}.json`, import.meta.url), "utf8")
  ) as { network_passphrase: string; escrow_gate_contract_id: string };
  const network = explorerNetwork(deployment.network_passphrase);
  const link = (kind: "tx" | "contract", value: string | null) =>
    value && network ? `https://stellar.expert/explorer/${network}/${kind}/${value}` : (value ?? "none");

  const client = new VerityClient({
    apiUrl: process.env.VERITY_API_URL ?? "http://localhost:3001",
    networkPassphrase: deployment.network_passphrase,
    escrowGateContractId: deployment.escrow_gate_contract_id,
  });

  const { submission } = await client.getSubmission(id);
  console.log(`Submission ${submission.id}`);
  console.log(`  verdict:           ${submission.status}`);
  console.log(`  resolution method: ${submission.resolution_method ?? "not recorded yet"}`);
  console.log(`  finalize tx:       ${link("tx", submission.finalize_tx_hash)}`);

  const proof = await client.getProof(id);
  if (proof.kind === "none") {
    console.log(`Proof record: none. ${proof.reason}`);
  } else {
    console.log("Proof record:");
    console.log(`  proof system:      ${proof.proofSystem ?? "not recorded"}`);
    console.log(`  verifier contract: ${link("contract", proof.verifierContract)}`);
    console.log(`  verified on-chain: ${proof.verifiedOnchain === null ? "not checked" : proof.verifiedOnchain}`);
    console.log(`  verification tx:   ${link("tx", proof.txHash)}`);
    console.log(`  proving time:      ${proof.provingTimeMs === null ? "not recorded" : `${proof.provingTimeMs} ms`}`);
    console.log(`  cost:              ${proof.cost ?? "not recorded"}`);
    console.log(`  recorded at:       ${proof.createdAt}`);
  }

  // A verdict that credits a proof must have one the chain verified.
  if (submission.resolution_method === "zk_proof" && !(proof.kind === "recorded" && proof.verifiedOnchain === true)) {
    console.error("The verdict says zk_proof, but no proof record says it was verified on-chain.");
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error("SDK proof example failed:", err);
  process.exit(1);
});
