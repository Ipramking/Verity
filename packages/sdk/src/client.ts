import { Keypair, TransactionBuilder } from "@stellar/stellar-sdk";
import { canonicalHash, canonicalJson } from "./canonical.js";
import { assertSafeChallenge, assertSubmitTransaction } from "./guards.js";
import type { Attestation } from "./attestation.js";
import type { ResolutionMethod } from "./types.js";

export type SignerFn = (xdr: string, networkPassphrase: string) => Promise<string>;

export interface VerityClientOptions {
  apiUrl: string;
  signer?: Keypair | SignerFn;
  /** The signing account; required with a signer function. */
  account?: string;
  /** Pin these from your deployment record so the API cannot choose them. */
  networkPassphrase?: string;
  escrowGateContractId?: string;
}

/** GET /v1/config */
export interface GateConfig {
  deployment: string;
  network_passphrase: string;
  escrow_gate_contract_id: string;
  public_api_url: string;
  bond_asset: string;
  bond_asset_contract_id: string;
  min_stake_floor: string;
  quorum_min_reexecutors: number;
  quorum_supermajority_bps: number;
  agent_bond_min_bps: number;
  challenger_bond_min_bps: number;
  window_tier_small_ceiling: string;
  window_tier_small_s: number;
  window_tier_large_s: number;
  slash_split_challenger_bps: number;
  reexecutor_slash_bps: number;
  reexecutor_allowlist: boolean;
  reexecutor_liveness_s: number;
  artifact_max_bytes: number;
  [key: string]: unknown;
}

/** POST /v1/artifacts */
export interface ArtifactUploadResult {
  content_hash: string;
  storage_ref: string;
  size_bytes: number;
  content_type: string | null;
}

export interface SubmissionParams {
  escrowRef: string;
  taskType: "deterministic" | "retrieval";
  /** Deterministic tasks: the value passed to the function as `input`. */
  input?: unknown;
  claimedOutput: unknown;
  /** Deterministic tasks: a JavaScript function body, e.g. `return input.n * 2;`. */
  functionSource?: string;
  /** Retrieval tasks: what to fetch. */
  spec?: { url: string; pointer?: string };
  /** Amounts are stroops, as strings. */
  escrowValue: string;
  bondAmount: string;
  /** Pass your own to make a retried call resolve to the same submission. */
  idempotencyKey?: string;
}

export type SubmissionStatus = "pending" | "verified" | "disputed" | "slashed" | "expired_unverified";

const TERMINAL_STATUSES: readonly SubmissionStatus[] = ["verified", "slashed", "expired_unverified"];

/** A submission row as the API returns it (the fields most callers need). */
export interface Submission {
  id: string;
  status: SubmissionStatus;
  agent_id: string;
  escrow_ref: string;
  task_type: "deterministic" | "retrieval";
  chain_submission_id: string | null;
  chain_tx_hash: string | null;
  finalize_tx_hash: string | null;
  resolution_method: ResolutionMethod | null;
  [key: string]: unknown;
}

/** GET /v1/submissions/:id */
export interface SubmissionDetail {
  submission: Submission;
  replays: Array<Record<string, unknown>>;
  spot_checks: Array<Record<string, unknown>>;
  challenge: Record<string, unknown> | null;
  has_attestation: boolean;
}

/** A submission's proof record, from `GET /v1/submissions/:id/proof`.
 *
 * - `none`: no proof was stored for it. `reason` is the API's explanation
 *   (on EscrowGate v1: proving is not active, so every verdict comes from
 *   bonded re-execution).
 * - `recorded`: the stored proof row. `verifiedOnchain` is what the record
 *   says, null when it was never checked; nothing here re-verifies the proof. */
export type ProofRecord =
  | { kind: "none"; reason: string }
  | {
      kind: "recorded";
      proofSystem: string | null;
      verifierContract: string | null;
      txHash: string | null;
      verifiedOnchain: boolean | null;
      provingTimeMs: number | null;
      /** As the API sends it: a decimal string (Postgres numeric). */
      cost: string | null;
      /** ISO 8601. */
      createdAt: string;
    };

const nullable = (v: unknown, type: "string" | "number" | "boolean") => v === null || typeof v === type;

/** Parses either shape the proof route returns, for `submissionId`. Anything
 * else, including a record for another submission, throws rather than being
 * read as "no proof". */
export function parseProofResponse(data: unknown, submissionId: string): ProofRecord {
  const shown = () => JSON.stringify(data)?.slice(0, 200);
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    throw new Error(`Unrecognised proof response for submission ${submissionId}: ${shown()}`);
  }
  const d = data as Record<string, unknown>;
  if (d.available === false && typeof d.reason === "string") return { kind: "none", reason: d.reason };
  const isRecord =
    typeof d.submission_id === "string" &&
    typeof d.created_at === "string" &&
    nullable(d.proof_system, "string") &&
    nullable(d.verifier_contract, "string") &&
    nullable(d.tx_hash, "string") &&
    nullable(d.verified_onchain, "boolean") &&
    nullable(d.proving_time_ms, "number") &&
    nullable(d.cost, "string");
  if (!isRecord) throw new Error(`Unrecognised proof response for submission ${submissionId}: ${shown()}`);
  if (d.submission_id !== submissionId) {
    throw new Error(`Proof record is for submission ${String(d.submission_id)}, not ${submissionId}`);
  }
  return {
    kind: "recorded",
    proofSystem: d.proof_system as string | null,
    verifierContract: d.verifier_contract as string | null,
    txHash: d.tx_hash as string | null,
    verifiedOnchain: d.verified_onchain as boolean | null,
    provingTimeMs: d.proving_time_ms as number | null,
    cost: d.cost as string | null,
    createdAt: d.created_at as string,
  };
}

export interface SubmissionResult {
  id: string;
  chainSubmissionId: string | null;
  status: SubmissionStatus;
  txHash: string | null;
}

export interface WaitOptions {
  /** Default 60 s. A verdict can take as long as the challenge window. */
  timeoutMs?: number;
  /** Default 2 s. */
  pollIntervalMs?: number;
}

export class VerityClient {
  public readonly apiUrl: string;
  private signer?: SignerFn;
  private account?: string;
  private cachedToken: string | null = null;
  private cachedConfig: GateConfig | null = null;
  private readonly pinned: { networkPassphrase?: string; escrowGateContractId?: string };

  constructor(opts: VerityClientOptions) {
    this.apiUrl = opts.apiUrl.replace(/\/$/, "");
    this.pinned = {
      networkPassphrase: opts.networkPassphrase,
      escrowGateContractId: opts.escrowGateContractId,
    };
    if (typeof opts.signer === "function") {
      this.signer = opts.signer;
      this.account = opts.account;
    } else if (opts.signer) {
      const kp = opts.signer;
      this.account = kp.publicKey();
      this.signer = async (xdr, networkPassphrase) => {
        const tx = TransactionBuilder.fromXDR(xdr, networkPassphrase);
        tx.sign(kp);
        return tx.toXDR();
      };
    }
  }

  private async request<T>(path: string, opts: { token?: string; body?: unknown } = {}): Promise<T> {
    const res = await fetch(`${this.apiUrl}${path}`, {
      method: opts.body !== undefined ? "POST" : "GET",
      headers: {
        ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
        ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
      },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(`Verity API error ${res.status} on ${path}: ${JSON.stringify(data)}`);
    }
    return data as T;
  }

  public async getConfig(): Promise<GateConfig> {
    this.cachedConfig ??= await this.request<GateConfig>("/v1/config");
    return this.cachedConfig;
  }

  private async networkPassphrase(): Promise<string> {
    return this.pinned.networkPassphrase ?? (await this.getConfig()).network_passphrase;
  }

  private requireSigner(): { signer: SignerFn; account: string } {
    if (!this.signer || !this.account) {
      throw new Error("A signer and its account are required for this call");
    }
    return { signer: this.signer, account: this.account };
  }

  public async login(): Promise<string> {
    const { signer, account } = this.requireSigner();
    const passphrase = await this.networkPassphrase();
    const { transaction } = await this.request<{ transaction: string }>(
      `/auth?account=${encodeURIComponent(account)}`
    );
    assertSafeChallenge(transaction, passphrase, account);
    const { token } = await this.request<{ token: string }>("/auth", {
      body: { transaction: await signer(transaction, passphrase) },
    });
    this.cachedToken = token;
    return token;
  }

  /** The session token, signing in first if needed. Tokens last an hour. */
  public async getToken(): Promise<string> {
    return this.cachedToken ?? this.login();
  }

  public async uploadArtifact(content: string | Uint8Array): Promise<ArtifactUploadResult> {
    const token = await this.getToken();
    const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : Buffer.from(content);
    return this.request<ArtifactUploadResult>("/v1/artifacts", {
      token,
      body: { content_base64: bytes.toString("base64") },
    });
  }

  /** Uploads the artifacts, builds the transaction, signs it and relays it. */
  public async submit(params: SubmissionParams): Promise<SubmissionResult> {
    const { signer, account } = this.requireSigner();
    const deterministic = params.taskType === "deterministic";
    if (deterministic && (params.functionSource === undefined || params.input === undefined)) {
      throw new Error("A deterministic submission needs input and functionSource");
    }
    if (!deterministic && !params.spec) {
      throw new Error("A retrieval submission needs spec");
    }
    const token = await this.getToken();

    const inputValue = deterministic ? params.input : params.spec;
    const input = await this.uploadArtifact(canonicalJson(inputValue));
    const output = await this.uploadArtifact(canonicalJson(params.claimedOutput));
    const fn = deterministic ? await this.uploadArtifact(params.functionSource!) : null;

    const created = await this.request<{
      submission: Submission;
      unsigned_transaction_xdr: string | null;
      network_passphrase: string;
    }>("/v1/submissions", {
      token,
      body: {
        escrow_ref: params.escrowRef,
        task_type: params.taskType,
        input_hash: input.content_hash,
        input_ref: input.storage_ref,
        claimed_output_hash: output.content_hash,
        claimed_output_ref: output.storage_ref,
        function_hash: fn?.content_hash,
        function_ref: fn?.storage_ref,
        escrow_value: params.escrowValue,
        bond_amount: params.bondAmount,
        idempotency_key: params.idempotencyKey ?? `sdk-${globalThis.crypto.randomUUID()}`,
      },
    });

    // No transaction means this idempotency key is already on-chain.
    let submission = created.submission;
    let txHash = submission.chain_tx_hash;

    if (created.unsigned_transaction_xdr) {
      const passphrase = await this.networkPassphrase();
      assertSubmitTransaction(created.unsigned_transaction_xdr, passphrase, {
        account,
        escrowGateContractId:
          this.pinned.escrowGateContractId ?? (await this.getConfig()).escrow_gate_contract_id,
        escrowValue: params.escrowValue,
        // Computed here, not taken from the upload response.
        inputHash: canonicalHash(inputValue),
        outputHash: canonicalHash(params.claimedOutput),
        bondAmount: params.bondAmount,
      });
      const relayed = await this.request<{ submission: Submission; tx_hash: string }>(
        `/v1/submissions/${encodeURIComponent(submission.id)}/relay`,
        { token, body: { signed_transaction_xdr: await signer(created.unsigned_transaction_xdr, passphrase) } }
      );
      submission = relayed.submission;
      txHash = relayed.tx_hash;
    }

    return {
      id: submission.id,
      chainSubmissionId: submission.chain_submission_id,
      status: submission.status,
      txHash,
    };
  }

  public async getSubmission(id: string): Promise<SubmissionDetail> {
    return this.request<SubmissionDetail>(`/v1/submissions/${encodeURIComponent(id)}`);
  }

  private async poll(id: string, what: string, done: (d: SubmissionDetail) => boolean, opts: WaitOptions) {
    const deadline = Date.now() + (opts.timeoutMs ?? 60_000);
    for (;;) {
      const detail = await this.getSubmission(id);
      if (done(detail)) return detail;
      if (Date.now() >= deadline) throw new Error(`Timeout waiting for ${what} on submission ${id}`);
      await new Promise((r) => setTimeout(r, opts.pollIntervalMs ?? 2_000));
    }
  }

  /** Waits for a terminal status. `pending` and `disputed` are still open. */
  public async waitForVerdict(id: string, opts: WaitOptions = {}): Promise<SubmissionDetail> {
    return this.poll(id, "a verdict", (d) => TERMINAL_STATUSES.includes(d.submission.status), opts);
  }

  /** The attestation is signed shortly after the verdict, not with it. */
  public async waitForAttestation(id: string, opts: WaitOptions = {}): Promise<Attestation> {
    await this.poll(id, "an attestation", (d) => d.has_attestation, opts);
    return this.getAttestation(id);
  }

  public async getAttestation(id: string): Promise<Attestation> {
    return this.request<Attestation>(`/v1/submissions/${encodeURIComponent(id)}/attestation`);
  }

  /** The submission's proof record, or `{ kind: "none" }` with the API's
   * reason. Needs no login. Throws on a response of neither shape. */
  public async getProof(id: string): Promise<ProofRecord> {
    const data = await this.request<unknown>(`/v1/submissions/${encodeURIComponent(id)}/proof`);
    return parseProofResponse(data, id);
  }
}
