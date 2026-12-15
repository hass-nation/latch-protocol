use aiken/collection/list
use aiken/crypto.{VerificationKeyHash}
use aiken/interval.{
  Finite, IntervalBound, is_entirely_after, is_entirely_before,
}
use cardano/address.{Address, Credential, VerificationKey}
use cardano/assets.{
  AssetName, Assets, PolicyId, add, from_asset, from_lovelace, lovelace_of,
  quantity_of,
}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, placeholder,
}
use helpers.{test_settings_policy, test_settings_token_name, with_settings}
use protocol_settings

/// Longest loan term the MVP accepts: 30 days, in milliseconds.
pub const max_duration_ms = 2_592_000_000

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
  Active { terms: LoanTerms, borrower: VerificationKeyHash, due_at: Int }
}

pub type Action {
  Accept { borrower: VerificationKeyHash }
  Repay
  ClaimDefault
  CancelOffer
}

fn signed(tx: Transaction, key_hash: VerificationKeyHash) -> Bool {
  list.has(tx.extra_signatories, key_hash)
}

fn paid_to(output: Output, key_hash: VerificationKeyHash) -> Bool {
  output.address.payment_credential == VerificationKey(key_hash)
}

fn lovelace_paid_to(outputs: List<Output>, key_hash: VerificationKeyHash) -> Int {
  list.foldl(
    outputs,
    0,
    fn(output, total) {
      if paid_to(output, key_hash) {
        total + lovelace_of(output.value)
      } else {
        total
      }
    },
  )
}

fn asset_paid_to(
  outputs: List<Output>,
  key_hash: VerificationKeyHash,
  policy: PolicyId,
  name: AssetName,
) -> Int {
  list.foldl(
    outputs,
    0,
    fn(output, total) {
      if paid_to(output, key_hash) {
        total + quantity_of(output.value, policy, name)
      } else {
        total
      }
    },
  )
}

/// Decode an output's inline datum as a Latch datum, if it is one.
fn loan_datum_of(output: Output) -> Option<LoanDatum> {
  when output.datum is {
    InlineDatum(data) ->
      if data is loan: LoanDatum {
        Some(loan)
      } else {
        None
      }
    _ -> None
  }
}

fn offer_id_of(loan: LoanDatum) -> ByteArray {
  when loan is {
    Offer { terms } -> terms.offer_id
    Active { terms, .. } -> terms.offer_id
  }
}

/// Every output at this script (any stake credential) whose datum is a Latch
/// datum for `offer_id`, in either state.
fn continuations_for(
  outputs: List<Output>,
  script: Credential,
  offer_id: ByteArray,
) -> List<Output> {
  list.filter(
    outputs,
    fn(output) {
      output.address.payment_credential == script && when
        loan_datum_of(output)
      is {
        Some(loan) -> offer_id_of(loan) == offer_id
        None -> False
      }
    },
  )
}

/// Single-validator MVP for fixed-term, collateral-backed ADA loans.
///
/// An Offer is posted as an inline datum with principal escrowed in lovelace.
/// Accept transitions it into exactly one Active continuation while paying the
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
    expect Some(own_input) = transaction.find_input(tx.inputs, own_ref)
    let own_address: Address = own_input.output.address
    let script = own_address.payment_credential

    // Prevent one payment or collateral output from satisfying multiple loan
    // inputs in the same transaction (double satisfaction). Match on the
    // payment credential so the same script under a different stake
    // credential cannot slip a second loan input past the guard.
    let single_latch_input = list.count(
      tx.inputs,
      fn(input) { input.output.address.payment_credential == script },
    ) == 1

    when loan is {
      Offer { terms } -> and {
          single_latch_input,
          terms.principal > 0,
          terms.repayment >= terms.principal,
          terms.duration_ms > 0,
          terms.duration_ms <= max_duration_ms,
          terms.collateral_quantity > 0,
          lovelace_of(own_input.output.value) >= terms.principal,
          when action is {
            Accept { borrower } -> {
              let settings = protocol_settings.read(
                tx,
                settings_policy,
                settings_token_name,
              )
              expect IntervalBound { bound_type: Finite(accept_until), .. } = tx.validity_range.upper_bound
              // Exactly one output may carry this offer forward, at the same
              // address, as the Active state with unchanged terms.
              expect [continuation] = continuations_for(
                tx.outputs,
                script,
                terms.offer_id,
              )
              expect  
                  Some(Active {
                    terms: next_terms,
                    borrower: next_borrower,
                    due_at,
                  })
                = loan_datum_of(continuation)
              and {
                !settings.pause_protocol,
                signed(tx, borrower),
                continuation.address == own_address,
                next_terms == terms,
                next_borrower == borrower,
                due_at == accept_until + terms.duration_ms,
                quantity_of(
                  continuation.value,
                  terms.collateral_policy,
                  terms.collateral_name,
                ) >= terms.collateral_quantity,
                lovelace_paid_to(tx.outputs, borrower) >= terms.principal,
              }
            }
            CancelOffer -> and {
                signed(tx, terms.lender),
                continuations_for(tx.outputs, script, terms.offer_id) == [],
                lovelace_paid_to(tx.outputs, terms.lender) >= terms.principal,
              }
            _ -> False
          },
        }

      Active { terms, borrower, due_at } -> and {
          single_latch_input,
          continuations_for(tx.outputs, script, terms.offer_id) == [],
          when action is {
            Repay -> and {
                signed(tx, borrower),
                is_entirely_before(tx.validity_range, due_at),
                lovelace_paid_to(tx.outputs, terms.lender) >= terms.repayment,
                asset_paid_to(
                  tx.outputs,
                  borrower,
                  terms.collateral_policy,
                  terms.collateral_name,
                ) >= terms.collateral_quantity,
              }
            ClaimDefault -> and {
                signed(tx, terms.lender),
                is_entirely_after(tx.validity_range, due_at),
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

  else(_) {
    fail
  }
}

// ## Tests
//
// Fixtures: a 50 ADA loan repaid with 55 ADA over one day, collateralised by
// 100 units of a native asset. Acceptance happens with an upper validity bound
// of `accept_until`, so the loan is due at `accept_until + duration`.

const script_hash = #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

const lender = #"01010101010101010101010101010101010101010101010101010101"

const borrower = #"02020202020202020202020202020202020202020202020202020202"

const attacker = #"03030303030303030303030303030303030303030303030303030303"

const collateral_policy =
  #"cccccccccccccccccccccccccccccccccccccccccccccccccccccccc"

const collateral_name = "TOKEN"

const accept_until = 1_000_000

const one_day = 86_400_000

const due = accept_until + one_day

fn test_terms() -> LoanTerms {
  LoanTerms {
    offer_id: "offer-1",
    lender,
    principal: 50_000_000,
    repayment: 55_000_000,
    duration_ms: one_day,
    collateral_policy,
    collateral_name,
    collateral_quantity: 100,
  }
}

fn script_address() -> Address {
  address.from_script(script_hash)
}

fn ref(index: Int) -> OutputReference {
  OutputReference {
    transaction_id: #"0000000000000000000000000000000000000000000000000000000000000001",
    output_index: index,
  }
}

fn collateral(quantity: Int) -> Assets {
  from_asset(collateral_policy, collateral_name, quantity)
}

fn wallet_output(owner: VerificationKeyHash, value: Assets) -> Output {
  Output {
    address: address.from_verification_key(owner),
    value,
    datum: NoDatum,
    reference_script: None,
  }
}

fn script_output(at: Address, value: Assets, loan: LoanDatum) -> Output {
  let data: Data = loan
  Output {
    address: at,
    value,
    datum: InlineDatum(data),
    reference_script: None,
  }
}

fn offer_datum() -> LoanDatum {
  Offer { terms: test_terms() }
}

fn active_datum() -> LoanDatum {
  Active { terms: test_terms(), borrower, due_at: due }
}

fn offer_input() -> Input {
  Input {
    output_reference: ref(0),
    output: script_output(
      script_address(),
      from_lovelace(50_000_000),
      offer_datum(),
    ),
  }
}

fn active_input() -> Input {
  Input {
    output_reference: ref(0),
    output: script_output(
      script_address(),
      from_lovelace(2_000_000) |> add(collateral_policy, collateral_name, 100),
      active_datum(),
    ),
  }
}

fn wallet_input(index: Int, owner: VerificationKeyHash, value: Assets) -> Input {
  Input { output_reference: ref(index), output: wallet_output(owner, value) }
}

fn run(loan: LoanDatum, action: Action, tx: Transaction) -> Bool {
  latch.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(loan),
    action,
    ref(0),
    tx,
  )
}

// ### Accept

fn continuation(loan: LoanDatum, quantity: Int) -> Output {
  script_output(
    script_address(),
    from_lovelace(2_000_000)
      |> add(collateral_policy, collateral_name, quantity),
    loan,
  )
}

fn accept_tx(outputs: List<Output>) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [
      offer_input(),
      wallet_input(
        1,
        borrower,
        from_lovelace(5_000_000) |> add(collateral_policy, collateral_name, 100),
      ),
    ],
    outputs,
    validity_range: interval.between(0, accept_until),
    extra_signatories: [borrower],
  }
    |> with_settings(False)
}

fn good_accept_outputs() -> List<Output> {
  [
    continuation(active_datum(), 100),
    wallet_output(borrower, from_lovelace(50_000_000)),
  ]
}

test accept_succeeds() {
  run(offer_datum(), Accept { borrower }, accept_tx(good_accept_outputs()))
}

test accept_fails_when_paused() {
  let tx = accept_tx(good_accept_outputs()) |> with_settings(True)
  !run(offer_datum(), Accept { borrower }, tx)
}

test accept_fails_without_settings_reference() fail {
  let tx = Transaction {
    ..accept_tx(good_accept_outputs()),
    reference_inputs: [],
  }
  run(offer_datum(), Accept { borrower }, tx)
}

test accept_fails_without_borrower_signature() {
  let tx = Transaction {
    ..accept_tx(good_accept_outputs()),
    extra_signatories: [attacker],
  }
  !run(offer_datum(), Accept { borrower }, tx)
}

test accept_fails_with_short_collateral() {
  let outputs = [
    continuation(active_datum(), 99),
    wallet_output(borrower, from_lovelace(50_000_000)),
  ]
  !run(offer_datum(), Accept { borrower }, accept_tx(outputs))
}

test accept_fails_with_wrong_collateral_asset() {
  let outputs = [
    script_output(
      script_address(),
      from_lovelace(2_000_000) |> add(collateral_policy, "OTHER", 100),
      active_datum(),
    ),
    wallet_output(borrower, from_lovelace(50_000_000)),
  ]
  !run(offer_datum(), Accept { borrower }, accept_tx(outputs))
}

test accept_fails_with_changed_terms() {
  let worse = LoanTerms { ..test_terms(), repayment: 50_000_000 }
  let outputs = [
    continuation(Active { terms: worse, borrower, due_at: due }, 100),
    wallet_output(borrower, from_lovelace(50_000_000)),
  ]
  !run(offer_datum(), Accept { borrower }, accept_tx(outputs))
}

test accept_fails_with_extended_due_time() {
  let outputs = [
    continuation(Active { terms: test_terms(), borrower, due_at: due + 1 }, 100),
    wallet_output(borrower, from_lovelace(50_000_000)),
  ]
  !run(offer_datum(), Accept { borrower }, accept_tx(outputs))
}

test accept_fails_with_borrower_mismatch() {
  let outputs = [
    continuation(
      Active { terms: test_terms(), borrower: attacker, due_at: due },
      100,
    ),
    wallet_output(borrower, from_lovelace(50_000_000)),
  ]
  !run(offer_datum(), Accept { borrower }, accept_tx(outputs))
}

test accept_fails_without_continuation() fail {
  let outputs = [wallet_output(borrower, from_lovelace(50_000_000))]
  run(offer_datum(), Accept { borrower }, accept_tx(outputs))
}

test accept_fails_with_offer_continuation() fail {
  let outputs = [
    continuation(offer_datum(), 100),
    wallet_output(borrower, from_lovelace(50_000_000)),
  ]
  run(offer_datum(), Accept { borrower }, accept_tx(outputs))
}

test accept_fails_with_duplicate_continuations() fail {
  let outputs = [
    continuation(active_datum(), 100),
    continuation(
      Active { terms: test_terms(), borrower: attacker, due_at: due },
      0,
    ),
    wallet_output(borrower, from_lovelace(50_000_000)),
  ]
  run(offer_datum(), Accept { borrower }, accept_tx(outputs))
}

test accept_fails_with_continuation_at_other_stake_key() {
  let staked = Address {
    ..script_address(),
    stake_credential: Some(address.Inline(VerificationKey(attacker))),
  }
  let outputs = [
    script_output(
      staked,
      from_lovelace(2_000_000) |> add(collateral_policy, collateral_name, 100),
      active_datum(),
    ),
    wallet_output(borrower, from_lovelace(50_000_000)),
  ]
  !run(offer_datum(), Accept { borrower }, accept_tx(outputs))
}

test accept_fails_with_unbounded_validity() fail {
  let tx = Transaction {
    ..accept_tx(good_accept_outputs()),
    validity_range: interval.after(0),
  }
  run(offer_datum(), Accept { borrower }, tx)
}

test accept_fails_when_two_offers_are_spent() {
  let second_offer = Input {
    output_reference: ref(2),
    output: script_output(
      Address {
        ..script_address(),
        stake_credential: Some(address.Inline(VerificationKey(attacker))),
      },
      from_lovelace(50_000_000),
      Offer { terms: LoanTerms { ..test_terms(), offer_id: "offer-2" } },
    ),
  }
  let tx = accept_tx(good_accept_outputs())
  let tx = Transaction { ..tx, inputs: list.push(tx.inputs, second_offer) }
  !run(offer_datum(), Accept { borrower }, tx)
}

test accept_fails_when_offer_is_underfunded() {
  let tx = accept_tx(good_accept_outputs())
  let thin = Input {
    output_reference: ref(0),
    output: script_output(
      script_address(),
      from_lovelace(49_999_999),
      offer_datum(),
    ),
  }
  let tx = Transaction { ..tx, inputs: [thin, ..list.drop(tx.inputs, 1)] }
  !run(offer_datum(), Accept { borrower }, tx)
}

test accept_rejects_invalid_terms() {
  let bad = Offer {
    terms: LoanTerms { ..test_terms(), duration_ms: max_duration_ms + 1 },
  }
  !run(bad, Accept { borrower }, accept_tx(good_accept_outputs()))
}

test accept_rejects_wrong_action() {
  !run(offer_datum(), Repay, accept_tx(good_accept_outputs()))
}

// ### Cancel

fn cancel_tx(signer: VerificationKeyHash, outputs: List<Output>) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [offer_input()],
    outputs,
    extra_signatories: [signer],
  }
}

test cancel_succeeds() {
  run(
    offer_datum(),
    CancelOffer,
    cancel_tx(lender, [wallet_output(lender, from_lovelace(50_000_000))]),
  )
}

test cancel_fails_for_non_lender() {
  !run(
    offer_datum(),
    CancelOffer,
    cancel_tx(attacker, [wallet_output(lender, from_lovelace(50_000_000))]),
  )
}

test cancel_fails_when_principal_not_returned() {
  !run(
    offer_datum(),
    CancelOffer,
    cancel_tx(lender, [wallet_output(attacker, from_lovelace(50_000_000))]),
  )
}

test cancel_fails_with_offer_continuation() {
  let outputs = [
    wallet_output(lender, from_lovelace(50_000_000)),
    script_output(script_address(), from_lovelace(2_000_000), offer_datum()),
  ]
  !run(offer_datum(), CancelOffer, cancel_tx(lender, outputs))
}

// ### Repay

fn repay_tx(
  signer: VerificationKeyHash,
  upper: Int,
  outputs: List<Output>,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [
      active_input(),
      wallet_input(1, borrower, from_lovelace(60_000_000)),
    ],
    outputs,
    validity_range: interval.between(0, upper),
    extra_signatories: [signer],
  }
}

fn good_repay_outputs() -> List<Output> {
  [
    wallet_output(lender, from_lovelace(55_000_000)),
    wallet_output(
      borrower,
      from_lovelace(2_000_000) |> add(collateral_policy, collateral_name, 100),
    ),
  ]
}

test repay_succeeds() {
  run(active_datum(), Repay, repay_tx(borrower, due - 1, good_repay_outputs()))
}

test repay_succeeds_even_when_paused() {
  let tx = repay_tx(borrower, due - 1, good_repay_outputs())
    |> with_settings(True)
  run(active_datum(), Repay, tx)
}

test repay_fails_at_due_time() {
  !run(active_datum(), Repay, repay_tx(borrower, due, good_repay_outputs()))
}

test repay_fails_with_unbounded_validity() {
  let tx = Transaction {
    ..repay_tx(borrower, due - 1, good_repay_outputs()),
    validity_range: interval.after(0),
  }
  !run(active_datum(), Repay, tx)
}

test repay_fails_for_non_borrower() {
  !run(active_datum(), Repay, repay_tx(attacker, due - 1, good_repay_outputs()))
}

test repay_fails_with_short_payment() {
  let outputs = [
    wallet_output(lender, from_lovelace(54_999_999)),
    wallet_output(
      borrower,
      from_lovelace(2_000_000) |> add(collateral_policy, collateral_name, 100),
    ),
  ]
  !run(active_datum(), Repay, repay_tx(borrower, due - 1, outputs))
}

test repay_fails_with_active_continuation() {
  let outputs = list.push(good_repay_outputs(), continuation(active_datum(), 0))
  !run(active_datum(), Repay, repay_tx(borrower, due - 1, outputs))
}

test repay_fails_when_two_loans_are_spent() {
  let second = Input {
    output_reference: ref(2),
    output: script_output(
      script_address(),
      from_lovelace(2_000_000) |> add(collateral_policy, collateral_name, 100),
      Active {
        terms: LoanTerms { ..test_terms(), offer_id: "offer-2" },
        borrower,
        due_at: due,
      },
    ),
  }
  let tx = repay_tx(borrower, due - 1, good_repay_outputs())
  let tx = Transaction { ..tx, inputs: list.push(tx.inputs, second) }
  !run(active_datum(), Repay, tx)
}

test active_loan_cannot_be_cancelled() {
  !run(
    active_datum(),
    CancelOffer,
    repay_tx(lender, due - 1, [wallet_output(lender, collateral(100))]),
  )
}

// ### Default

fn default_tx(signer: VerificationKeyHash, lower: Int) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [active_input()],
    outputs: [
      wallet_output(
        lender,
        from_lovelace(2_000_000) |> add(collateral_policy, collateral_name, 100),
      ),
    ],
    validity_range: interval.between(lower, lower + 600_000),
    extra_signatories: [signer],
  }
}

test claim_default_succeeds() {
  run(active_datum(), ClaimDefault, default_tx(lender, due + 1))
}

test claim_default_fails_at_due_time() {
  !run(active_datum(), ClaimDefault, default_tx(lender, due))
}

test claim_default_fails_early() {
  !run(active_datum(), ClaimDefault, default_tx(lender, accept_until))
}

test claim_default_fails_with_unbounded_validity() {
  let tx = Transaction {
    ..default_tx(lender, due + 1),
    validity_range: interval.before(due + 1_000),
  }
  !run(active_datum(), ClaimDefault, tx)
}

test claim_default_fails_for_non_lender() {
  !run(active_datum(), ClaimDefault, default_tx(attacker, due + 1))
}

test claim_default_fails_when_collateral_goes_elsewhere() {
  let tx = Transaction {
    ..default_tx(lender, due + 1),
    outputs: [wallet_output(attacker, collateral(100))],
  }
  !run(active_datum(), ClaimDefault, tx)
}

test repay_after_default_window_fails() {
  !run(active_datum(), Repay, repay_tx(borrower, due + 1, good_repay_outputs()))
}
