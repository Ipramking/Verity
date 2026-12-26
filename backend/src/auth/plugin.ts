import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import cors from "@fastify/cors";
import { StrKey } from "@stellar/stellar-sdk";
import { z } from "zod";
import { env } from "../config/env.js";
import { HttpError } from "../http-error.js";
import { buildContractChallenge, verifyContractChallenge, type Sep45Rpc } from "./sep45.js";
import { buildChallenge, issueJwt, verifyChallenge, verifyJwt, type AccountLookup } from "./sep10.js";

declare module "fastify" {
  interface FastifyRequest {
    stellarAccount?: string;
  }
}

/** Sign-in is where identities are minted, so it gets a much lower budget
 * than the rest of the API. It applies per client address (and, for a request
 * that already carries a valid token, per account too). */
const authRateLimit = {
  config: { rateLimit: { max: env.AUTH_REQUESTS_PER_MINUTE, timeWindow: "1 minute" } },
};

export interface AuthPluginOptions {
  /** Reads the signing account from the ledger; the default asks the Soroban RPC. */
  accountLookup?: AccountLookup;
  /** Simulates SEP-45 challenges; the default is the Soroban RPC. */
  sep45Rpc?: Sep45Rpc;
}

export async function authPlugin(app: FastifyInstance, opts: AuthPluginOptions = {}) {
  await app.register(cors, {
    origin: "*",
    methods: ["GET", "POST"],
    allowedHeaders: ["Content-Type"],
    credentials: false,
  });

  app.get("/auth", authRateLimit, async (req) => {
    const query = z
      .object({
        account: z
          .string()
          .min(1)
          .refine(StrKey.isValidEd25519PublicKey, "account must be a valid Stellar public key"),
        home_domain: z.string().optional(),
      })
      .parse(req.query);
    if (query.home_domain !== undefined && query.home_domain !== env.HOME_DOMAIN) {
      throw new HttpError(400, `home_domain must be ${env.HOME_DOMAIN}`);
    }
    const transaction = buildChallenge(query.account, env.HOME_DOMAIN);
    return { transaction, network_passphrase: env.NETWORK_PASSPHRASE };
  });

  app.post("/auth", authRateLimit, async (req, reply) => {
    const body = z.object({ transaction: z.string().min(1) }).parse(req.body);
    try {
      const { account } = await verifyChallenge(body.transaction, opts.accountLookup);
      const token = issueJwt(account);
      return { token };
    } catch (err) {
      if (err instanceof HttpError) {
        reply.code(err.statusCode);
        return { error: err.message };
      }
      reply.code(400);
      return { error: err instanceof Error ? err.message : "invalid challenge" };
    }
  });

  // SEP-45 takes the token request as JSON or as a form.
  app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_req, body, done) =>
    done(null, Object.fromEntries(new URLSearchParams(body as string)))
  );

  app.get("/auth/contract", authRateLimit, async (req) => {
    const query = z.object({ account: z.string().min(1), home_domain: z.string().optional() }).parse(req.query);
    if (query.home_domain !== undefined && query.home_domain !== env.HOME_DOMAIN) {
      throw new HttpError(400, `home_domain must be ${env.HOME_DOMAIN}`);
    }
    return buildContractChallenge(query.account, opts.sep45Rpc);
  });

  app.post("/auth/contract", authRateLimit, async (req) => {
    const body = z.object({ authorization_entries: z.string().min(1).max(20_000) }).parse(req.body);
    const { account } = await verifyContractChallenge(body.authorization_entries, opts.sep45Rpc);
    return { token: issueJwt(account) };
  });

  app.get("/v1/session", { preHandler: requireAuth }, async (req) => {
    return { account: req.stellarAccount };
  });
}

export async function requireAuth(req: FastifyRequest, reply: FastifyReply) {
  const header = req.headers.authorization;
  if (!header?.startsWith("Bearer ")) {
    reply.code(401).send({ error: "missing bearer token" });
    return;
  }
  try {
    const { sub } = verifyJwt(header.slice("Bearer ".length));
    req.stellarAccount = sub;
  } catch {
    reply.code(401).send({ error: "invalid or expired token" });
  }
}
