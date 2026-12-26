/**
 * An x402 endpoint whose payments wait in `example-marketplace-escrow` for
 * Verity's verdict.
 *
 * Three roles. The buyer pays. The operator runs this service: it is the x402
 * `payTo`, moves each payment into escrow and hands refunds back, and the buyer
 * has to trust it for both. The seller does the work, bonds it, and is paid by
 * the escrow only if the work is verified.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { Asset, BASE_FEE, Horizon, Keypair, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { analyze, FUNCTION_SOURCE, parseInput } from "@verity/example-x402-verified-api/analyze";
import { createPaywall, readBody } from "@verity/example-x402-verified-api/paywall";
import { canonicalHash, VerityClient } from "@verity/sdk";
import { USDC_TESTNET_ADDRESS } from "@x402/stellar";
import { escrowClient, escrowRef } from "./escrow.ts";
import { handleVerdict } from "./worker.ts";

const usdc = new Asset("USDC", "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5");
const horizon = new Horizon.Server("https://horizon-testnet.stellar.org");
const EXPLORER = "https://stellar.expert/explorer/testnet/tx";

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required (see README.md)`);
  return value;
}
const operator = Keypair.fromSecret(required("OPERATOR_SECRET_KEY"));
const seller = Keypair.fromSecret(required("SELLER_SECRET_KEY"));
const webhookSecret = required("WEBHOOK_SECRET");
const webhookUrl = required("WEBHOOK_URL");
const port = Number(process.env.PORT ?? 4021);
const verityUrl = process.env.VERITY_API_URL ?? "http://localhost:3001";
const cheat = process.env.SIMULATE_WRONG_RESULT === "true";
const minBond = process.env.MIN_BOND_STROOPS ?? "50000000";
const deployment = JSON.parse(
  readFileSync(process.env.DEPLOYMENT_FILE ?? new URL("../../deployments/testnet.json", import.meta.url), "utf8")
) as { example_marketplace_escrow_contract_id: string };
const escrowId = deployment.example_marketplace_escrow_contract_id;

/** What the worker needs when a verdict arrives, by chain submission id. It is
 * on disk because a restart must not forget who gets a refund. */
interface Held {
  escrowId: string;
  buyer: string;
  amount: string;
  released?: boolean;
  /** The signed refund payment, stored before it is sent. */
  refund?: string;
}
const stateFile = new URL("./state.json", import.meta.url);
const state: Record<string, Held> = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : {};
const save = () => writeFileSync(stateFile, JSON.stringify(state, null, 2), { mode: 0o600 });

/** One at a time: everything here spends a sequence number of one account. */
let queue: Promise<unknown> = Promise.resolve();
function serially<T>(work: () => Promise<T>): Promise<T> {
  const run = queue.then(work);
  queue = run.catch(() => {});
  return run;
}

async function signedRefund(to: string, amount: string): Promise<string> {
  const stroops = BigInt(amount);
  const tx = new TransactionBuilder(await horizon.loadAccount(operator.publicKey()), {
    fee: BASE_FEE,
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(
      Operation.payment({
        destination: to,
        asset: usdc,
        amount: `${stroops / 10_000_000n}.${String(stroops % 10_000_000n).padStart(7, "0")}`,
      })
    )
    // No expiry, so sending the same envelope again can never pay twice.
    .setTimeout(0)
    .build();
  tx.sign(operator);
  return tx.toXDR();
}

/** Passes a refund on to the buyer, exactly once across retries. */
async function refund(held: Held) {
  held.refund ??= await signedRefund(held.buyer, held.amount);
  save();
  const tx = TransactionBuilder.fromXDR(held.refund, Networks.TESTNET);
  try {
    const sent = await horizon.submitTransaction(tx);
    console.log(`[worker] refunded the buyer: ${EXPLORER}/${sent.hash}`);
  } catch (err) {
    const codes = (err as { response?: { data?: { extras?: { result_codes?: { transaction?: string } } } } }).response
      ?.data?.extras?.result_codes;
    // The sequence number went to something else, so this envelope is dead.
    if (codes?.transaction === "tx_bad_seq") delete held.refund;
    save();
    throw err;
  }
}

async function onWebhook(req: IncomingMessage, res: ServerResponse) {
  const body = await readBody(req, 65_536);
  if (body === null) return void res.writeHead(413).end();
  let event = "";
  const status = await handleVerdict(
    {
      secret: webhookSecret,
      escrowFor: async (id) => {
        event = (JSON.parse(body) as { event: string }).event;
        return state[id] ? BigInt(state[id].escrowId) : null;
      },
      release: (heldId, id) =>
        serially(async () => {
          const held = state[id];
          if (!held.released) {
            const escrow = await escrowClient(escrowId, operator);
            const { hash } = await escrow.release(heldId, id);
            held.released = true;
            save();
            console.log(`[worker] ${event}: released escrow ${heldId}: ${EXPLORER}/${hash}`);
          }
          if (event !== "submission.verified") await refund(held);
        }),
    },
    {
      timestamp: String(req.headers["x-verity-timestamp"] ?? ""),
      deliveryId: String(req.headers["x-verity-delivery"] ?? ""),
      signature: String(req.headers["x-verity-signature"] ?? ""),
      body,
    }
  );
  res.writeHead(status).end();
}

const paywall = await createPaywall({
  facilitatorUrl: process.env.FACILITATOR_URL ?? "https://x402.org/facilitator",
  payTo: operator.publicKey(),
  price: process.env.PRICE ?? "$0.10",
  resource: { url: "/api/analyze", description: "Text analysis, paid when Verity verifies it" },
});

async function onPurchase(req: IncomingMessage, res: ServerResponse) {
  const body = await readBody(req);
  const input = body === null ? null : parseInput(body);
  if (!input) return void res.writeHead(400).end(JSON.stringify({ error: 'send {"text": "..."}' }));

  const payment = await paywall(req, res);
  if (!payment) return;
  const output = analyze(input);
  if (cheat) output.word_count += 1000;
  const settled = await payment.settle();
  if (!settled?.payer) return;
  console.log(`[service] paid to the operator: ${EXPLORER}/${settled.transaction}`);

  const answer = await serially(async () => {
    const held = { buyer: settled.payer!, amount: payment.amount };
    let created: { value: bigint; hash: string };
    try {
      const escrow = await escrowClient(escrowId, operator);
      created = await escrow.create({
        payee: seller.publicKey(),
        token: USDC_TESTNET_ADDRESS,
        amount: BigInt(payment.amount),
        inputHash: canonicalHash(input),
        deadline: Math.floor(Date.now() / 1000) + 3600,
      });
    } catch (err) {
      console.error("[service] could not escrow the payment, refunding:", err);
      await refund({ escrowId: "", ...held });
      return null;
    }
    console.log(`[service] escrow ${created.value} holds the payment: ${EXPLORER}/${created.hash}`);

    const verity = new VerityClient({ apiUrl: verityUrl, signer: seller });
    const submitted = await verity.submit({
      escrowRef: escrowRef(escrowId, created.value),
      taskType: "deterministic",
      input,
      functionSource: FUNCTION_SOURCE,
      claimedOutput: output,
      escrowValue: payment.amount,
      bondAmount: minBond,
      idempotencyKey: `x402-held-${settled.transaction}`,
    });
    state[submitted.chainSubmissionId!] = { escrowId: String(created.value), ...held };
    save();
    console.log(`[service] submission ${submitted.id}: ${EXPLORER}/${submitted.txHash}`);
    return { submissionId: submitted.id, escrowId: String(created.value) };
  });

  if (!answer) return void res.writeHead(502).end(JSON.stringify({ error: "not served; your payment was returned" }));
  res.writeHead(200, {
    "content-type": "application/json",
    "PAYMENT-RESPONSE": settled.header,
    "X-Verity-Submission-Id": answer.submissionId,
    "X-Escrow-Id": answer.escrowId,
  });
  res.end(JSON.stringify(output));
}

/** Subscribes the worker to the seller's verdicts, once per URL. */
async function subscribe() {
  const verity = new VerityClient({ apiUrl: verityUrl, signer: seller });
  const headers = { "content-type": "application/json", authorization: `Bearer ${await verity.login()}` };
  const call = async (path: string, body?: unknown) => {
    const out = await fetch(verityUrl + path, { method: body ? "POST" : "GET", headers, body: body === undefined ? undefined : JSON.stringify(body) });
    if (!out.ok) throw new Error(`${path}: ${out.status} ${await out.text()}`);
    return out.json();
  };
  const { id } = (await call("/v1/marketplaces", { name: "x402 held payment example" })) as { id: string };
  const hooks = (await call(`/v1/marketplaces/${id}/webhooks`)) as { url: string; active: boolean }[];
  if (hooks.some((h) => h.url === webhookUrl && h.active)) return;
  await call(`/v1/marketplaces/${id}/webhooks`, {
    url: webhookUrl,
    secret: webhookSecret,
    events: ["submission.verified", "submission.slashed", "submission.expired_unverified"],
  });
}

await subscribe();
createServer((req, res) => {
  const handler =
    req.method === "POST" && req.url === "/api/analyze"
      ? onPurchase
      : req.method === "POST" && req.url === "/webhook"
        ? onWebhook
        : null;
  if (!handler) return void res.writeHead(404).end();
  handler(req, res).catch((err) => {
    console.error("[service]", err);
    if (!res.headersSent) res.writeHead(500);
    res.end();
  });
}).listen(port, () => console.log(`[service] on :${port}${cheat ? " (selling WRONG answers)" : ""}`));
