/**
 * Pays for an answer over x402, then holds the seller to it: checks the payment
 * on the ledger, waits for Verity's verdict and verifies the signed attestation
 * against what was paid, sent and received.
 */
import { readFileSync } from "node:fs";
import { Keypair, TransactionBuilder } from "@stellar/stellar-sdk";
import { VerityClient, verifyAttestation } from "@verity/sdk";
import { decodePaymentResponseHeader } from "@x402/core/http";
import { wrapFetchWithPayment, x402Client } from "@x402/fetch";
import { createEd25519Signer, USDC_TESTNET_ADDRESS } from "@x402/stellar";
import { ExactStellarScheme } from "@x402/stellar/exact/client";
import { mismatches, paid, type BalanceChange } from "./verify.js";

const NETWORK = "stellar:testnet";
const HORIZON = "https://horizon-testnet.stellar.org";
const USDC_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
const EXPLORER = "https://stellar.expert/explorer/testnet/tx";

const secret = process.env.BUYER_SECRET_KEY;
if (!secret) throw new Error("BUYER_SECRET_KEY is required (see README.md)");
const keypair = Keypair.fromSecret(secret);
const sellerUrl = process.env.SELLER_URL ?? "http://localhost:4020";
const verityUrl = process.env.VERITY_API_URL ?? "http://localhost:3001";
const maxPrice = BigInt(process.env.MAX_PRICE_STROOPS ?? "1000000"); // 0.10 USDC

// What the buyer trusts comes from the deployment record, never from the seller
// or from the API being checked.
const deployment = JSON.parse(
  readFileSync(process.env.DEPLOYMENT_FILE ?? new URL("../../../deployments/testnet.json", import.meta.url), "utf8")
) as { escrow_gate_contract_id: string; network_passphrase: string; attestation_public_key: string };

let quoted: { amount: string; payTo: string } | undefined;
const client = new x402Client().register(NETWORK, new ExactStellarScheme(createEd25519Signer(secret, NETWORK)));
client.onBeforePaymentCreation(async ({ selectedRequirements: r }) => {
  if (r.asset !== USDC_TESTNET_ADDRESS || BigInt(r.amount) > maxPrice) {
    return { abort: true, reason: `the seller asks ${r.amount} of ${r.asset}, above the limit` };
  }
  quoted = { amount: r.amount, payTo: r.payTo };
});

const input = { text: process.argv[2] ?? "pay first, then check what you were sold" };
const res = await wrapFetchWithPayment(fetch, client)(`${sellerUrl}/api/analyze`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(input),
});
const settlement = res.headers.get("PAYMENT-RESPONSE");
if (!res.ok || !settlement || !quoted) throw new Error(`not served: ${res.status} ${await res.text()}`);
const response = await res.json();
const paymentHash = decodePaymentResponseHeader(settlement).transaction;
console.log(`[buyer] paid ${quoted.amount} stroops of USDC: ${EXPLORER}/${paymentHash}`);
console.log("[buyer] answer:", response);

// The seller names the hash, so look it up before relying on it.
async function balanceChanges(hash: string): Promise<BalanceChange[]> {
  for (let attempt = 0; attempt < 10; attempt++) {
    const found = await fetch(`${HORIZON}/transactions/${hash}/operations`);
    if (found.ok) {
      const page = (await found.json()) as { _embedded: { records: { asset_balance_changes?: BalanceChange[] }[] } };
      return page._embedded.records.flatMap((r) => r.asset_balance_changes ?? []);
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`payment ${hash} is not on the ledger`);
}
const payment = {
  from: keypair.publicKey(),
  to: quoted.payTo,
  amount: BigInt(quoted.amount),
  assetCode: "USDC",
  assetIssuer: USDC_ISSUER,
};
if (!paid(await balanceChanges(paymentHash), payment)) throw new Error(`${paymentHash} is not my payment`);

const id = res.headers.get("X-Verity-Submission-Id");
if (!id) throw new Error("the seller took the payment and bonded nothing");
const verity = new VerityClient({
  apiUrl: verityUrl,
  signer: keypair,
  networkPassphrase: deployment.network_passphrase,
  escrowGateContractId: deployment.escrow_gate_contract_id,
});
console.log(`[buyer] submission ${id}`);

if (process.env.CHALLENGE === "true") await challenge(id);

const detail = await verity.waitForVerdict(id, { timeoutMs: 20 * 60_000 });
const attestation = verifyAttestation(await verity.waitForAttestation(id, { timeoutMs: 5 * 60_000 }), {
  trustedSigner: deployment.attestation_public_key,
  networkPassphrase: deployment.network_passphrase,
  escrowGateContractId: deployment.escrow_gate_contract_id,
  submissionId: id,
});
const wrong = mismatches(attestation, detail.submission, { paymentHash, seller: quoted.payTo, input, response });
if (wrong.length > 0) throw new Error(`the verdict is not about my purchase: ${wrong.join("; ")}`);
console.log(`[buyer] attestation verified. Verdict: ${detail.submission.status}`);
if (detail.submission.finalize_tx_hash) console.log(`[buyer] ${EXPLORER}/${detail.submission.finalize_tx_hash}`);

/** Disputes the answer with the buyer's own bond (in the deployment's bond
 * asset). Only useful while the challenge window is open. */
async function challenge(submissionId: string) {
  const call = async (path: string, body: unknown) => {
    const out = await fetch(`${verityUrl}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${await verity.getToken()}` },
      body: JSON.stringify(body),
    });
    const data = (await out.json()) as Record<string, string>;
    if (!out.ok) throw new Error(`${path}: ${out.status} ${data.error}`);
    return data;
  };
  try {
    const bond = process.env.CHALLENGE_BOND_STROOPS ?? "50000000";
    const built = await call(`/v1/submissions/${submissionId}/challenge`, { bond });
    const tx = TransactionBuilder.fromXDR(built.unsigned_transaction_xdr, deployment.network_passphrase);
    tx.sign(keypair);
    const sent = await call(`/v1/submissions/${submissionId}/challenge/relay`, { signed_transaction_xdr: tx.toXDR() });
    console.log(`[buyer] challenged: ${EXPLORER}/${sent.tx_hash}`);
  } catch (err) {
    console.log(`[buyer] no challenge opened: ${(err as Error).message}`);
  }
}
