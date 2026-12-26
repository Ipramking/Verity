/** The x402 side of a paid endpoint, step by step, so that work can happen
 * between verifying a payment and settling it. */
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  decodePaymentSignatureHeader,
  encodePaymentRequiredHeader,
  encodePaymentResponseHeader,
} from "@x402/core/http";
import { HTTPFacilitatorClient, x402ResourceServer } from "@x402/core/server";
import { ExactStellarScheme } from "@x402/stellar/exact/server";

const NETWORK = "stellar:testnet";

export async function createPaywall(opts: {
  facilitatorUrl: string;
  payTo: string;
  price: string;
  resource: { url: string; description: string };
}) {
  const payments = new x402ResourceServer(new HTTPFacilitatorClient({ url: opts.facilitatorUrl })).register(
    NETWORK,
    new ExactStellarScheme()
  );
  await payments.initialize();
  const requirements = await payments.buildPaymentRequirements({
    scheme: "exact",
    network: NETWORK,
    payTo: opts.payTo,
    price: opts.price,
  });

  async function askForPayment(res: ServerResponse, error?: string): Promise<null> {
    const required = await payments.createPaymentRequiredResponse(
      requirements,
      { ...opts.resource, mimeType: "application/json" },
      error
    );
    res.writeHead(402, {
      "content-type": "application/json",
      "PAYMENT-REQUIRED": encodePaymentRequiredHeader(required),
    });
    res.end(JSON.stringify(required));
    return null;
  }

  /** Verifies the request's payment. Answers 402 itself and returns null if
   * there is none that will do. `settle` moves the money. */
  return async function verify(req: IncomingMessage, res: ServerResponse) {
    const header = req.headers["payment-signature"];
    if (typeof header !== "string") return askForPayment(res);
    const payment = decodePaymentSignatureHeader(header);
    const accepted = payments.findMatchingRequirements(requirements, payment);
    if (!accepted) return askForPayment(res, "payment does not match the price");
    const verified = await payments.verifyPayment(payment, accepted);
    if (!verified.isValid) return askForPayment(res, verified.invalidReason);

    return {
      /** The price in the asset's smallest unit. */
      amount: accepted.amount,
      async settle() {
        const settled = await payments.settlePayment(payment, accepted);
        if (!settled.success) return askForPayment(res, settled.errorReason);
        return {
          transaction: settled.transaction,
          payer: settled.payer ?? verified.payer,
          header: encodePaymentResponseHeader(settled),
        };
      },
    };
  };
}

/** The request body, or null once it is over the limit. */
export async function readBody(req: IncomingMessage, limit = 16_384): Promise<string | null> {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > limit) return null;
  }
  return body;
}
