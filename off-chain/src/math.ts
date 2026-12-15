// Pure loan math, types and validation. Nothing in this module imports Mesh,
// the contracts library or the bundled blueprint, so a frontend can load the
// display arithmetic without loading the transaction builders. The root
// package entry re-exports all of it; the `latch-protocol-off-chain/math`
// subpath exposes only this module for small initial bundles.

/** Longest loan term the validator accepts: 30 days, in milliseconds. */
export const MAX_DURATION_MS = 2_592_000_000;

/** How long an accept or repay transaction stays valid by default: 10 minutes. */
export const DEFAULT_TTL_MS = 600_000;

/**
 * Widest validity window an Accept transaction may use: 15 minutes. The
 * borrower controls the transaction's upper bound, which anchors `due_at`, so
 * the validator caps the window to keep the due date near the acceptance time.
 */
export const MAX_ACCEPT_WINDOW_MS = 900_000;

/**
 * Gap between the due time and the start of default claims, by default: one
 * hour. Repayment stays open during the grace period.
 */
export const DEFAULT_GRACE_PERIOD_MS = 3_600_000;

/** Longest grace period the validator parameters allow: 7 days, in ms. */
export const MAX_GRACE_PERIOD_MS = 604_800_000;

/** Highest protocol fee, in basis points of the repayment: 10%. */
export const MAX_FEE_BPS = 1_000;

/**
 * Smallest treasury payment the builder makes when the fee is on: 1 ADA. The
 * validator asks for bottom-up basis points; a separate treasury output must
 * still hold the ledger's minimum ADA, so small loans pay this floor instead.
 */
export const MIN_FEE_LOVELACE = 1_000_000n;

/** Immutable loan economics, shared by the Offer and Active states. */
export type LoanTerms = {
  /** Hex identifier of the offer, unique per lender. */
  offerId: string;
  /** Payment key hash of the lender. */
  lender: string;
  /** Optional key stake credential hash of the lender, or null. */
  lenderStake: string | null;
  /** Lovelace lent. */
  principal: bigint;
  /** Lovelace the borrower must pay back to the lender. */
  repayment: bigint;
  /** Loan term, counted from the accept transaction's upper validity bound. */
  durationMs: bigint;
  collateralPolicy: string;
  /** Hex asset name. */
  collateralName: string;
  collateralQuantity: bigint;
};

export type LoanDatum =
  | { state: "offer"; terms: LoanTerms }
  | { state: "active"; terms: LoanTerms; borrower: string; dueAt: bigint };

/** Protocol fee parameters applied to the validator at deployment. */
export type ProtocolFees = {
  /** Payment key hash that receives the fee on repayment. */
  treasuryKeyHash: string;
  /** Fee in basis points of the repayment (0 to MAX_FEE_BPS). */
  feeBps: number;
};

/** No fee and a placeholder treasury: the defaults when none are configured. */
export const DEFAULT_PROTOCOL_FEES: ProtocolFees = {
  treasuryKeyHash: "00".repeat(28),
  feeBps: 0,
};

export type LatchErrorCode =
  | "NO_BLUEPRINT"
  | "INVALID_TERMS"
  | "INVALID_PARAMS"
  | "NOT_A_LATCH_UTXO"
  | "MISSING_OFFER_TOKEN"
  | "WRONG_STATE"
  | "WRONG_SIGNER"
  | "SETTINGS_NOT_FOUND"
  | "PROTOCOL_PAUSED"
  | "NOT_DUE"
  | "PAST_DUE"
  | "UNDERFUNDED";

export class LatchError extends Error {
  constructor(
    readonly code: LatchErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "LatchError";
  }
}

// ---------------------------------------------------------------------------
// Checks the validator makes, done up front for a readable error.
// ---------------------------------------------------------------------------

const HEX = /^([0-9a-f]{2})*$/;
const HASH28 = /^[0-9a-f]{56}$/;

/** Throw INVALID_TERMS unless the validator would accept these terms. */
export function validateTerms(terms: LoanTerms): void {
  const problems: string[] = [];
  if (!HEX.test(terms.offerId) || terms.offerId.length === 0 || terms.offerId.length > 64)
    problems.push("offerId must be 1-32 bytes of hex");
  if (!HASH28.test(terms.lender)) problems.push("lender must be a 28-byte key hash");
  if (terms.lenderStake !== null && !HASH28.test(terms.lenderStake))
    problems.push("lenderStake must be a 28-byte key hash or null");
  if (terms.principal <= 0n) problems.push("principal must be positive");
  if (terms.repayment < terms.principal)
    problems.push("repayment must be at least the principal");
  if (terms.durationMs <= 0n || terms.durationMs > BigInt(MAX_DURATION_MS))
    problems.push(`duration must be between 1 ms and ${MAX_DURATION_MS} ms (30 days)`);
  if (!HASH28.test(terms.collateralPolicy))
    problems.push("collateral policy must be a 28-byte policy id (ADA cannot be collateral)");
  if (!HEX.test(terms.collateralName) || terms.collateralName.length > 64)
    problems.push("collateral asset name must be at most 32 bytes of hex");
  if (terms.collateralQuantity <= 0n) problems.push("collateral quantity must be positive");
  if (problems.length > 0) {
    throw new LatchError("INVALID_TERMS", `Invalid loan terms: ${problems.join("; ")}`);
  }
}

/**
 * The protocol fee the builder charges on a repayment of `repayment` lovelace:
 * `feeBps` basis points, rounded down, with a 1 ADA floor when the fee is on.
 * The floor keeps the treasury output at or above the ledger's minimum UTxO;
 * the validator only requires the basis-point amount, so paying the floor
 * always passes. Returns 0n when `feeBps` is 0.
 */
export function protocolFee(repayment: bigint, feeBps: number): bigint {
  if (feeBps === 0) return 0n;
  const scaled = (repayment * BigInt(feeBps)) / 10_000n;
  return scaled > MIN_FEE_LOVELACE ? scaled : MIN_FEE_LOVELACE;
}

/** What the borrower pays on repayment: the repayment plus the protocol fee. */
export function totalRepayment(repayment: bigint, feeBps: number): bigint {
  return repayment + protocolFee(repayment, feeBps);
}

/**
 * Simple interest implied by the terms, as an annual percentage: the spread
 * over the principal, scaled from the loan term to 365 days. The protocol fee
 * is not part of this figure: it goes to the treasury, not the lender.
 */
export function impliedApr(terms: Pick<LoanTerms, "principal" | "repayment" | "durationMs">): number {
  const spread = Number(terms.repayment - terms.principal) / Number(terms.principal);
  return (spread * (365 * 86_400_000)) / Number(terms.durationMs) * 100;
}

/** The asset unit (policy id + hex name) of the collateral. */
export function collateralUnit(terms: LoanTerms): string {
  return terms.collateralPolicy + terms.collateralName;
}
