import { describe, expect, it } from "vitest";

import {
  impliedApr,
  LatchError,
  MAX_DURATION_MS,
  MIN_FEE_LOVELACE,
  protocolFee,
  totalRepayment,
  validateTerms,
  type LoanTerms,
} from "./latch.js";

// Deterministic property-style checks over generated inputs, complementing
// the real-validator builder tests in latch.test.ts.

function generator(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const between = (next: () => number, lo: number, hi: number) =>
  lo + Math.floor(next() * (hi - lo + 1));

const HASH = "ab".repeat(28);

function terms(overrides: Partial<LoanTerms> = {}): LoanTerms {
  return {
    offerId: "cd".repeat(32),
    lender: HASH,
    lenderStake: null,
    principal: 50_000_000n,
    repayment: 55_000_000n,
    durationMs: 86_400_000n,
    collateralPolicy: "ef".repeat(28),
    collateralName: "544f4b454e",
    collateralQuantity: 100n,
    ...overrides,
  };
}

describe("deterministic property checks", () => {
  const next = generator(0xc0ffee);

  it("protocol fee is zero at 0 bps, monotonic in bps, and at least 1 ADA when on", () => {
    for (let i = 0; i < 200; i++) {
      const repayment = BigInt(between(next, 1_000_000, 10_000_000_000));
      const feeBps = between(next, 0, 1_000);
      const fee = protocolFee(repayment, feeBps);
      if (feeBps === 0) {
        expect(fee).toBe(0n);
      } else {
        const exact = (repayment * BigInt(feeBps)) / 10_000n;
        expect(fee).toBe(exact > MIN_FEE_LOVELACE ? exact : MIN_FEE_LOVELACE);
        expect(fee).toBeGreaterThanOrEqual(exact);
        expect(fee).toBeGreaterThanOrEqual(MIN_FEE_LOVELACE);
      }
      expect(totalRepayment(repayment, feeBps)).toBe(repayment + fee);
      if (feeBps < 1_000) {
        expect(protocolFee(repayment, feeBps + 1)).toBeGreaterThanOrEqual(fee);
      }
    }
  });

  it("implied APR is non-negative, finite, and zero for an interest-free loan", () => {
    expect(impliedApr({ principal: 100n, repayment: 100n, durationMs: 1n })).toBe(0);
    for (let i = 0; i < 100; i++) {
      const principal = BigInt(between(next, 1, 1_000_000));
      const repayment = principal + BigInt(between(next, 0, 1_000_000));
      const durationMs = BigInt(between(next, 1, Number(MAX_DURATION_MS)));
      const apr = impliedApr({ principal, repayment, durationMs });
      expect(Number.isFinite(apr)).toBe(true);
      expect(apr).toBeGreaterThanOrEqual(0);
    }
  });

  it("accepts empty collateral names and rejects over-32-byte names", () => {
    expect(() => validateTerms(terms({ collateralName: "" }))).not.toThrow();
    expect(() => validateTerms(terms({ collateralName: "00".repeat(32) }))).not.toThrow();
    expect(() => validateTerms(terms({ collateralName: "00".repeat(33) }))).toThrow(LatchError);
  });

  it("accepts generated valid terms at their exact bounds", () => {
    for (let i = 0; i < 120; i++) {
      const principal = BigInt(between(next, 1, 1_000_000_000));
      const repayment = principal + BigInt(between(next, 0, 1_000_000_000));
      const durationMs = BigInt(between(next, 1, Number(MAX_DURATION_MS)));
      const quantity = BigInt(between(next, 1, 1_000_000_000));
      expect(() =>
        validateTerms(
          terms({
            offerId: "ab".repeat(32),
            principal,
            repayment,
            durationMs,
            collateralQuantity: quantity,
          }),
        ),
      ).not.toThrow();
    }
    expect(() =>
      validateTerms(
        terms({
          offerId: "ab".repeat(32),
          durationMs: BigInt(MAX_DURATION_MS),
          repayment: 50_000_000n,
          collateralQuantity: 1n,
        }),
      ),
    ).not.toThrow();
  });
});
