use aiken/crypto.{VerificationKeyHash}
use cardano/assets.{AssetName, PolicyId}

/// Longest loan term the MVP accepts: 30 days, in milliseconds.
pub const max_duration_ms = 2_592_000_000

/// Immutable economics shared by the offer and active-loan states.
pub type LoanTerms {
  offer_id: ByteArray,
  lender: VerificationKeyHash,
  /// Optional key stake credential of the lender. When set, a repayment must
  /// also go to an output carrying this stake credential.
  lender_stake: Option<VerificationKeyHash>,
  principal: Int,
  repayment: Int,
  duration_ms: Int,
  collateral_policy: PolicyId,
  collateral_name: AssetName,
  collateral_quantity: Int,
}

/// Offer UTxOs hold the ADA principal. Active UTxOs hold borrower collateral.
pub type LoanDatum {
  Offer { terms: LoanTerms }
  Active { terms: LoanTerms, borrower: VerificationKeyHash, due_at: Int }
}
