# Latch protocol specification

## Goal and scope

Latch is a non-custodial, fixed-term ADA loan prototype. A lender escrows a fixed ADA amount and posts immutable terms. A borrower accepts the offer by locking the specified Cardano native asset as collateral. Before the due time, the borrower may repay the exact ADA amount and recover collateral. After the due time, the lender may claim collateral if the loan remains unpaid.

The MVP supports one loan per offer, one collateral asset per loan, exact repayment, and no extensions or partial payments. Loan offers are permissionless to discover and accept. This is a prototype; do not use real funds.

## Actors and assets

- **Lender:** funds an offer, receives repayment, or claims default collateral.
- **Borrower:** accepts an offer, receives loan ADA, and repays to recover collateral.
- **Offer UTxO:** loan ADA held at the validator with immutable terms in an inline datum.
- **Active loan UTxO:** borrower collateral (plus the minimum ADA the ledger requires) held at the validator, with borrower and due time recorded. The loan ADA itself is paid out to the borrower on acceptance.
- **Collateral:** one native asset identified by policy ID and asset name, with a fixed quantity.
- **Repayment:** exact lovelace amount selected by the lender when creating the offer.

The MVP intentionally has no price oracle. The lender sets collateral quantity and repayment terms; the borrower chooses whether those terms are acceptable. The interface must label collateral risk clearly.

## Datum

Use a typed datum with two states:

- `Offer`: lender payment key hash, loan lovelace, repayment lovelace, duration in milliseconds, collateral policy ID, collateral asset name, collateral quantity, and unique offer identifier.
- `Active`: the same terms plus the accepting borrower's payment key hash and the accepted-at/due timestamps.

The active datum is derived from the consumed offer datum and the borrower who signs the accept transaction. The offer identifier must remain unchanged across the state transition.

## Redeemers and rules

### Create offer

The lender locks at least the configured loan lovelace at the validator and supplies a valid Offer datum. Require a lender signature on the creation transaction. Reject zero or negative loan/repayment/collateral quantities and durations outside the configured MVP bounds. The offer datum's loan amount must be backed by lovelace at the script output.

### Accept

The borrower signs and supplies at least the collateral quantity in the Offer datum. The transaction consumes one Offer UTxO and creates one Active UTxO at the same address (same payment and stake credential) with the same offer identifier and terms, the borrower credential recorded, and the required collateral present. The loan lovelace is paid to the borrower. Exactly one output at the validator may carry a Latch datum for that offer identifier, and it must be that Active UTxO. The loan terms cannot be changed during acceptance. Acceptance is rejected while the Contracts Library Settings `pause_protocol` flag is set; repayment, default claims and cancellation are not affected by the pause.

### Repay

The borrower signs before the due time. The transaction consumes the Active UTxO, pays at least the exact repayment lovelace amount to the lender's payment credential, and returns at least the collateral quantity to the borrower's payment credential. No active continuation for that offer identifier may remain. Extra ADA used for fees is not part of repayment.

### Default claim

The lender signs after the due time. The transaction consumes the Active UTxO and pays the specified collateral quantity to the lender's payment credential. No repayment path is accepted after the deadline and no active continuation for that offer identifier may remain.

### Cancel offer

The lender signs and may consume only an Offer UTxO, receiving at least the loan lovelace back. No output at the validator may carry a Latch datum for that offer identifier. Active loans cannot be cancelled.

Time checks use the transaction validity interval, not a timestamp supplied by the redeemer. Accept must establish a due time from the interval upper bound plus the fixed duration. Repay must have an upper bound no later than due time; default claim must have a lower bound strictly later than due time. Validators must reject unbounded or ambiguous intervals where the relevant bound is absent.

## Invariants

1. **Terms are immutable:** accepted loan terms equal the consumed offer terms.
2. **Collateral is accounted for:** an active loan contains the required collateral quantity; only the borrower can recover it by repayment, or the lender can receive it after default.
3. **Loan principal is paid once:** acceptance pays the loan amount to the borrower; the offer UTxO cannot be accepted more than once.
4. **Repayment is exact and authorized:** only the recorded borrower can repay, and the lender receives at least the stated repayment amount.
5. **Default is time-gated:** only the lender can claim collateral after the recorded due time.
6. **No ambiguous continuation:** each offer/active transition produces at most one continuation for the same offer identifier.
7. **No hidden price assumption:** collateral quantity and repayment terms are explicit in the datum; the contract does not infer market prices.

## Off-chain transactions

`off-chain/src/latch.ts` builds each transaction. These are choices the builders make within what the validator allows:

- **Due time:** Accept sets the transaction's upper validity bound to the start of a slot, about 10 minutes ahead by default. It writes `due_at` as that bound plus the duration, which is the value the validator recomputes.
- **Repay window:** Repay's upper bound is the earlier of 10 minutes from now and the due time. The builder refuses once no whole slot is left before the due time.
- **Default claim:** the lower bound is `due_at + 1` ms, so the validator sees a lower bound strictly after the due time.
- **Lender payout address:** the datum records only the lender's payment key hash, so Repay pays the lender at the enterprise address for that key (no stake credential). The funds are the lender's, but they are not delegated until moved.
- **Offer id:** 16 random bytes unless the caller supplies one.
- **Before building:** each builder checks state, signer, timing, funding and the pause flag, and stops with a named error instead of submitting a transaction the validator would reject.

## Double satisfaction

Each Latch transaction may spend exactly one UTxO locked by the Latch script. The check counts inputs by the script's payment credential, so the same script under a different stake credential still counts. This stops one repayment, payout or collateral output from satisfying two loans at once.

## Threat model and limits

The MVP protects against unauthorized transitions, changed terms, wrong collateral, and early liquidation. It does not protect users from market volatility, inadequate collateral ratios, illiquid assets, wallet compromise, validator bugs, chain congestion near deadlines, or malicious counterparties choosing unfavorable terms. No oracle means collateral may become insufficient in value; this is an explicit design trade-off, not a guarantee of solvency.

Before any real-fund deployment, the validator requires independent review, comprehensive negative tests, test-network validation, and a documented upgrade and recovery plan.