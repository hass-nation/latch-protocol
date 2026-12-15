use aiken/collection/list
use aiken/crypto.{VerificationKeyHash}
use aiken/interval.{
  Finite, IntervalBound, is_entirely_after, is_entirely_before,
}
use cardano/address.{Address, Credential, Inline, VerificationKey}
use cardano/assets.{
  AssetName, Assets, PolicyId, add, from_asset, from_lovelace, lovelace_of,
  quantity_of,
}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, placeholder,
}
use helpers.{test_settings_policy, test_settings_token_name, with_settings}
use latch_types.{Active, LoanDatum, LoanTerms, Offer, max_duration_ms}
use protocol_settings

/// Widest validity window an Accept transaction may use: 15 minutes.
/// The borrower controls the upper bound, which anchors `due_at`, so capping
/// the window keeps the due date close to the real acceptance time.
pub const max_accept_window_ms = 900_000

/// Longest configurable grace period: 7 days, in milliseconds.
pub const max_grace_period_ms = 604_800_000

/// Highest protocol fee: 10% of the repayment, in basis points.
pub const max_fee_bps = 1_000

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

/// Whether an output pays the lender: always to the payment key, and to the
/// recorded stake credential too when the terms carry one.
fn paid_to_lender(
  output: Output,
  lender: VerificationKeyHash,
  lender_stake: Option<VerificationKeyHash>,
) -> Bool {
  let payment_ok = output.address.payment_credential == VerificationKey(lender)
  when lender_stake is {
    Some(stake) ->
      payment_ok && output.address.stake_credential == Some(Inline(VerificationKey(stake)))
    None -> payment_ok
  }
}

fn lovelace_paid_to_lender(
  outputs: List<Output>,
  lender: VerificationKeyHash,
  lender_stake: Option<VerificationKeyHash>,
) -> Int {
  list.foldl(
    outputs,
    0,
    fn(output, total) {
      if paid_to_lender(output, lender, lender_stake) {
        total + lovelace_of(output.value)
      } else {
        total
      }
    },
  )
}

/// Protocol fee on a repayment: fee_bps basis points, rounded down.
fn fee_for(repayment: Int, fee_bps: Int) -> Int {
  repayment * fee_bps / 10_000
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

/// Whether this value carries the one offer thread token for `offer_id`.
fn offer_token_present(
  value: Assets,
  offer_policy: PolicyId,
  offer_id: ByteArray,
) -> Bool {
  quantity_of(value, offer_policy, offer_id) == 1
}

/// Whether any output still carries the offer thread token. Closing actions
/// require this to be False, which forces the token to be burned.
fn offer_token_in_outputs(
  outputs: List<Output>,
  offer_policy: PolicyId,
  offer_id: ByteArray,
) -> Bool {
  list.any(outputs, fn(output) { quantity_of(output.value, offer_policy, offer_id) > 0 })
}

/// Single-validator MVP for fixed-term, collateral-backed ADA loans.
///
/// An Offer is posted as an inline datum with principal escrowed in lovelace.
/// Accept transitions it into exactly one Active continuation while paying the
/// principal to the borrower. The Accept validity window is capped at
/// `max_accept_window_ms` so the borrower cannot push the due date far ahead.
/// Repay returns collateral to the borrower, pays the lender (including the
/// recorded stake credential when present) and pays the protocol fee to the
/// treasury; it stays open until `due_at + grace_period_ms`. ClaimDefault
/// transfers collateral to the lender only after that grace window.
/// CancelOffer returns an unaccepted offer to its lender.
validator latch(
  settings_policy: PolicyId,
  settings_token_name: AssetName,
  treasury: VerificationKeyHash,
  fee_bps: Int,
  grace_period_ms: Int,
  offer_policy: PolicyId,
) {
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
          fee_bps >= 0,
          fee_bps <= max_fee_bps,
          grace_period_ms >= 0,
          grace_period_ms <= max_grace_period_ms,
          terms.principal > 0,
          terms.repayment >= terms.principal,
          terms.duration_ms > 0,
          terms.duration_ms <= max_duration_ms,
          terms.collateral_quantity > 0,
          lovelace_of(own_input.output.value) >= terms.principal,
          offer_token_present(own_input.output.value, offer_policy, terms.offer_id),
          when action is {
            Accept { borrower } -> {
              let settings = protocol_settings.read(
                tx,
                settings_policy,
                settings_token_name,
              )
              expect IntervalBound { bound_type: Finite(accept_until), .. } = tx.validity_range.upper_bound
              expect IntervalBound { bound_type: Finite(accept_from), .. } = tx.validity_range.lower_bound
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
                accept_from <= accept_until,
                accept_until - accept_from <= max_accept_window_ms,
                continuation.address == own_address,
                next_terms == terms,
                next_borrower == borrower,
                due_at == accept_until + terms.duration_ms,
                quantity_of(
                  continuation.value,
                  terms.collateral_policy,
                  terms.collateral_name,
                ) >= terms.collateral_quantity,
                offer_token_present(continuation.value, offer_policy, terms.offer_id),
                lovelace_paid_to(tx.outputs, borrower) >= terms.principal,
              }
            }
            CancelOffer -> and {
                signed(tx, terms.lender),
                continuations_for(tx.outputs, script, terms.offer_id) == [],
                !offer_token_in_outputs(tx.outputs, offer_policy, terms.offer_id),
                lovelace_paid_to(tx.outputs, terms.lender) >= terms.principal,
              }
            _ -> False
          },
        }

      Active { terms, borrower, due_at } -> and {
          single_latch_input,
          fee_bps >= 0,
          fee_bps <= max_fee_bps,
          grace_period_ms >= 0,
          grace_period_ms <= max_grace_period_ms,
          terms.principal > 0,
          terms.repayment >= terms.principal,
          terms.duration_ms > 0,
          terms.duration_ms <= max_duration_ms,
          terms.collateral_quantity > 0,
          offer_token_present(own_input.output.value, offer_policy, terms.offer_id),
          continuations_for(tx.outputs, script, terms.offer_id) == [],
          !offer_token_in_outputs(tx.outputs, offer_policy, terms.offer_id),
          when action is {
            Repay -> and {
                signed(tx, borrower),
                is_entirely_before(tx.validity_range, due_at + grace_period_ms),
                lovelace_paid_to_lender(
                  tx.outputs,
                  terms.lender,
                  terms.lender_stake,
                ) >= terms.repayment,
                lovelace_paid_to(tx.outputs, treasury) >= fee_for(
                  terms.repayment,
                  fee_bps,
                ),
                asset_paid_to(
                  tx.outputs,
                  borrower,
                  terms.collateral_policy,
                  terms.collateral_name,
                ) >= terms.collateral_quantity,
              }
            ClaimDefault -> and {
                signed(tx, terms.lender),
                is_entirely_after(tx.validity_range, due_at + grace_period_ms),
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
// 100 units of a native asset. Acceptance happens with a finite validity window
// ending at `accept_until`, so the loan is due at `accept_until + duration`.
// Repayment stays open until `due + grace`; default is claimable after it.

const script_hash = #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

const lender = #"01010101010101010101010101010101010101010101010101010101"

const borrower = #"02020202020202020202020202020202020202020202020202020202"

const attacker = #"03030303030303030303030303030303030303030303030303030303"

const treasury = #"04040404040404040404040404040404040404040404040404040404"

const lender_stake = #"05050505050505050505050505050505050505050505050505050505"

const other_stake = #"06060606060606060606060606060606060606060606060606060606"

const offer_policy = #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

const collateral_policy =
  #"cccccccccccccccccccccccccccccccccccccccccccccccccccccccc"

const collateral_name = "TOKEN"

const accept_until = 1_000_000

const one_day = 86_400_000

const due = accept_until + one_day

const test_grace_period = 3_600_000

const due_grace = due + test_grace_period

const test_fee_bps = 0

fn test_terms() -> LoanTerms {
  LoanTerms {
    offer_id: "offer-1",
    lender,
    lender_stake: None,
    principal: 50_000_000,
    repayment: 55_000_000,
    duration_ms: one_day,
    collateral_policy,
    collateral_name,
    collateral_quantity: 100,
  }
}

fn staked_terms() -> LoanTerms {
  LoanTerms { ..test_terms(), lender_stake: Some(lender_stake) }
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

fn staked_wallet_output(
  owner: VerificationKeyHash,
  stake: VerificationKeyHash,
  value: Assets,
) -> Output {
  Output {
    address: Address {
      ..address.from_verification_key(owner),
      stake_credential: Some(Inline(VerificationKey(stake))),
    },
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

fn staked_active_datum() -> LoanDatum {
  Active { terms: staked_terms(), borrower, due_at: due }
}

fn offer_input() -> Input {
  Input {
    output_reference: ref(0),
    output: script_output(
      script_address(),
      from_lovelace(50_000_000)
        |> add(offer_policy, test_terms().offer_id, 1),
      offer_datum(),
    ),
  }
}

fn active_input() -> Input {
  Input {
    output_reference: ref(0),
    output: script_output(
      script_address(),
      from_lovelace(2_000_000)
        |> add(collateral_policy, collateral_name, 100)
        |> add(offer_policy, test_terms().offer_id, 1),
      active_datum(),
    ),
  }
}

fn staked_active_input() -> Input {
  Input {
    output_reference: ref(0),
    output: script_output(
      script_address(),
      from_lovelace(2_000_000)
        |> add(collateral_policy, collateral_name, 100)
        |> add(offer_policy, test_terms().offer_id, 1),
      staked_active_datum(),
    ),
  }
}

fn wallet_input(index: Int, owner: VerificationKeyHash, value: Assets) -> Input {
  Input { output_reference: ref(index), output: wallet_output(owner, value) }
}

fn run(loan: LoanDatum, action: Action, tx: Transaction) -> Bool {
  run_with_fee(loan, action, tx, test_fee_bps)
}

fn run_with_fee(loan: LoanDatum, action: Action, tx: Transaction, fee_bps: Int) -> Bool {
  run_with_params(loan, action, tx, fee_bps, test_grace_period)
}

fn run_with_params(
  loan: LoanDatum,
  action: Action,
  tx: Transaction,
  fee_bps: Int,
  grace_period_ms: Int,
) -> Bool {
  latch.spend(
    test_settings_policy,
    test_settings_token_name,
    treasury,
    fee_bps,
    grace_period_ms,
    offer_policy,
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
      |> add(collateral_policy, collateral_name, quantity)
      |> add(offer_policy, test_terms().offer_id, 1),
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
    validity_range: interval.between(accept_until - 600_000, accept_until),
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

test accept_succeeds_at_max_validity_window() {
  let tx = Transaction {
    ..accept_tx(good_accept_outputs()),
    validity_range: interval.between(
      accept_until - max_accept_window_ms,
      accept_until,
    ),
  }
  run(offer_datum(), Accept { borrower }, tx)
}

test accept_fails_with_wide_validity_window() {
  let tx = Transaction {
    ..accept_tx(good_accept_outputs()),
    validity_range: interval.between(
      accept_until - max_accept_window_ms - 1,
      accept_until,
    ),
  }
  !run(offer_datum(), Accept { borrower }, tx)
}

test accept_fails_with_unbounded_lower_bound() fail {
  let tx = Transaction {
    ..accept_tx(good_accept_outputs()),
    validity_range: interval.before(accept_until),
  }
  run(offer_datum(), Accept { borrower }, tx)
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
    stake_credential: Some(Inline(VerificationKey(attacker))),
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
        stake_credential: Some(Inline(VerificationKey(attacker))),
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

test cancel_succeeds_even_when_paused() {
  let tx = cancel_tx(lender, [wallet_output(lender, from_lovelace(50_000_000))])
    |> with_settings(True)
  run(offer_datum(), CancelOffer, tx)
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

fn fee_repay_outputs(fee: Int) -> List<Output> {
  list.push(good_repay_outputs(), wallet_output(treasury, from_lovelace(fee)))
}

test repay_succeeds() {
  run(active_datum(), Repay, repay_tx(borrower, due - 1, good_repay_outputs()))
}

test repay_succeeds_during_grace() {
  run(
    active_datum(),
    Repay,
    repay_tx(borrower, due_grace - 1, good_repay_outputs()),
  )
}

test repay_succeeds_even_when_paused() {
  let tx = repay_tx(borrower, due - 1, good_repay_outputs())
    |> with_settings(True)
  run(active_datum(), Repay, tx)
}

test repay_fails_at_grace_end() {
  !run(
    active_datum(),
    Repay,
    repay_tx(borrower, due_grace, good_repay_outputs()),
  )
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

// ### Repay: lender stake credential

fn staked_repay_tx(outputs: List<Output>) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [
      staked_active_input(),
      wallet_input(1, borrower, from_lovelace(60_000_000)),
    ],
    outputs,
    validity_range: interval.between(0, due - 1),
    extra_signatories: [borrower],
  }
}

fn collateral_back() -> Output {
  wallet_output(
    borrower,
    from_lovelace(2_000_000) |> add(collateral_policy, collateral_name, 100),
  )
}

test repay_succeeds_with_lender_stake() {
  let outputs = [
    staked_wallet_output(lender, lender_stake, from_lovelace(55_000_000)),
    collateral_back(),
  ]
  run(staked_active_datum(), Repay, staked_repay_tx(outputs))
}

test repay_fails_when_lender_stake_missing() {
  let outputs = [
    wallet_output(lender, from_lovelace(55_000_000)),
    collateral_back(),
  ]
  !run(staked_active_datum(), Repay, staked_repay_tx(outputs))
}

test repay_fails_when_lender_stake_differs() {
  let outputs = [
    staked_wallet_output(lender, other_stake, from_lovelace(55_000_000)),
    collateral_back(),
  ]
  !run(staked_active_datum(), Repay, staked_repay_tx(outputs))
}

// ### Repay: protocol fee

test repay_succeeds_with_protocol_fee() {
  run_with_fee(
    active_datum(),
    Repay,
    repay_tx(borrower, due - 1, fee_repay_outputs(275_000)),
    50,
  )
}

test repay_fails_with_short_protocol_fee() {
  !run_with_fee(
    active_datum(),
    Repay,
    repay_tx(borrower, due - 1, fee_repay_outputs(274_999)),
    50,
  )
}

test repay_succeeds_with_zero_fee_and_no_treasury_output() {
  run_with_fee(
    active_datum(),
    Repay,
    repay_tx(borrower, due - 1, good_repay_outputs()),
    0,
  )
}

test repay_fails_with_fee_above_max() {
  !run_with_fee(
    active_datum(),
    Repay,
    repay_tx(borrower, due - 1, fee_repay_outputs(10_000_000)),
    max_fee_bps + 1,
  )
}

test repay_fails_with_negative_fee() {
  !run_with_fee(
    active_datum(),
    Repay,
    repay_tx(borrower, due - 1, good_repay_outputs()),
    -1,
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
  run(active_datum(), ClaimDefault, default_tx(lender, due_grace + 1))
}

test claim_default_succeeds_even_when_paused() {
  let tx = default_tx(lender, due_grace + 1) |> with_settings(True)
  run(active_datum(), ClaimDefault, tx)
}

test claim_default_fails_during_grace() {
  !run(active_datum(), ClaimDefault, default_tx(lender, due + 1))
}

test claim_default_fails_at_grace_end() {
  !run(active_datum(), ClaimDefault, default_tx(lender, due_grace))
}

test claim_default_fails_at_due_time() {
  !run(active_datum(), ClaimDefault, default_tx(lender, due))
}

test claim_default_fails_early() {
  !run(active_datum(), ClaimDefault, default_tx(lender, accept_until))
}

test claim_default_fails_with_unbounded_validity() {
  let tx = Transaction {
    ..default_tx(lender, due_grace + 1),
    validity_range: interval.before(due_grace + 1_000),
  }
  !run(active_datum(), ClaimDefault, tx)
}

test claim_default_fails_for_non_lender() {
  !run(active_datum(), ClaimDefault, default_tx(attacker, due_grace + 1))
}

test claim_default_fails_when_collateral_goes_elsewhere() {
  let tx = Transaction {
    ..default_tx(lender, due_grace + 1),
    outputs: [wallet_output(attacker, collateral(100))],
  }
  !run(active_datum(), ClaimDefault, tx)
}

test repay_after_grace_fails() {
  !run(
    active_datum(),
    Repay,
    repay_tx(borrower, due_grace + 1, good_repay_outputs()),
  )
}

// ### Offer token guard

fn untokened_offer_input() -> Input {
  Input {
    output_reference: ref(0),
    output: script_output(script_address(), from_lovelace(50_000_000), offer_datum()),
  }
}

fn untokened_active_input() -> Input {
  Input {
    output_reference: ref(0),
    output: script_output(
      script_address(),
      from_lovelace(2_000_000) |> add(collateral_policy, collateral_name, 100),
      active_datum(),
    ),
  }
}

test accept_fails_without_offer_token() {
  let tx = accept_tx(good_accept_outputs())
  let tx = Transaction { ..tx, inputs: [untokened_offer_input(), ..list.drop(tx.inputs, 1)] }
  !run(offer_datum(), Accept { borrower }, tx)
}

test accept_fails_without_continuation_token() {
  let outputs = [
    script_output(
      script_address(),
      from_lovelace(2_000_000) |> add(collateral_policy, collateral_name, 100),
      active_datum(),
    ),
    wallet_output(borrower, from_lovelace(50_000_000)),
  ]
  !run(offer_datum(), Accept { borrower }, accept_tx(outputs))
}

test accept_fails_with_wrong_token_name() {
  let offer = Input {
    output_reference: ref(0),
    output: script_output(
      script_address(),
      from_lovelace(50_000_000) |> add(offer_policy, "wrong-name", 1),
      offer_datum(),
    ),
  }
  let tx = accept_tx(good_accept_outputs())
  let tx = Transaction { ..tx, inputs: [offer, ..list.drop(tx.inputs, 1)] }
  !run(offer_datum(), Accept { borrower }, tx)
}

test accept_fails_with_wrong_token_policy() {
  let offer = Input {
    output_reference: ref(0),
    output: script_output(
      script_address(),
      from_lovelace(50_000_000)
        |> add(attacker, test_terms().offer_id, 1),
      offer_datum(),
    ),
  }
  let tx = accept_tx(good_accept_outputs())
  let tx = Transaction { ..tx, inputs: [offer, ..list.drop(tx.inputs, 1)] }
  !run(offer_datum(), Accept { borrower }, tx)
}

test cancel_fails_with_token_left_in_outputs() {
  let outputs = [
    wallet_output(
      lender,
      from_lovelace(50_000_000)
        |> add(offer_policy, test_terms().offer_id, 1),
    ),
  ]
  !run(offer_datum(), CancelOffer, cancel_tx(lender, outputs))
}

test repay_fails_without_active_token() {
  let tx = repay_tx(borrower, due - 1, good_repay_outputs())
  let tx = Transaction { ..tx, inputs: [untokened_active_input(), ..list.drop(tx.inputs, 1)] }
  !run(active_datum(), Repay, tx)
}

test repay_fails_with_token_left_in_outputs() {
  let outputs = list.push(
    good_repay_outputs(),
    wallet_output(
      borrower,
      from_lovelace(2_000_000)
        |> add(offer_policy, test_terms().offer_id, 1),
    ),
  )
  !run(active_datum(), Repay, repay_tx(borrower, due - 1, outputs))
}

test claim_default_fails_without_active_token() {
  let tx = default_tx(lender, due_grace + 1)
  let tx = Transaction { ..tx, inputs: [untokened_active_input()] }
  !run(active_datum(), ClaimDefault, tx)
}

test claim_default_fails_with_token_left_in_outputs() {
  let output = wallet_output(
    lender,
    from_lovelace(2_000_000)
      |> add(collateral_policy, collateral_name, 100)
      |> add(offer_policy, test_terms().offer_id, 1),
  )
  let tx = Transaction { ..default_tx(lender, due_grace + 1), outputs: [output] }
  !run(active_datum(), ClaimDefault, tx)
}

test claim_default_fails_when_two_loans_are_spent() {
  let second = Input {
    output_reference: ref(2),
    output: script_output(
      script_address(),
      from_lovelace(2_000_000)
        |> add(collateral_policy, collateral_name, 100)
        |> add(offer_policy, "offer-2", 1),
      Active {
        terms: LoanTerms { ..test_terms(), offer_id: "offer-2" },
        borrower,
        due_at: due,
      },
    ),
  }
  let tx = default_tx(lender, due_grace + 1)
  let tx = Transaction { ..tx, inputs: list.push(tx.inputs, second) }
  !run(active_datum(), ClaimDefault, tx)
}

// ### Edge: empty asset name and split outputs

test accept_succeeds_with_empty_collateral_name() {
  let terms = LoanTerms { ..test_terms(), collateral_name: "" }
  let offer = Input {
    output_reference: ref(0),
    output: script_output(
      script_address(),
      from_lovelace(50_000_000) |> add(offer_policy, terms.offer_id, 1),
      Offer { terms },
    ),
  }
  let out = script_output(
    script_address(),
    from_lovelace(2_000_000)
      |> add(collateral_policy, "", 100)
      |> add(offer_policy, terms.offer_id, 1),
    Active { terms, borrower, due_at: due },
  )
  let tx = accept_tx([out, wallet_output(borrower, from_lovelace(50_000_000))])
  let tx = Transaction { ..tx, inputs: [offer, ..list.drop(tx.inputs, 1)] }
  run(Offer { terms }, Accept { borrower }, tx)
}

test repay_succeeds_with_split_outputs() {
  let outputs = [
    wallet_output(lender, from_lovelace(30_000_000)),
    wallet_output(lender, from_lovelace(25_000_000)),
    wallet_output(
      borrower,
      from_lovelace(2_000_000) |> add(collateral_policy, collateral_name, 60),
    ),
    wallet_output(
      borrower,
      from_lovelace(2_000_000) |> add(collateral_policy, collateral_name, 40),
    ),
  ]
  run(active_datum(), Repay, repay_tx(borrower, due - 1, outputs))
}

test repay_succeeds_with_split_fee_outputs() {
  let outputs = list.concat(
    good_repay_outputs(),
    [
      wallet_output(treasury, from_lovelace(200_000)),
      wallet_output(treasury, from_lovelace(75_000)),
    ],
  )
  run_with_fee(active_datum(), Repay, repay_tx(borrower, due - 1, outputs), 50)
}

// ### Edge: fee rounding and bounds

test repay_succeeds_with_one_bp_fee() {
  run_with_fee(
    active_datum(),
    Repay,
    repay_tx(borrower, due - 1, fee_repay_outputs(5_500)),
    1,
  )
}

test repay_fails_with_short_one_bp_fee() {
  !run_with_fee(
    active_datum(),
    Repay,
    repay_tx(borrower, due - 1, fee_repay_outputs(5_499)),
    1,
  )
}

test repay_succeeds_with_max_fee() {
  run_with_fee(
    active_datum(),
    Repay,
    repay_tx(borrower, due - 1, fee_repay_outputs(5_500_000)),
    max_fee_bps,
  )
}

test repay_fails_with_fee_above_max_on_claim() {
  !run_with_params(
    active_datum(),
    ClaimDefault,
    default_tx(lender, due_grace + 1),
    max_fee_bps + 1,
    test_grace_period,
  )
}

test cancel_fails_with_negative_fee() {
  !run_with_params(
    offer_datum(),
    CancelOffer,
    cancel_tx(lender, [wallet_output(lender, from_lovelace(50_000_000))]),
    -1,
    test_grace_period,
  )
}

// ### Edge: zero grace period and parameter bounds

test repay_succeeds_before_due_with_zero_grace() {
  run_with_params(
    active_datum(),
    Repay,
    repay_tx(borrower, due - 1, good_repay_outputs()),
    test_fee_bps,
    0,
  )
}

test repay_fails_at_due_with_zero_grace() {
  !run_with_params(
    active_datum(),
    Repay,
    repay_tx(borrower, due, good_repay_outputs()),
    test_fee_bps,
    0,
  )
}

test claim_default_fails_at_due_with_zero_grace() {
  !run_with_params(
    active_datum(),
    ClaimDefault,
    default_tx(lender, due),
    test_fee_bps,
    0,
  )
}

test claim_default_succeeds_after_due_with_zero_grace() {
  run_with_params(
    active_datum(),
    ClaimDefault,
    default_tx(lender, due + 1),
    test_fee_bps,
    0,
  )
}

test claim_default_fails_with_grace_above_max() {
  !run_with_params(
    active_datum(),
    ClaimDefault,
    default_tx(lender, due_grace + 1),
    test_fee_bps,
    max_grace_period_ms + 1,
  )
}

test cancel_fails_with_negative_grace() {
  !run_with_params(
    offer_datum(),
    CancelOffer,
    cancel_tx(lender, [wallet_output(lender, from_lovelace(50_000_000))]),
    test_fee_bps,
    -1,
  )
}
