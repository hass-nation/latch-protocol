import type { LoanTerms } from "latch-protocol-off-chain/math";

import type { LoanRow } from "./types";

// Sample rows for the offline demo. They are example loans with valid shapes,
// labelled "sample" everywhere they appear, and never presented as chain data.
// Every derived number (APR, term, due state, grace state, fee) is computed by
// the same helpers the live rows use, so the demo shows the real arithmetic.
const LENDER = "a1".repeat(28);
const BORROWER = "b2".repeat(28);
const DAY = 86_400_000n;

function terms(overrides: Partial<LoanTerms> = {}): LoanTerms {
  return {
    offerId: "01",
    lender: LENDER,
    lenderStake: null,
    principal: 500_000_000n, // 500 ADA
    repayment: 520_000_000n, // 4% over the term
    durationMs: 14n * DAY,
    collateralPolicy: "c3".repeat(28),
    collateralName: "544f4b454e", // "TOKEN"
    collateralQuantity: 1000n,
    ...overrides,
  };
}

export function sampleRows(now = Date.now()): LoanRow[] {
  return [
    {
      id: "sample-offer-1",
      sample: true,
      utxo: null,
      datum: { state: "offer", terms: terms() },
    },
    {
      id: "sample-offer-2",
      sample: true,
      utxo: null,
      datum: {
        state: "offer",
        terms: terms({
          offerId: "02",
          principal: 1_200_000_000n,
          repayment: 1_296_000_000n,
          durationMs: 30n * DAY,
          collateralPolicy: "d4".repeat(28),
          collateralName: "6e6674", // "nft"
          collateralQuantity: 50n,
        }),
      },
    },
    {
      id: "sample-loan-1",
      sample: true,
      utxo: null,
      datum: {
        state: "active",
        terms: terms({
          offerId: "03",
          principal: 750_000_000n,
          repayment: 795_000_000n,
          durationMs: 21n * DAY,
          collateralQuantity: 250n,
        }),
        borrower: BORROWER,
        dueAt: BigInt(now + 6 * Number(DAY)),
      },
    },
    {
      // 30 minutes past due, still inside the default 1-hour grace window:
      // repayment is open and the lender cannot claim yet.
      id: "sample-loan-grace",
      sample: true,
      utxo: null,
      datum: {
        state: "active",
        terms: terms({
          offerId: "05",
          principal: 400_000_000n,
          repayment: 412_000_000n,
          durationMs: 10n * DAY,
          collateralQuantity: 150n,
        }),
        borrower: BORROWER,
        dueAt: BigInt(now - 30 * 60_000),
      },
    },
    {
      id: "sample-loan-2",
      sample: true,
      utxo: null,
      datum: {
        state: "active",
        terms: terms({
          offerId: "04",
          principal: 300_000_000n,
          repayment: 318_000_000n,
          durationMs: 7n * DAY,
          collateralPolicy: "e5".repeat(28),
          collateralName: "",
          collateralQuantity: 400n,
        }),
        borrower: BORROWER,
        dueAt: BigInt(now - 2 * Number(DAY)),
      },
    },
  ];
}
