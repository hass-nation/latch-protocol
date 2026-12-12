use aiken/collection/list
use aiken/crypto.{VerificationKeyHash}
use aiken/interval.{Finite, IntervalBound, is_entirely_after, is_entirely_before}
use cardano/address.{Address, VerificationKey}
use cardano/assets.{AssetName, PolicyId, lovelace_of, quantity_of}
use cardano/transaction.{InlineDatum, Output, OutputReference, Transaction}
use protocol_settings

/// Immutable economics shared by the offer and active-loan states.
pub type LoanTerms {
  offer_id: ByteArray,
  lender: VerificationKeyHash,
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
  Active {
    terms: LoanTerms,
    borrower: VerificationKeyHash,
    due_at: Int,
  }
}

pub type Action {
  Accept { borrower: VerificationKeyHash }
  Repay
  ClaimDefault
  CancelOffer
}

fn signed(tx: Transaction, key_hash: VerificationKeyHash) -> Bool {
  list.any(tx.extra_signatories, fn(signer) { signer == key_hash })
}

fn lovelace_paid_to(outputs: List<Output>, key_hash: VerificationKeyHash) -> Int {
  outputs
    |> list.filter(fn(output) {
      output.address.payment_credential == VerificationKey(key_hash)
    })
    |> list.foldl(0, fn(output, total) { total + lovelace_of(output.value) })
}

fn asset_paid_to(
  outputs: List<Output>,
  key_hash: VerificationKeyHash,
  policy: PolicyId,
  name: AssetName,
) -> Int {
  outputs
    |> list.filter(fn(output) {
      output.address.payment_credential == VerificationKey(key_hash)
    })
    |> list.foldl(0, fn(output, total) {
      total + quantity_of(output.value, policy, name)
    })
}

fn has_active_loan(
  outputs: List<Output>,
  script_address: Address,
  offer_id: ByteArray,
) -> Bool {
  list.any(outputs, fn(output) {
    output.address == script_address
      && when output.datum is {
        InlineDatum(data) ->
          if data is Active { terms: LoanTerms { offer_id: output_id, .. }, .. } {
            output_id == offer_id
          } else {
            False
          }
        _ -> False
      }
  })
}

fn has_open_offer(
  outputs: List<Output>,
  script_address: Address,
  offer_id: ByteArray,
) -> Bool {
  list.any(outputs, fn(output) {
    output.address == script_address
      && when output.datum is {
        InlineDatum(data) ->
          if data is Offer { terms: LoanTerms { offer_id: output_id, .. } } {
            output_id == offer_id
          } else {
            False
          }
        _ -> False
      }
  })
}

/// Single-validator MVP for fixed-term, collateral-backed ADA loans.
///
/// An Offer is posted as an inline datum with principal escrowed in lovelace.
/// Accept transitions it into one Active continuation while paying the
/// principal to the borrower. Repay returns collateral to the borrower and
/// pays the lender. ClaimDefault transfers collateral to the lender only after
/// the due time. CancelOffer returns an unaccepted offer to its lender.
validator latch(settings_policy: PolicyId, settings_token_name: AssetName) {
  spend(
    datum: Option<LoanDatum>,
    action: Action,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(loan) = datum
    expect [own_input] = list.filter(tx.inputs, fn(input) {
      input.output_reference == own_ref
    })

    // Prevent one payment or collateral output from satisfying multiple loan
    // inputs in the same transaction (double satisfaction).
    let latch_inputs = list.filter(tx.inputs, fn(input) {
      input.output.address == own_input.output.address
    })

    when loan is {
      Offer { terms } ->
        and {
          list.length(latch_inputs) == 1,
          terms.principal > 0,
          terms.repayment >= terms.principal,
          terms.duration_ms > 0,
          terms.duration_ms <= 2_592_000_000,
          terms.collateral_quantity > 0,
          lovelace_of(own_input.output.value) >= terms.principal,
          when action is {
            Accept { borrower } -> {
              let settings =
                protocol_settings.read(tx, settings_policy, settings_token_name)
              let active_continuations =
                list.filter(tx.outputs, fn(output) {
                  output.address == own_input.output.address
                    && when output.datum is {
                      InlineDatum(data) ->
                        if data is Active { terms: next_terms, borrower: next_borrower, .. } {
                          next_terms == terms && next_borrower == borrower
                        } else {
                          False
                        }
                      _ -> False
                    }
                })

              expect [continuation] = active_continuations
              expect IntervalBound { bound_type: Finite(accept_until), .. } =
                tx.validity_range.upper_bound
              expect InlineDatum(Active { terms, borrower, due_at }) =
                continuation.datum

              and {
                !settings.pause_protocol,
                signed(tx, borrower),
                due_at == accept_until + terms.duration_ms,
                quantity_of(
                  continuation.value,
                  terms.collateral_policy,
                  terms.collateral_name,
                ) >= terms.collateral_quantity,
                lovelace_paid_to(tx.outputs, borrower) >= terms.principal,
              }
            }
            CancelOffer ->
              signed(tx, terms.lender)
                && !has_open_offer(tx.outputs, own_input.output.address, terms.offer_id)
                && lovelace_paid_to(tx.outputs, terms.lender) >= terms.principal
            _ -> False
          },
        }

      Active { terms, borrower, due_at } ->
        and {
          list.length(latch_inputs) == 1,
          when action is {
            Repay ->
              and {
                signed(tx, borrower),
                is_entirely_before(tx.validity_range, due_at),
                lovelace_paid_to(tx.outputs, terms.lender) >= terms.repayment,
                !has_active_loan(tx.outputs, own_input.output.address, terms.offer_id),
                asset_paid_to(
                  tx.outputs,
                  borrower,
                  terms.collateral_policy,
                  terms.collateral_name,
                ) >= terms.collateral_quantity,
              }
            ClaimDefault ->
              and {
                signed(tx, terms.lender),
                is_entirely_after(tx.validity_range, due_at),
                !has_active_loan(tx.outputs, own_input.output.address, terms.offer_id),
                asset_paid_to(
                  tx.outputs,
                  terms.lender,
                  terms.collateral_policy,
                  terms.collateral_name,
                ) >= terms.collateral_quantity,
              }
            _ -> False
          },
        }
    }
  }
}

