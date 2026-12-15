import type { UTxO } from "@meshsdk/core";
import type { LoanDatum } from "latch-protocol-off-chain/math";

/** One row in the market or the loans list. `utxo` is null for sample data. */
export type LoanRow = {
  id: string;
  datum: LoanDatum;
  utxo: UTxO | null;
  sample: boolean;
};

export function rowRef(utxo: UTxO): string {
  return `${utxo.input.txHash}#${utxo.input.outputIndex}`;
}
