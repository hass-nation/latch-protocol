# Latch

**Fixed-term, collateral-backed ADA loans with transparent on-chain settlement.**

Latch lets a lender publish a fixed ADA loan offer. A borrower accepts by locking a specified Cardano native asset as collateral. Repayment returns collateral before the deadline; after expiry, the lender can claim it if the loan remains unpaid.

This is a Cardano DevX Hackathon prototype built from a `cardano-init` scaffold and the Contracts Library example. It is experimental, unaudited, and not suitable for real funds.

## Why Latch

Users can access short-term ADA liquidity without selling a long-term asset. Lender-set collateral and repayment terms are visible on-chain, and acceptance is voluntary. The MVP does not rely on a price oracle: this reduces dependencies but means collateral value can fall below the loan value. The UI must make this risk explicit.

## Protocol flow

1. **Offer:** a lender escrows principal at the loan validator with immutable terms.
2. **Accept:** the borrower signs, supplies the specified collateral, and receives principal. The validator records the borrower and due time in an Active continuation.
3. **Repay:** before the due time, the borrower pays the stated amount to the lender and receives collateral back.
4. **Default:** after the due time, the lender can claim the collateral.
5. **Cancel:** the lender can reclaim an unaccepted offer.

Emergency pause from Contracts Library blocks new acceptances while leaving repayment and default settlement available. See [the protocol specification](spec/latch.md).

## Current implementation status

- An Aiken spending validator for Offer and Active states is in `on-chain/validators/latch.ak`.
- It checks lender/borrower signatures, loan terms, collateral quantities, a single Latch input per transaction, the time boundary, and the Contracts Library pause setting on acceptance.
- `aiken check` runs 38 Latch validator tests covering every transition and the main failure cases (wrong signer, short payment or collateral, changed terms, early default, late repayment, pause, missing or duplicate continuations, and two loans in one transaction).
- GitHub Actions runs `aiken check` and `aiken build`; check the Actions tab for the current result.
- MeshJS transaction builders for offer, accept, repay, default claim and cancel are in `off-chain/src/latch.ts`, with CLI commands (`just -f off-chain/Justfile --list`). Offline tests build each transaction and run the compiled validator over it. They have not yet been run against a live devnet or testnet.
- The generated gift-card example and its CLI commands are still present as scaffold code. There is no web app yet.
- No test-network deployment, script address, policy ID, or end-to-end demo is claimed yet.

## Repository layout

- `on-chain/` — Aiken validator source and generated blueprint
- `off-chain/` — MeshJS Latch transaction builders and CLI (plus the generated gift-card example)
- `devnet/` — Yaci DevKit integration environment
- `spec/latch.md` — protocol states, transitions, limits, and invariants

## Build

Prerequisites: Aiken 1.1.24, Node.js 22, and `just`.

```bash
cd on-chain
aiken check
aiken build
```

The GitHub Actions workflow runs the same on-chain checks for pushes to `main` and pull requests.

## Hackathon checklist

- [x] Select a distinct Cardano-native project concept and document its threat model.
- [x] Add the first Latch state validator and continuous Aiken checks.
- [x] Compile and resolve all validator diagnostics.
- [x] Add adversarial tests for all transitions and invalid states.
- [x] Implement off-chain offer, accept, repay, default, and cancel transactions (offline-tested; devnet run pending).
- [ ] Run the full flow on testnet and publish script details.
- [ ] Record a short end-to-end demo.

## Safety

Latch is a research prototype, not financial advice or a production lending protocol. It has no oracle, partial repayments, liquidation auctions, credit scoring, or audited security review. Do not use real funds.
