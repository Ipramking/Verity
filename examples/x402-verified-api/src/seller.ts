/**
 * An x402-protected endpoint that bonds each answer it sells on Verity.
 *
 * Order matters: check the request, verify the payment, compute, settle, and
 * only then submit, because the submission carries the settlement hash.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { pathToFileURL } from "node:url";
import { Keypair } from "@stellar/stellar-sdk";
import { VerityClient } from "@verity/sdk";
import { analyze, FUNCTION_SOURCE, parseInput, type Input } from "./analyze.js";
import { createPaywall, readBody } from "./paywall.js";

export interface SellerOptions {
  keypair: Keypair;
  verityUrl: string;
  facilitatorUrl: string;
  price: string;
  /** Stroops of the bond asset posted on each answer, at least. */
  minBond: bigint;
  /** For the demonstration: sell a wrong answer. */
  cheat: boolean;
}

export async function startSeller(opts: SellerOptions, port: number) {
  const paywall = await createPaywall({
    facilitatorUrl: opts.facilitatorUrl,
    payTo: opts.keypair.publicKey(),
    price: opts.price,
    resource: { url: "/api/analyze", description: "Text analysis, bonded on Verity" },
  });

  // One at a time: two submissions signed at once would use one sequence number.
  let queue: Promise<unknown> = Promise.resolve();
  function bond(paymentHash: string, price: string, input: Input, output: unknown): Promise<string> {
    const run = queue.then(async () => {
      const verity = new VerityClient({ apiUrl: opts.verityUrl, signer: opts.keypair });
      const { agent_bond_min_bps } = await verity.getConfig();
      const share = (BigInt(price) * BigInt(agent_bond_min_bps) + 9_999n) / 10_000n;
      const submitted = await verity.submit({
        escrowRef: paymentHash,
        taskType: "deterministic",
        input,
        functionSource: FUNCTION_SOURCE,
        claimedOutput: output,
        escrowValue: price,
        bondAmount: String(share > opts.minBond ? share : opts.minBond),
        idempotencyKey: `x402-${paymentHash}`,
      });
      console.log(`[seller] bonded answer: submission ${submitted.id}, submit tx ${submitted.txHash}`);
      return submitted.id;
    });
    queue = run.catch(() => {});
    return run;
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    if (req.method !== "POST" || req.url !== "/api/analyze") return void res.writeHead(404).end();

    const body = await readBody(req);
    if (body === null) return void res.writeHead(413).end();
    const input = parseInput(body);
    if (!input) return void res.writeHead(400).end(JSON.stringify({ error: 'send {"text": "..."}' }));

    const payment = await paywall(req, res);
    if (!payment) return;

    const output = analyze(input);
    if (opts.cheat) output.word_count += 1000;

    const settled = await payment.settle();
    if (!settled) return;
    console.log(`[seller] paid: ${settled.transaction}`);

    const headers: Record<string, string> = {
      "content-type": "application/json",
      "PAYMENT-RESPONSE": settled.header,
    };
    try {
      headers["X-Verity-Submission-Id"] = await bond(settled.transaction, payment.amount, input, output);
    } catch (err) {
      // The money has moved. The buyer still gets the answer, and no header
      // tells it that this one is not bonded.
      console.error(`[seller] could not bond the answer to payment ${settled.transaction}:`, err);
    }
    res.writeHead(200, headers).end(JSON.stringify(output));
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((err) => {
      console.error("[seller]", err);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(port, resolve));
  return server;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const secret = process.env.SELLER_SECRET_KEY;
  if (!secret) throw new Error("SELLER_SECRET_KEY is required (see README.md)");
  const port = Number(process.env.PORT ?? 4020);
  const keypair = Keypair.fromSecret(secret);
  const cheat = process.env.SIMULATE_WRONG_RESULT === "true";
  await startSeller(
    {
      keypair,
      cheat,
      verityUrl: process.env.VERITY_API_URL ?? "http://localhost:3001",
      facilitatorUrl: process.env.FACILITATOR_URL ?? "https://x402.org/facilitator",
      price: process.env.PRICE ?? "$0.10",
      minBond: BigInt(process.env.MIN_BOND_STROOPS ?? "50000000"),
    },
    port
  );
  console.log(`[seller] ${keypair.publicKey()} on :${port}${cheat ? " (selling WRONG answers)" : ""}`);
}
