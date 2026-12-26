import { Errors } from "escrow-gate";

/** EscrowGate's name for the contract error code in an error message, if any. */
export function contractErrorName(err: unknown): string | undefined {
  const code = /Error\(Contract, #(\d+)\)/.exec((err as Error).message ?? "")?.[1];
  return code === undefined ? undefined : Errors[Number(code) as keyof typeof Errors]?.message;
}
