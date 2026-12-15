// Pure arithmetic for the borrower's own collateral valuation. The protocol has
// no price oracle, so the user supplies the value; this module only compares
// that value with the total repayment (which includes any protocol fee).

const VALUATION_KEY = "latch.valuation.";

export type CollateralRisk = {
  /** Collateral value as a percentage of the total repayment, in basis points. */
  coverageBps: bigint;
  /** Coverage as a percentage string, e.g. "133.33%". */
  coverageLabel: string;
  /** Collateral value as a multiple of the total repayment, e.g. "1.33×". */
  multipleLabel: string;
  /** Fall in value (in basis points of the collateral value) before it is worth less than the total repayment. */
  dropBps: bigint;
  /** Fall as a percentage string, e.g. "25.00%". */
  dropLabel: string;
  /** True when the entered value is already below the total repayment. */
  belowRepayment: boolean;
};

function percentLabel(bps: bigint): string {
  const whole = bps / 100n;
  const fraction = (bps % 100n).toString().padStart(2, "0");
  return `${whole.toString()}.${fraction}%`;
}

function multipleLabel(hundredths: bigint): string {
  const whole = hundredths / 100n;
  const fraction = (hundredths % 100n).toString().padStart(2, "0");
  return `${whole.toString()}.${fraction}×`;
}

/**
 * Compare a user-supplied collateral value with the total repayment. Returns
 * null when either amount is not positive. All arithmetic is bigint so large
 * ADA amounts and tiny percentages do not lose precision.
 */
export function collateralRisk(
  collateralValue: bigint,
  totalRepayment: bigint,
): CollateralRisk | null {
  if (collateralValue <= 0n || totalRepayment <= 0n) return null;
  const coverageBps = (collateralValue * 10_000n) / totalRepayment;
  const multipleHundredths = (collateralValue * 100n) / totalRepayment;
  const belowRepayment = collateralValue < totalRepayment;
  const dropBps = belowRepayment
    ? 0n
    : ((collateralValue - totalRepayment) * 10_000n) / collateralValue;
  return {
    coverageBps,
    coverageLabel: percentLabel(coverageBps),
    multipleLabel: multipleLabel(multipleHundredths),
    dropBps,
    dropLabel: percentLabel(dropBps),
    belowRepayment,
  };
}

/** Read a remembered valuation for one asset unit. Never throws. */
export function loadValuation(unit: string): string {
  try {
    return window.localStorage.getItem(VALUATION_KEY + unit) ?? "";
  } catch {
    return "";
  }
}

/** Remember (or clear, for an empty value) a valuation for one asset unit. */
export function saveValuation(unit: string, value: string): void {
  try {
    if (value.trim() === "") {
      window.localStorage.removeItem(VALUATION_KEY + unit);
    } else {
      window.localStorage.setItem(VALUATION_KEY + unit, value);
    }
  } catch {
    // Storage may be blocked or full; the in-memory input still works.
  }
}
