/** `example-marketplace-escrow`, driven through the SDK's contract client, which
 * reads the contract's interface from the network. */
import { createHash } from "node:crypto";
import { Address, type Keypair, Networks } from "@stellar/stellar-sdk";
import { basicNodeSigner, Client, type AssembledTransaction, type Result } from "@stellar/stellar-sdk/contract";

export const RPC_URL = "https://soroban-testnet.stellar.org";

type Call<T> = (args: Record<string, unknown>) => Promise<AssembledTransaction<T>>;

export async function escrowClient(contractId: string, signer: Keypair) {
  const client = (await Client.from({
    contractId,
    rpcUrl: RPC_URL,
    networkPassphrase: Networks.TESTNET,
    publicKey: signer.publicKey(),
    ...basicNodeSigner(signer, Networks.TESTNET),
  })) as unknown as { create_escrow: Call<Result<bigint>>; release: Call<Result<void>> };

  async function send<T>(tx: AssembledTransaction<Result<T>>) {
    const sent = await tx.signAndSend();
    return { value: sent.result.unwrap(), hash: sent.sendTransactionResponse!.hash };
  }

  return {
    async create(args: {
      payee: string;
      token: string;
      amount: bigint;
      inputHash: string;
      deadline: number;
    }) {
      return send(
        await client.create_escrow({
          poster: signer.publicKey(),
          payee: args.payee,
          token: args.token,
          amount: args.amount,
          // What the submission must declare, in USDC's units.
          escrow_value: args.amount,
          input_hash: Buffer.from(args.inputHash, "hex"),
          deadline: BigInt(args.deadline),
        })
      );
    },
    /** Pays the seller on `verified`, returns the money to the poster on
     * `slashed` or `expired_unverified`. A second call does nothing. */
    async release(escrowId: bigint, chainSubmissionId: string) {
      return send(await client.release({ escrow_id: escrowId, submission_id: BigInt(chainSubmissionId) }));
    },
  };
}

/** The `escrow_ref` a submission must carry to settle this escrow. */
export function escrowRef(contractId: string, escrowId: bigint): string {
  const id = Buffer.alloc(8);
  id.writeBigUInt64BE(escrowId);
  return createHash("sha256")
    .update(new Address(contractId).toScVal().toXDR())
    .update(id)
    .digest("hex");
}
