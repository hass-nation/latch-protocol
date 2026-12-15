use aiken/cbor
use aiken/collection/dict
use aiken/collection/list
use aiken/crypto.{blake2b_256}
use aiken/primitive/bytearray
use cardano/address
use cardano/assets.{
  AssetName, PolicyId, add, from_asset, from_lovelace, lovelace_of, quantity_of,
  tokens,
}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, placeholder,
}
use helpers.{mock_input, mock_output_reference}
use latch_types.{Active, LoanDatum, LoanTerms, Offer, max_duration_ms}

/// Redeemer for the offer-token minting policy.
pub type OfferAction {
  Create
  Burn
}

/// Unique token name for an offer, derived from a spent UTxO reference.
/// Spending that UTxO happens at most once, so one token name cannot be
/// minted twice.
pub fn offer_token_name(ref: OutputReference) -> AssetName {
  blake2b_256(cbor.serialise(ref))
}

fn offer_output_terms(output: Output) -> Option<LoanTerms> {
  when output.datum is {
    InlineDatum(data) ->
      if data is loan: LoanDatum {
        when loan is {
          Offer { terms } -> Some(terms)
          _ -> None
        }
      } else {
        None
      }
    _ -> None
  }
}

fn valid_offer_terms(
  terms: LoanTerms,
  asset_name: AssetName,
  policy_id: PolicyId,
  output: Output,
  tx: Transaction,
) -> Bool {
  and {
    terms.offer_id == asset_name,
    terms.principal > 0,
    terms.repayment >= terms.principal,
    terms.duration_ms > 0,
    terms.duration_ms <= max_duration_ms,
    terms.collateral_quantity > 0,
    // The offer token itself cannot be offered as collateral: that would
    // make the token quantity ambiguous.
    terms.collateral_policy != policy_id,
    bytearray.length(terms.lender) == 28,
    bytearray.length(terms.collateral_policy) == 28,
    bytearray.length(terms.collateral_name) <= 32,
    when terms.lender_stake is {
      Some(stake) -> bytearray.length(stake) == 28
      None -> True
    },
    lovelace_of(output.value) >= terms.principal,
    list.has(tx.extra_signatories, terms.lender),
  }
}

/// Offer creation guard. Mints one unique thread token per offer, bound to a
/// spent seed UTxO reference and to an output whose inline Offer datum has
/// valid terms and at least the promised principal. The spender requires the
/// token on every live Offer/Active UTxO, so an offer without one cannot enter
/// or leave the protocol state. Closing a loan or cancelling an offer burns it.
validator latch_offer {
  mint(rdmr: OfferAction, policy_id: PolicyId, tx: Transaction) {
    expect [Pair(asset_name, amount)] =
      tx.mint
        |> tokens(policy_id)
        |> dict.to_pairs()
    when rdmr is {
      Create ->
        and {
          amount == 1,
          bytearray.length(asset_name) == 32,
          list.any(
            tx.inputs,
            fn(input) { offer_token_name(input.output_reference) == asset_name },
          ),
          {
            let holders =
              list.filter(
                tx.outputs,
                fn(output) {
                  quantity_of(output.value, policy_id, asset_name) > 0
                },
              )
            expect [holder] = holders
            and {
              quantity_of(holder.value, policy_id, asset_name) == 1,
              when offer_output_terms(holder) is {
                Some(terms) -> valid_offer_terms(terms, asset_name, policy_id, holder, tx)
                None -> False
              },
            }
          },
        }
      Burn -> and {
          amount == -1,
          bytearray.length(asset_name) == 32,
        }
    }
  }

  else(_) {
    fail
  }
}

// ## Tests
//
// Fixtures mirror the Latch validator tests: a 50 ADA loan with 55 ADA
// repayment over one day and 100 collateral units. The seed output reference
// is the first input of the creation transaction; the minted token name is its
// hash.

const lender = #"01010101010101010101010101010101010101010101010101010101"
const borrower = #"02020202020202020202020202020202020202020202020202020202"
const offer_policy = #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
const collateral_policy = #"cccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
const collateral_name = "TOKEN"

fn seed_ref() -> OutputReference {
  OutputReference {
    transaction_id: #"00000000000000000000000000000000000000000000000000000000000000aa",
    output_index: 0,
  }
}

fn test_terms() -> LoanTerms {
  LoanTerms {
    offer_id: offer_token_name(seed_ref()),
    lender,
    lender_stake: None,
    principal: 50_000_000,
    repayment: 55_000_000,
    duration_ms: 86_400_000,
    collateral_policy,
    collateral_name,
    collateral_quantity: 100,
  }
}

fn latch_script_address() -> address.Address {
  address.from_script(#"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
}

fn offer_output(terms: LoanTerms, quantity: Int) -> Output {
  Output {
    address: latch_script_address(),
    value: from_lovelace(quantity)
      |> add(offer_policy, offer_token_name(seed_ref()), 1),
    datum: InlineDatum(Offer { terms }),
    reference_script: None,
  }
}

fn create_tx(outputs: List<Output>, extra_signers: List<ByteArray>) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [mock_input(seed_ref())],
    outputs,
    mint: from_asset(offer_policy, offer_token_name(seed_ref()), 1),
    extra_signatories: extra_signers,
  }
}

fn good_create_outputs() -> List<Output> {
  [offer_output(test_terms(), 50_000_000)]
}

test create_succeeds() {
  let tx = create_tx(good_create_outputs(), [lender])
  latch_offer.mint(Create, offer_policy, tx)
}

test create_fails_with_wrong_mint_amount() fail {
  let tx = Transaction {
    ..create_tx(good_create_outputs(), [lender]),
    mint: from_asset(offer_policy, offer_token_name(seed_ref()), 2),
  }
  latch_offer.mint(Create, offer_policy, tx)
}

test create_fails_without_seed_input() fail {
  let tx = Transaction {
    ..create_tx(good_create_outputs(), [lender]),
    inputs: [mock_input(mock_output_reference(1))],
  }
  latch_offer.mint(Create, offer_policy, tx)
}

test create_fails_with_wrong_token_name() fail {
  let tx = Transaction {
    ..create_tx(good_create_outputs(), [lender]),
    mint: from_asset(offer_policy, "not-the-seed-hash", 1),
  }
  latch_offer.mint(Create, offer_policy, tx)
}

test create_fails_without_lender_signature() fail {
  let tx = create_tx(good_create_outputs(), [borrower])
  latch_offer.mint(Create, offer_policy, tx)
}

test create_fails_when_underfunded() fail {
  let terms = test_terms()
  let tx = create_tx([offer_output(terms, 49_999_999)], [lender])
  latch_offer.mint(Create, offer_policy, tx)
}

test create_fails_with_invalid_terms() fail {
  let terms = LoanTerms { ..test_terms(), duration_ms: max_duration_ms + 1 }
  let tx = create_tx([offer_output(terms, 50_000_000)], [lender])
  latch_offer.mint(Create, offer_policy, tx)
}

test create_fails_with_repayment_below_principal() fail {
  let terms = LoanTerms { ..test_terms(), repayment: 49_000_000 }
  let tx = create_tx([offer_output(terms, 50_000_000)], [lender])
  latch_offer.mint(Create, offer_policy, tx)
}

test create_fails_when_offer_id_differs_from_token_name() fail {
  let terms = LoanTerms { ..test_terms(), offer_id: "some-other-id" }
  let tx = create_tx([offer_output(terms, 50_000_000)], [lender])
  latch_offer.mint(Create, offer_policy, tx)
}

test create_fails_without_offer_output() fail {
  let tx = create_tx([], [lender])
  latch_offer.mint(Create, offer_policy, tx)
}

test create_fails_with_wrong_datum() fail {
  let terms = test_terms()
  let output = Output {
    address: latch_script_address(),
    value: from_lovelace(50_000_000),
    datum: InlineDatum(Active { terms, borrower, due_at: 0 }),
    reference_script: None,
  }
  let tx = create_tx([output], [lender])
  latch_offer.mint(Create, offer_policy, tx)
}

test burn_succeeds() {
  let tx = Transaction {
    ..placeholder,
    mint: from_asset(offer_policy, offer_token_name(seed_ref()), -1),
  }
  latch_offer.mint(Burn, offer_policy, tx)
}

test burn_fails_with_wrong_amount() fail {
  let tx = Transaction {
    ..placeholder,
    mint: from_asset(offer_policy, offer_token_name(seed_ref()), -2),
  }
  latch_offer.mint(Burn, offer_policy, tx)
}

test burn_fails_with_short_token_name() fail {
  let tx = Transaction {
    ..placeholder,
    mint: from_asset(offer_policy, "short", -1),
  }
  latch_offer.mint(Burn, offer_policy, tx)
}
