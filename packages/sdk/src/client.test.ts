import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  Account,
  Address,
  Asset,
  BASE_FEE,
  Contract,
  Keypair,
  Operation,
  StrKey,
  Transaction,
  TransactionBuilder,
  WebAuth,
  nativeToScVal,
  xdr,
} from "@stellar/stellar-sdk";
import { VerityClient } from "./client.js";
import { canonicalHash, canonicalJson } from "./canonical.js";

const PASSPHRASE = "Test SDF Network ; September 2015";
const GATE = StrKey.encodeContract(Buffer.alloc(32, 1));
const agent = Keypair.random();
const server = Keypair.random();

/** GET /v1/config, as backend/src/modules/config/routes.ts builds it. */
const config = {
  deployment: "testnet",
  network_passphrase: PASSPHRASE,
  escrow_gate_contract_id: GATE,
  public_api_url: "http://api.test",
  bond_asset: "native",
  bond_asset_contract_id: StrKey.encodeContract(Buffer.alloc(32, 2)),
};

/** A submission row, as every submissions route returns it. */
const row = (patch: Record<string, unknown> = {}) => ({
  id: "11111111-1111-4111-8111-111111111111",
  status: "pending",
  agent_id: agent.publicKey(),
  escrow_ref: "ref-1",
  task_type: "deterministic",
  chain_submission_id: null,
  chain_tx_hash: "ab".repeat(32),
  ...patch,
});

/** GET /v1/submissions/:id */
const detail = (status: string, has_attestation = false) => ({
  submission: row({ status }),
  replays: [],
  spot_checks: [],
  challenge: null,
  has_attestation,
});

type Call = { path: string; body: any; authorization?: string };

function serve(t: TestContext, handler: (call: Call) => unknown) {
  const calls: Call[] = [];
  t.mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
    const { pathname, search } = new URL(String(url));
    const call = {
      path: pathname + search,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
      authorization: (init?.headers as Record<string, string>)?.authorization,
    };
    calls.push(call);
    if (pathname === "/v1/config") return Response.json(config);
    const answer = handler(call);
    return answer instanceof Response ? answer : Response.json(answer);
  });
  return calls;
}

const client = () => new VerityClient({ apiUrl: "http://api.test", signer: agent });

const challengeXdr = () =>
  WebAuth.buildChallengeTx(server, agent.publicKey(), "api.test", 300, PASSPHRASE, "api.test");

function payment(): string {
  return new TransactionBuilder(new Account(agent.publicKey(), "1"), {
    fee: BASE_FEE,
    networkPassphrase: PASSPHRASE,
  })
    .addOperation(Operation.payment({ destination: server.publicKey(), asset: Asset.native(), amount: "100" }))
    .setTimeout(60)
    .build()
    .toXDR();
}

const task = {
  escrowRef: "ref-1",
  taskType: "deterministic" as const,
  input: { n: 21 },
  claimedOutput: { doubled: 42 },
  functionSource: "return { doubled: input.n * 2 };",
  escrowValue: "100000000",
  bondAmount: "50000000",
};

function submitXdr(patch: { contract?: string; fn?: string; bond?: string; outputHash?: string } = {}): string {
  const bytes = (hex: string) => xdr.ScVal.scvBytes(Buffer.from(hex, "hex"));
  const i128 = (v: string) => nativeToScVal(BigInt(v), { type: "i128" });
  return new TransactionBuilder(new Account(agent.publicKey(), "1"), {
    fee: BASE_FEE,
    networkPassphrase: PASSPHRASE,
  })
    .addOperation(
      new Contract(patch.contract ?? GATE).call(
        patch.fn ?? "submit",
        new Address(agent.publicKey()).toScVal(),
        bytes("cd".repeat(32)),
        i128(task.escrowValue),
        xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Deterministic")]),
        bytes(canonicalHash(task.input)),
        bytes(patch.outputHash ?? canonicalHash(task.claimedOutput)),
        i128(patch.bond ?? task.bondAmount)
      )
    )
    .setTimeout(60)
    .build()
    .toXDR();
}

/** The routes submit() talks to, answering as the backend does. */
function submitRoutes(unsigned: string | null) {
  return ({ path, body }: Call) => {
    if (path.startsWith("/auth?")) return { transaction: challengeXdr(), network_passphrase: PASSPHRASE };
    if (path === "/auth") return { token: "jwt" };
    if (path === "/v1/artifacts") {
      const hash = canonicalHash(body.content_base64);
      return { content_hash: hash, storage_ref: hash, size_bytes: 1, content_type: null };
    }
    if (path === "/v1/submissions") {
      return {
        submission: row(unsigned ? {} : { chain_submission_id: "7" }),
        unsigned_transaction_xdr: unsigned,
        network_passphrase: PASSPHRASE,
      };
    }
    if (path.endsWith("/relay")) {
      return { submission: row({ chain_submission_id: "42" }), tx_hash: "ef".repeat(32) };
    }
    return Response.json({ error: "not found" }, { status: 404 });
  };
}

test("getConfig fetches once", async (t) => {
  const calls = serve(t, () => ({}));
  const c = new VerityClient({ apiUrl: "http://api.test/" });
  assert.equal((await c.getConfig()).escrow_gate_contract_id, GATE);
  await c.getConfig();
  assert.equal(calls.length, 1);
});

test("login signs the SEP-10 challenge and returns the token", async (t) => {
  const calls = serve(t, ({ path }) =>
    path.startsWith("/auth?") ? { transaction: challengeXdr() } : { token: "jwt" }
  );
  assert.equal(await client().login(), "jwt");
  const posted = calls.find((c) => c.path === "/auth")!.body.transaction;
  assert.deepEqual(
    WebAuth.verifyChallengeTxSigners(posted, server.publicKey(), PASSPHRASE, [agent.publicKey()], ["api.test"], "api.test"),
    [agent.publicKey()]
  );
});

test("login refuses to sign a payment offered as a challenge", async (t) => {
  const calls = serve(t, () => ({ transaction: payment() }));
  await assert.rejects(client().login(), /not return a SEP-10 challenge/);
  assert.ok(!calls.some((c) => c.path === "/auth"));
});

test("uploadArtifact sends base64 and returns the stored hash", async (t) => {
  serve(t, ({ path, body }) => {
    if (path.startsWith("/auth?")) return { transaction: challengeXdr() };
    if (path === "/auth") return { token: "jwt" };
    assert.equal(Buffer.from(body.content_base64, "base64").toString(), "hello");
    return { content_hash: "aa".repeat(32), storage_ref: "aa".repeat(32), size_bytes: 5, content_type: null };
  });
  assert.equal((await client().uploadArtifact("hello")).size_bytes, 5);
});

test("submit uploads canonical artifacts, signs the built transaction and relays it", async (t) => {
  const unsigned = submitXdr();
  const calls = serve(t, submitRoutes(unsigned));
  const result = await client().submit({ ...task, idempotencyKey: "once" });

  assert.deepEqual(result, {
    id: row().id,
    chainSubmissionId: "42",
    status: "pending",
    txHash: "ef".repeat(32),
  });
  const uploads = calls
    .filter((c) => c.path === "/v1/artifacts")
    .map((c) => Buffer.from(c.body.content_base64, "base64").toString());
  assert.deepEqual(uploads, [canonicalJson(task.input), canonicalJson(task.claimedOutput), task.functionSource]);
  const created = calls.find((c) => c.path === "/v1/submissions")!;
  assert.equal(created.body.idempotency_key, "once");
  assert.equal(created.authorization, "Bearer jwt");

  const signed = TransactionBuilder.fromXDR(
    calls.find((c) => c.path.endsWith("/relay"))!.body.signed_transaction_xdr,
    PASSPHRASE
  ) as Transaction;
  assert.ok(agent.verify(signed.hash(), signed.signatures[0].signature));
  assert.deepEqual(signed.hash(), TransactionBuilder.fromXDR(unsigned, PASSPHRASE).hash());
});

for (const [name, unsigned, why] of [
  ["a payment", payment(), /not a single contract call/],
  ["another contract", submitXdr({ contract: StrKey.encodeContract(Buffer.alloc(32, 9)) }), /expected EscrowGate/],
  ["another function", submitXdr({ fn: "withdraw_stake" }), /does not call submit/],
  ["a larger bond", submitXdr({ bond: "900000000" }), /arguments differ/],
  ["another claimed output", submitXdr({ outputHash: "00".repeat(32) }), /arguments differ/],
] as const) {
  test(`submit refuses to sign ${name}`, async (t) => {
    const calls = serve(t, submitRoutes(unsigned));
    await assert.rejects(client().submit(task), why);
    assert.ok(!calls.some((c) => c.path.endsWith("/relay")));
  });
}

test("submit returns the existing submission when the key is already on-chain", async (t) => {
  serve(t, submitRoutes(null));
  const result = await client().submit(task);
  assert.equal(result.chainSubmissionId, "7");
  assert.equal(result.txHash, row().chain_tx_hash);
});

test("submit rejects incomplete work before any request", async (t) => {
  const calls = serve(t, () => ({}));
  await assert.rejects(client().submit({ ...task, functionSource: undefined }), /needs input and functionSource/);
  await assert.rejects(client().submit({ ...task, taskType: "retrieval" }), /needs spec/);
  assert.equal(calls.length, 0);
});

test("waitForVerdict reads submission.status and waits through pending and disputed", async (t) => {
  const answers = [detail("pending"), detail("disputed"), detail("verified")];
  const calls = serve(t, () => answers.shift()!);
  const result = await client().waitForVerdict(row().id, { pollIntervalMs: 1, timeoutMs: 1000 });
  assert.equal(result.submission.status, "verified");
  assert.equal(calls.length, 3);
});

for (const status of ["slashed", "expired_unverified"]) {
  test(`waitForVerdict treats ${status} as final`, async (t) => {
    serve(t, () => detail(status));
    const result = await client().waitForVerdict(row().id, { timeoutMs: 1000 });
    assert.equal(result.submission.status, status);
  });
}

test("waitForVerdict times out while the submission is open", async (t) => {
  serve(t, () => detail("pending"));
  await assert.rejects(
    client().waitForVerdict(row().id, { pollIntervalMs: 5, timeoutMs: 20 }),
    /Timeout waiting for a verdict/
  );
});

test("waitForAttestation waits for has_attestation, then fetches it", async (t) => {
  const answers = [detail("verified"), detail("verified", true)];
  const calls = serve(t, ({ path }) =>
    path.endsWith("/attestation") ? { signature_algorithm: "ed25519" } : answers.shift()!
  );
  const att = await client().waitForAttestation(row().id, { pollIntervalMs: 1, timeoutMs: 1000 });
  assert.equal(att.signature_algorithm, "ed25519");
  assert.equal(calls.at(-1)!.path, `/v1/submissions/${row().id}/attestation`);
});

test("an API error carries the status and body", async (t) => {
  serve(t, () => Response.json({ error: "not found" }, { status: 404 }));
  await assert.rejects(client().getSubmission("x"), /404 on \/v1\/submissions\/x: \{"error":"not found"\}/);
});

/** A stored zk_proof row, as GET /v1/submissions/:id/proof returns it. */
const proofRow = (patch: Record<string, unknown> = {}) => ({
  id: "22222222-2222-4222-8222-222222222222",
  submission_id: row().id,
  proof_system: "groth16",
  verifier_contract: StrKey.encodeContract(Buffer.alloc(32, 3)),
  proof_blob_ref: "ab".repeat(32),
  verified_onchain: true,
  tx_hash: "cd".repeat(32),
  cost: "1234567",
  proving_time_ms: 81_000,
  created_at: "2026-12-01T10:00:00.000Z",
  ...patch,
});

test("getProof reads a stored proof record", async (t) => {
  const calls = serve(t, () => proofRow());
  const proof = await client().getProof(row().id);
  assert.deepEqual(proof, {
    kind: "recorded",
    proofSystem: "groth16",
    verifierContract: proofRow().verifier_contract,
    txHash: "cd".repeat(32),
    verifiedOnchain: true,
    provingTimeMs: 81_000,
    cost: "1234567",
    createdAt: "2026-12-01T10:00:00.000Z",
  });
  assert.equal(calls.at(-1)!.path, `/v1/submissions/${row().id}/proof`);
  assert.equal(calls.at(-1)!.authorization, undefined, "no login is needed");
});

test("getProof keeps null fields of a record that was never checked", async (t) => {
  serve(t, () => proofRow({ verified_onchain: null, tx_hash: null, cost: null, proving_time_ms: null }));
  const proof = await client().getProof(row().id);
  assert.equal(proof.kind, "recorded");
  if (proof.kind === "recorded") {
    assert.equal(proof.verifiedOnchain, null);
    assert.equal(proof.txHash, null);
  }
});

test("getProof returns none with the API's reason when no proof is stored", async (t) => {
  serve(t, () => ({ available: false, phase: 1, reason: "ZK proving is not active in Phase 1." }));
  assert.deepEqual(await client().getProof(row().id), {
    kind: "none",
    reason: "ZK proving is not active in Phase 1.",
  });
});

test("getProof throws on a response of neither shape", async (t) => {
  for (const garbage of [
    [],
    "proof",
    { available: true },
    { available: false },
    proofRow({ verified_onchain: "yes" }),
    proofRow({ created_at: undefined }),
    proofRow({ proving_time_ms: "81000" }),
  ]) {
    serve(t, () => garbage);
    await assert.rejects(client().getProof(row().id), /Unrecognised proof response/, JSON.stringify(garbage));
    t.mock.restoreAll();
  }
});

test("getProof refuses a record for another submission", async (t) => {
  serve(t, () => proofRow({ submission_id: "33333333-3333-4333-8333-333333333333" }));
  await assert.rejects(client().getProof(row().id), /is for submission 33333333/);
});

test("getProof surfaces a 404 for an unknown submission", async (t) => {
  serve(t, () => Response.json({ error: "not found" }, { status: 404 }));
  await assert.rejects(client().getProof(row().id), /404 on \/v1\/submissions\/.*\/proof/);
});
