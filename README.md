# Latch

**Fixed-term, collateral-backed ADA loans with transparent on-chain settlement.**

Latch lets a lender publish a loan offer with an ADA amount, repayment amount, duration, and collateral asset. A borrower accepts by locking the required collateral. The borrower can repay before expiry to reclaim it; after expiry, the lender can claim collateral only if the loan remains unpaid.

This repository is the public submission for the **Cardano DevX Hackathon**. It was bootstrapped with `cardano-init` using the Contracts Library template. The protocol is an experimental hackathon prototype, not audited or suitable for real funds.

## Why Latch

Small Cardano users often need short-term liquidity without selling a long-term asset. Latch makes the key terms and settlement conditions visible on-chain: amount borrowed, amount due, deadline, borrower, lender, and collateral. No price oracle is needed for the core flow: lenders choose their own collateral requirements and borrowers choose whether to accept.

## MVP

1. **Create offer:** lender escrows ADA and publishes fixed terms.
2. **Accept offer:** borrower locks the specified collateral and receives the loan.
3. **Repay:** borrower pays the exact repayment amount before the deadline and unlocks collateral.
4. **Claim default:** after the deadline, lender can claim the locked collateral for an unpaid loan.
5. **Safety checks:** validators enforce state transitions, signatures, amounts, asset identity, and validity intervals.

The design aims to keep funds in script UTxOs and make each transition auditable. The implementation and specification will be updated together as the MVP is built.

## Repository layout

- `on-chain/` — Aiken validators
- `off-chain/` — MeshJS transaction construction and app logic
- `devnet/` — Yaci DevKit integration environment
- `blueprint/` — generated CIP-57 validator blueprint
- `spec/` — protocol design and invariants

## Getting started

Prerequisites: `just`, Aiken, Node.js, and the Yaci DevKit tooling used by the generated project.

```bash
just build
just test
```

For local integration flows, see `devnet/README.md`. Public-network configuration belongs in a local `.env`; never commit seed phrases, signing keys, or API credentials. A safe template is provided in `off-chain/.env.example`.

## Hackathon checklist

- [ ] Replace the generated gift-card example with Latch validators and transactions.
- [ ] Add validator unit tests for every valid and invalid transition.
- [ ] Run a complete offer → accept → repay flow on a Cardano test network.
- [ ] Publish validator addresses and policy IDs with reproducible build instructions.
- [ ] Record a short end-to-end demo.

## Status

The repository has just been scaffolded. The README describes the intended MVP; it does not claim that the loan flows are implemented yet.
