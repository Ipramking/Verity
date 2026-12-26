import { Asset, BASE_FEE, Contract, TransactionBuilder, rpc, scValToNative } from "@stellar/stellar-sdk";
import { env } from "../config/env.js";
import { server } from "./rpc.js";
import { keeperPublicKey } from "./keeper.js";

export interface TokenInfo {
  contract_id: string;
  symbol: string;
  decimals: number;
}

/** Simulates a read-only call to a token contract. */
async function simulateRead(contractId: string, method: string): Promise<unknown> {
  const account = await server.getAccount(keeperPublicKey);
  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: env.NETWORK_PASSPHRASE })
    .addOperation(new Contract(contractId).call(method))
    .setTimeout(30)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim) || !sim.result) {
    throw new Error(`simulate ${method} on ${contractId} failed`);
  }
  return scValToNative(sim.result.retval);
}

/** Replaced in tests. */
export const tokenReader = { read: simulateRead };

let cached: TokenInfo | null = null;

export function resetTokenInfoCache(): void {
  cached = null;
}

/** The symbol and decimals of the bond asset, cached once read. A failed read
 * is not cached, so the next call retries, and it never reports another asset
 * as XLM. */
export async function readTokenInfo(contractId: string): Promise<TokenInfo> {
  if (cached?.contract_id === contractId) return cached;
  try {
    const symbol = String(await tokenReader.read(contractId, "symbol"));
    const decimals = Number(await tokenReader.read(contractId, "decimals"));
    cached = { contract_id: contractId, symbol, decimals };
    return cached;
  } catch (err) {
    console.warn(`Could not read bond asset ${contractId}: ${String(err)}`);
    const native = contractId === Asset.native().contractId(env.NETWORK_PASSPHRASE);
    // Every Stellar Asset Contract has 7 decimals.
    return { contract_id: contractId, symbol: native ? "native" : "tokens", decimals: 7 };
  }
}
