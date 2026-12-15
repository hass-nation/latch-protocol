# Latch — pitch

**Fixed-term, collateral-backed ADA loans with transparent on-chain settlement.**

Cardano DevX Hackathon prototype. Experimental and unaudited. Not suitable for real funds.

## Problem

People who hold a Cardano native asset often need short-term ADA without selling the asset. A sale can trigger a taxable event, lose upside, or move the market. A normal lender also has to trust a custodian and a private agreement to enforce repayment and collateral.

## Solution

Latch is a non-custodial lending script. A lender publishes fixed terms and escrows ADA. A borrower accepts by locking a native asset as collateral and receives the ADA. The script enforces repayment, collateral return, and default settlement. There is no price oracle: the two parties agree on the collateral amount and the borrower judges whether it is worth the loan.

## How it works

1. **Offer:** the lender locks the principal at the Latch script with an inline datum: lender payment key hash, optional key stake credential, principal, repayment, term, collateral policy id, asset name, collateral quantity, and an offer id. The creation transaction spends a wallet seed UTxO and mints a one-shot offer token with `latch_offer.mint`; the token name is the 32-byte offer id derived from that seed reference. The mint policy checks valid terms, principal backing and the lender signature on chain. The lender signs, and the off-chain builder checks the term bounds and derives the id.
2. **Accept:** the borrower locks the agreed collateral in a new Active output and receives the principal; the offer token moves to the Active output. Accept uses a finite validity window of at most 15 minutes; the due time is the window's upper bound plus the term. Acceptance is blocked while the Contracts Library `pause_protocol` flag is set.
3. **Repay:** before the due time, or during a grace window after it (default 1 hour, up to 7 days), the borrower pays the recorded lender and any protocol fee, and recovers the collateral. Repayment stays open during the grace window. The offer token is burned when the loan closes.
4. **Default:** only after the due time plus the grace window, the lender can claim the collateral and the offer token is burned. Repayment is closed at that point.
5. **Cancel:** the lender can cancel an unaccepted offer, recover the principal and burn the offer token.

Emergency pause blocks new acceptances only. Repayment, default claims and cancellation still work while paused, so a pause cannot trap a borrower's collateral.

## Protocol fee and worked example

`fee_bps` is set when the validator is deployed: 0 to 1000 basis points (0% to 10%), default 0. The fee is charged only on repayment, on top of the lender's repayment. Default claims and cancellations pay no fee. The validator requires at least `floor(repayment * fee_bps / 10000)` lovelace. When the fee is on, the off-chain builder pays at least 1 ADA to the treasury because a separate Cardano output needs minimum ADA.

This is an arithmetic example, not a promise of return or live revenue.

| Item | Example value |
|---|---|
| Principal | 500 ADA |
| Term | 14 days |
| Repayment to lender | 520 ADA (4% spread) |
| Lender interest if repaid | 20 ADA |
| Protocol fee at 100 bps (1%) | 5.2 ADA, paid by the borrower to the treasury |
| Borrower total on repayment | 525.2 ADA |
| Small-loan fee example | 55 ADA repayment at 100 bps is 0.55 ADA, so the builder pays the 1 ADA floor |

The 500 ADA / 14-day example is a simple annualised rate of about 104% for the lender if the capital is redeployed continuously and every loan is repaid. Defaults, late payments, asset price changes and idle capital change that result. A default gives the lender the collateral, which may be worth less than the repayment.

**Profitability assumptions (explicit):**

- The lender's income is the repayment spread chosen at offer time. Latch takes no custody and pays no interest itself.
- The treasury's income is the protocol fee on successful repayments only. At 100 bps and 1,000 repaid loans of the example size, fees would be 5,200 ADA per month; this is a scenario, not a forecast, and the current default fee is 0.
- Costs are Cardano transaction fees and minimum-ADA deposits, a Blockfrost-compatible chain provider, hosting for the demo proxy, and security/audit work. Small loans pay the 1 ADA fee floor when fees are enabled.
- The MVP has no token, no user funds and no live revenue.

## Business model and go-to-market ideas

- **Lender spread:** lenders earn the agreed interest; Latch takes the optional treasury fee. No origination fee or token sale in the MVP.
- **Target users:** Cardano native-asset holders who need short-term ADA liquidity, and lenders who accept asset-price risk in exchange for a visible, fixed repayment.
- **Go-to-market ideas:** testnet demos with community asset holders, wallet and community partnerships, a read-only offer board, and education on collateral risk. Any real-fund pilot requires an independent audit and deployment record first.

## Current status (as of this document)

- Implemented: the six-parameter on-chain loan validator, the one-shot offer-token mint policy, the optional 2-of-3 Settings governance script, off-chain builders, Settings and deployment manifest tooling, CLI and preprod frontend. Earlier follow-up work is merged into `main` (PR #4); the offer-token guard, governance, deployment check, frontend safety tools, proxy rate limit and CI devnet job are in the current uncommitted working tree.
- Offline checks pass: `aiken check` 107 checks; off-chain 94 tests passed with the 2 devnet integration tests skipped; frontend type-check and production build pass.
- **No preprod or hosted deployment yet:** no script address, transaction id, Settings instance or live deployment record is published. The offer-token guard changes the validator parameters and script address, so a fresh deployment is required. `deployments/example.json` is a non-live example.
- The devnet lifecycle test is written and type-checked but has not been run in this workspace; a CI `devnet` job is added but has not run yet. Live two-wallet multisig signing is wired and type-checked but not run on a devnet.
- The live frontend path and browser interactions have not been exercised against a chain. Independent audit, broader fuzzing and formal verification have not been done.

## Risks and limitations

- **No oracle:** collateral can fall below the loan value. The lender names the collateral amount; the borrower accepts or rejects it.
- **Offer creation is guarded, with a residual limit:** a usable offer needs the one-shot `latch_offer.mint` token, whose name is derived from a spent seed UTxO; minting checks valid terms, principal backing and the lender signature. Plain ADA or a malformed datum sent to the script without the token stays locked. The token name commits only to the seed UTxO, not to the terms, so a holder can move a token to an output with different terms; the loan validator still checks terms, principal backing and token custody at spend time.
- **Emergency settings:** the default Settings instance is owned by a single payment key hash. A deployment can instead use an optional 2-of-3 governance withdrawal script with a minimum 1-hour apply delay (24 hours by default in the CLI), signed by two of three key holders. The default remains single-key; the governance script and two-wallet flow are unaudited and the two-wallet signing has not been run on a devnet. The frontend can only read a script-auth Settings instance. Settings can pause and unpause; they cannot freeze existing loans.
- **Scope:** one loan per offer, one collateral asset, exact repayment, no partial payments or extensions. Only a key stake credential is recorded for the lender. Fee, treasury, grace period and the offer policy are fixed per script address and change only with a new deployment.
- **Not production ready:** unaudited, no formal verification, no tested live recovery drill. Do not use real funds.

## Roadmap

- Prove the full lifecycle on devnet and preprod; publish script address, script hash, Settings reference, offer policy, parameters, a verified deployment manifest and transaction links.
- Run and verify the two-wallet 2-of-3 Settings governance path on devnet and preprod; consider a separate on-chain timelock if a longer delay is required (the current minimum is the Settings apply delay of 1 hour).
- Independent security review, expanded fuzzing and formal verification where useful.
- Hosted judge demo with a server-side Blockfrost proxy and rate limiting; exercise the live UI, share links, reminders and receipts with real wallets.
- Later, only after audit: partial repayments, extensions and multiple collateral assets.

## Submission placeholders

- [Team members: add names]
- [Demo video: add link]
- [Submission commit: add final SHA]
- [Eligibility: confirm kickoff registration and first-commit rule]
