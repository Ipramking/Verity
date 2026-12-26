export { canonicalJson, canonicalHash } from "./canonical.js";
export type { ResolutionMethod } from "./types.js";
export {
  verifyAttestation,
  type Attestation,
  type AttestationPayload,
  type VerifyAttestationOptions,
} from "./attestation.js";
export {
  verifyWebhook,
  type VerifyWebhookOptions,
  type WebhookMessage,
} from "./webhook.js";
export {
  VerityClient,
  type VerityClientOptions,
  type SignerFn,
  type GateConfig,
  type ArtifactUploadResult,
  type SubmissionParams,
  type SubmissionResult,
  type SubmissionStatus,
  type Submission,
  type SubmissionDetail,
  type WaitOptions,
  type ProofRecord,
  parseProofResponse,
} from "./client.js";
