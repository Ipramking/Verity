import type { FastifyInstance } from "fastify";
import { env, webAuthEndpoint } from "./config/env.js";
import { sep10SigningKey } from "./auth/sep10.js";
import { attestationSigningKey } from "./modules/attestations/export.js";

/**
 * SEP-1 file advertising the SEP-10 endpoint and its signing key. Served by
 * the backend because WEB_AUTH_DOMAIN points at it; a deployment whose home
 * domain is a different host should serve the same content from there.
 * SEP-1 requires Access-Control-Allow-Origin: * so browser-based wallets can read it.
 */
export async function wellKnownPlugin(app: FastifyInstance) {
  app.get("/.well-known/stellar.toml", async (_req, reply) => {
    reply.type("text/plain");
    reply.header("Access-Control-Allow-Origin", "*");
    return [
      `NETWORK_PASSPHRASE="${env.NETWORK_PASSPHRASE}"`,
      `WEB_AUTH_ENDPOINT="${webAuthEndpoint}"`,
      ...(env.WEB_AUTH_CONTRACT_ID
        ? [
            `WEB_AUTH_FOR_CONTRACTS_ENDPOINT="${webAuthEndpoint}/contract"`,
            `WEB_AUTH_CONTRACT_ID="${env.WEB_AUTH_CONTRACT_ID}"`,
          ]
        : []),
      `SIGNING_KEY="${sep10SigningKey}"`,
      `VERITY_ATTESTATION_SIGNING_KEY="${attestationSigningKey}"`,
    ].join("\n");
  });
}
