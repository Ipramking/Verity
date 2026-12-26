/** Test support: the real index.ts as a process, against a stub backend and
 * stub contract bindings. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Keypair, Networks, WebAuth } from "@stellar/stellar-sdk";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const INDEX_PATH = fileURLToPath(new URL("./index.ts", import.meta.url));
const AGENT_ROOT = fileURLToPath(new URL("..", import.meta.url));
const CONTRACT_ID = "CDUMMY000000000000000000000000000000000000000000000000000000";
const INPUT = Buffer.from(JSON.stringify({ n: 1 }));
const FUNCTION = Buffer.from("return input.n;");
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

/** Stands in for the contract bindings: one open submission, and a vote that
 * takes STUB_VOTE_MS to confirm. */
const STUB_GATE = `
export const Errors = {};
export class Client {
  async get_submission() {
    return { result: {
      finalized: false,
      task_type: { tag: "Deterministic" },
      claimed_output_hash: Buffer.alloc(32, 1),
      input_hash: Buffer.from("${sha256(INPUT)}", "hex"),
      challenge_window_s: 3600n,
      submitted_at: BigInt(Math.floor(Date.now() / 1000)),
    } };
  }
  async attest_replay() {
    return { signAndSend: async () => {
      process.stdout.write("stub: vote sent\\n");
      await new Promise((r) => setTimeout(r, Number(process.env.STUB_VOTE_MS)));
      process.stdout.write("stub: vote confirmed\\n");
      return { sendTransactionResponse: { hash: "stub-tx" } };
    } };
  }
}
`;

function stubBackend(assigned: string[]) {
  const serverKey = Keypair.random();
  const counts = { polls: 0 };
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const host = req.headers.host ?? "127.0.0.1";
    const json = (body: unknown) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === "/.well-known/stellar.toml") {
      res.end(`SIGNING_KEY="${serverKey.publicKey()}"\nWEB_AUTH_ENDPOINT="http://${host}/auth"\n`);
    } else if (url.pathname === "/auth" && req.method === "GET") {
      const account = url.searchParams.get("account")!;
      json({ transaction: WebAuth.buildChallengeTx(serverKey, account, host, 300, Networks.TESTNET, host) });
    } else if (url.pathname === "/auth") {
      req.resume();
      json({ token: "jwt" });
    } else if (url.pathname === "/v1/config") {
      json({ escrow_gate_contract_id: CONTRACT_ID, network_passphrase: Networks.TESTNET });
    } else if (url.pathname === "/v1/reexecutors/sync") {
      json({ reexecutor: { id: "rex-1", active: true, approved: true, stake_amount: "1" } });
    } else if (url.pathname === "/v1/reexecutors/rex-1/assignments") {
      counts.polls++;
      json({
        replay_assignments: assigned.map((id) => ({
          chain_submission_id: id,
          input_ref: sha256(INPUT),
          function_ref: sha256(FUNCTION),
        })),
        spot_check_assignments: [],
      });
    } else if (url.pathname.startsWith("/v1/artifacts/")) {
      const bytes = url.pathname.endsWith(sha256(INPUT)) ? INPUT : FUNCTION;
      json({ content_base64: bytes.toString("base64") });
    } else {
      json({});
    }
  });
  return { server, counts };
}

export async function startWorker(assigned: string[], voteMs: number, env: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "verity-rex-stop-"));
  writeFileSync(join(dir, "gate.mjs"), STUB_GATE);
  writeFileSync(
    join(dir, "hooks.mjs"),
    `export async function resolve(specifier, context, next) {
  if (specifier === "escrow-gate") return { url: new URL("./gate.mjs", import.meta.url).href, shortCircuit: true };
  return next(specifier, context);
}
`
  );
  writeFileSync(join(dir, "register.mjs"), `import { register } from "node:module";\nregister("./hooks.mjs", import.meta.url);\n`);

  const { server, counts } = stubBackend(assigned);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const backend = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const proc = spawn(
    process.execPath,
    ["--import", "tsx", "--import", pathToFileURL(join(dir, "register.mjs")).href, INDEX_PATH],
    {
      cwd: AGENT_ROOT,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        BACKEND_URL: backend,
        ESCROW_GATE_CONTRACT_ID: CONTRACT_ID,
        REEXECUTOR_SECRET_KEY: Keypair.random().secret(),
        CONNECTIVITY_CHECK_URL: backend,
        INTERNET_CHECK_URL: backend,
        POLL_INTERVAL_MS: "250",
        STUB_VOTE_MS: String(voteMs),
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    }
  );
  let output = "";
  proc.stdout.on("data", (chunk) => (output += chunk));
  proc.stderr.on("data", (chunk) => (output += chunk));
  const exited = new Promise<number | null>((resolve) => proc.on("close", (code) => resolve(code)));

  return {
    proc,
    counts,
    exited,
    output: () => output,
    async until(done: () => boolean, what: string) {
      const deadline = Date.now() + 60_000;
      while (!done()) {
        assert.ok(Date.now() < deadline && proc.exitCode === null, `no ${what}:\n${output}`);
        await sleep(10);
      }
    },
    cleanUp() {
      proc.kill("SIGKILL");
      server.closeAllConnections();
      server.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
