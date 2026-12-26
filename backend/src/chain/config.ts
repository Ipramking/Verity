import type { ConfigRecord } from "escrow-gate";
import { escrowGateAsKeeper } from "./clients.js";

const TTL_MS = 60_000;
let cached: { at: number; config: ConfigRecord } | null = null;

/** Where the configuration is read from; the database-backed tests replace it. */
export const gateConfigSource = {
  fetch: async (): Promise<ConfigRecord | undefined> => (await escrowGateAsKeeper.get_config()).result,
};

/** EscrowGate's live configuration. It changes only through an admin
 * update_config transaction, so a short cache spares an RPC round-trip on
 * every assignment and every page that shows a bond floor. */
export async function getGateConfig(): Promise<ConfigRecord> {
  if (cached && Date.now() - cached.at < TTL_MS) return cached.config;
  const config = await gateConfigSource.fetch();
  if (!config) throw new Error("EscrowGate returned no configuration");
  cached = { at: Date.now(), config };
  return config;
}

/** Drops the cached configuration, for when the chain says it changed. */
export function invalidateGateConfig(): void {
  cached = null;
}
