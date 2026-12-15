# Protocol specification

The human-readable design source for Latch. Keep this document aligned with the Aiken validators and off-chain transaction builders as implementation proceeds.

## Protocol

- [Latch fixed-term ADA loans](latch.md): offer token creation, collateralized acceptance, repayment, default claim, cancellation, optional Settings governance, and safety invariants.

## Scaffold note

`on-chain/validators/giftcard.ak` is the untouched cardano-init worked example, kept as a Settings-binding test harness and demo. It is scaffolding, not part of the Latch protocol or its script address.
