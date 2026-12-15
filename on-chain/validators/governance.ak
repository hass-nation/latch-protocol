use aiken/collection/list
use aiken/crypto.{VerificationKeyHash}
use cardano/address.{Credential, VerificationKey}
use cardano/transaction.{Transaction, placeholder}

/// Withdrawal validator for Settings governance: 2-of-3 multisig.
///
/// The contracts-library authorization interface treats a script credential as
/// satisfied when the script is invoked as a zero-amount withdrawal. That
/// withdrawal must carry the signatures (as required signers) of at least two
/// of the three configured key hashes.
validator governance(
  key_a: VerificationKeyHash,
  key_b: VerificationKeyHash,
  key_c: VerificationKeyHash,
) {
  withdraw(_redeemer: Data, _self: Credential, tx: Transaction) {
    list.count(
      [key_a, key_b, key_c],
      fn(key) { list.has(tx.extra_signatories, key) },
    ) >= 2
  }

  else(_) {
    fail
  }
}

// ------------------------------- Tests ---------------------------------------

const key_a = #"0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a"

const key_b = #"0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b"

const key_c = #"0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c"

const outsider = #"0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d"

fn tx_signed(signers: List<VerificationKeyHash>) -> Transaction {
  Transaction { ..placeholder, extra_signatories: signers }
}

fn run(tx: Transaction) -> Bool {
  governance.withdraw(key_a, key_b, key_c, "", VerificationKey(key_a), tx)
}

test governance_succeeds_with_pair_a_b() {
  run(tx_signed([key_a, key_b]))
}

test governance_succeeds_with_pair_a_c() {
  run(tx_signed([key_a, key_c]))
}

test governance_succeeds_with_pair_b_c() {
  run(tx_signed([key_b, key_c]))
}

test governance_succeeds_with_all_three() {
  run(tx_signed([key_a, key_b, key_c]))
}

test governance_fails_with_one_signer() {
  !run(tx_signed([key_a]))
}

test governance_fails_with_no_signers() {
  !run(tx_signed([]))
}

test governance_fails_with_outsider_and_one_key() {
  !run(tx_signed([key_a, outsider]))
}

test governance_fails_with_outsider_only() {
  !run(tx_signed([outsider]))
}
