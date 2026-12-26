/** Pays over x402, then watches where the money ends up. */
import { Horizon } from "@stellar/stellar-sdk";
import { VerityClient } from "@verity/sdk";
import { decodePaymentResponseHeader } from "@x402/core/http";
import { wrapFetchWithPayment, x402Client } from "@x402/fetch";
import { createEd25519Signer } from "@x402/stellar";
import { ExactStellarScheme } from "@x402/stellar/exact/client";

const NETWORK = "stellar:testnet";
const secret = process.env.BUYER_SECRET_KEY;
if (!secret) throw new Error("BUYER_SECRET_KEY is required (see README.md)");
const signer = createEd25519Signer(secret, NETWORK);
const horizon = new Horizon.Server("https://horizon-testnet.stellar.org");

const usdcBalance = async () =>
  (await horizon.loadAccount(signer.address)).balances.find(
    (b) => "asset_code" in b && b.asset_code === "USDC"
  )!.balance;

const client = new x402Client().register(NETWORK, new ExactStellarScheme(signer));
client.onBeforePaymentCreation(async ({ selectedRequirements: r }) => {
  if (BigInt(r.amount) > 1_000_000n) return { abort: true, reason: `the price ${r.amount} is above 0.10 USDC` };
});

const before = await usdcBalance();
const res = await wrapFetchWithPayment(fetch, client)(`${process.env.SERVICE_URL ?? "http://localhost:4021"}/api/analyze`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ text: process.argv[2] ?? "hold my money until this is checked" }),
});
const settlement = res.headers.get("PAYMENT-RESPONSE");
const id = res.headers.get("X-Verity-Submission-Id");
if (!res.ok || !settlement || !id) throw new Error(`not served: ${res.status} ${await res.text()}`);
console.log(`[buyer] had ${before} USDC, paid in ${decodePaymentResponseHeader(settlement).transaction}`);
console.log("[buyer] answer:", await res.json());

const verity = new VerityClient({ apiUrl: process.env.VERITY_API_URL ?? "http://localhost:3001" });
const { submission } = await verity.waitForVerdict(id, { timeoutMs: 20 * 60_000 });
console.log(`[buyer] verdict: ${submission.status}`);
if (submission.status !== "verified") {
  for (let i = 0; (await usdcBalance()) !== before; i++) {
    if (i === 60) throw new Error("no refund arrived: ask the operator");
    await new Promise((r) => setTimeout(r, 3000));
  }
}
console.log(`[buyer] now has ${await usdcBalance()} USDC`);
