import assert from "node:assert/strict";
import test from "node:test";
import { Keypair, StrKey } from "@stellar/stellar-sdk";

const keeper = Keypair.random();
const attestor = Keypair.random();
const passphrase = "Test SDF Network ; September 2015";

Object.assign(process.env, {
  SOROBAN_RPC_URL: "https://soroban-testnet.stellar.org",
  NETWORK_PASSPHRASE: passphrase,
  ESCROW_GATE_CONTRACT_ID: StrKey.encodeContract(Buffer.alloc(32)),
  ZK_VERIFIER_REGISTRY_CONTRACT_ID: StrKey.encodeContract(Buffer.alloc(32)),
  BOND_ASSET_CONTRACT_ID: StrKey.encodeContract(Buffer.alloc(32)),
  DATABASE_URL: "postgres://unused:unused@127.0.0.1:1/unused",
  KEEPER_SECRET_KEY: keeper.secret(),
  ATTESTATION_SIGNING_SECRET: attestor.secret(),
  JWT_SECRET: "a".repeat(32),
  WEB_AUTH_DOMAIN: "localhost:3001",
  HOME_DOMAIN: "localhost",
});

const { escrowGateAsKeeper } = await import("../../chain/clients.js");
const { attestationSigningKey } = await import("../attestations/export.js");
const { buildApp } = await import("../../app.js");
const { env } = await import("../../config/env.js");
const { tokenReader } = await import("../../chain/token-info.js");
tokenReader.read = async (_id, method) => (method === "symbol" ? "native" : 7);

const mockGateConfig = {
  min_stake_floor: 5000000000n,
  quorum_min_reexecutors: 3,
  quorum_supermajority_bps: 6600,
  agent_bond_min_bps: 500,
  challenger_bond_min_bps: 500,
  window_tier_small_ceiling: 1000000000000n,
  window_tier_small_s: 600n,
  window_tier_large_s: 600n,
  slash_split_challenger_bps: 2000,
  reexecutor_slash_bps: 1000,
  reexecutor_allowlist: true,
};

// Mock get_config on escrowGateAsKeeper
(escrowGateAsKeeper as any).get_config = async () => ({
  result: mockGateConfig,
});

test("/v1/config returns attestation_signing_key matching configured attestor", async () => {
  const app = await buildApp();
  const res = await app.inject({
    method: "GET",
    url: "/v1/config",
  });

  assert.equal(res.statusCode, 200);
  const data = res.json();
  assert.equal(data.attestation_signing_key, attestor.publicKey());
  assert.equal(data.attestation_signing_key, attestationSigningKey);
  assert.equal(typeof data.bond_asset, "object");
  assert.equal(data.bond_asset.contract_id, env.BOND_ASSET_CONTRACT_ID);
  assert.equal(data.bond_asset.symbol, "native");
  assert.equal(data.bond_asset.decimals, 7);
});

test("stellar.toml includes VERITY_ATTESTATION_SIGNING_KEY", async () => {
  const app = await buildApp();
  const res = await app.inject({
    method: "GET",
    url: "/.well-known/stellar.toml",
  });

  assert.equal(res.statusCode, 200);
  assert.ok(
    res.body.includes(`VERITY_ATTESTATION_SIGNING_KEY="${attestor.publicKey()}"`),
    "stellar.toml must contain VERITY_ATTESTATION_SIGNING_KEY with configured key"
  );
});

test("/v1/config returns the v2 gate and verifier ids, null when unset", async () => {
  const app = await buildApp();
  const unset = (await app.inject({ method: "GET", url: "/v1/config" })).json();
  assert.equal(unset.escrow_gate_v2_contract_id, null);
  assert.equal(unset.risc0_verifier_contract_id, null);

  const { env } = await import("../../config/env.js");
  const gate = StrKey.encodeContract(Buffer.alloc(32, 1));
  const verifier = StrKey.encodeContract(Buffer.alloc(32, 2));
  Object.assign(env, { ESCROW_GATE_V2_CONTRACT_ID: gate, RISC0_VERIFIER_CONTRACT_ID: verifier });

  const set = (await app.inject({ method: "GET", url: "/v1/config" })).json();
  assert.equal(set.escrow_gate_v2_contract_id, gate);
  assert.equal(set.risc0_verifier_contract_id, verifier);
});
