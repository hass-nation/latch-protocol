# Latch protocol specification

## Goal and scope

Latch is a non-custodial, fixed-term ADA loan prototype. A lender escrows a fixed ADA amount and posts immutable terms. A borrower accepts the offer by locking the specified Cardano native asset as collateral. Before the due time, or during a grace period after it, the borrower may repay the exact ADA amount plus the protocol fee and recover the collateral. After the due time and the grace period, the lender may claim the collateral if the loan remains unpaid.

The MVP supports one loan per offer, one collateral asset per loan, exact repayment, one grace period, and a protocol fee on repayment. It has no extensions or partial payments. Loan offers are permissionless to discover and accept. This is a prototype; do not use real funds.

## Actors and assets

- **Lender:** funds an offer, receives repayment, or claims default collateral. The lender's payment key hash and optional stake credential (key hash) are recorded in the offer terms.
- **Borrower:** accepts an offer, receives loan ADA, and repays to recover collateral.
- **Treasury:** receives the protocol fee on repayment. It is a payment key hash set when the validator is parameterised.
- **Offer UTxO:** loan ADA held at the validator with immutable terms in an inline datum.
- **Active loan UTxO:** borrower collateral (plus the minimum ADA the ledger requires) held at the validator, with borrower and due time recorded. The loan ADA itself is paid out to the borrower on acceptance.
- **Collateral:** one native asset identified by policy ID and asset name, with a fixed quantity.
- **Repayment:** exact lovelace amount selected by the lender when creating the offer. The borrower also pays the protocol fee, computed from the repayment.
- **Protocol fee:** `repayment * fee_bps / 10_000` lovelace (rounded down), paid to the treasury on repayment. It is paid on top of the repayment, so the lender receives the full repayment. Default claims and cancellations pay no fee. When `fee_bps` is 0, no fee is due.
- **Grace period:** `grace_period_ms` after the due time. Repayment stays open during it. A default claim opens only after it.

The MVP intentionally has no price oracle. The lender sets collateral quantity and repayment terms; the borrower chooses whether those terms are acceptable. The interface must label collateral risk clearly.

## Datum

Use a typed datum with two states:

- `Offer`: lender payment key hash, optional lender stake credential (a key hash), loan lovelace, repayment lovelace, duration in milliseconds, collateral policy ID, collateral asset name, collateral quantity, and unique offer identifier.
- `Active`: the same terms plus the accepting borrower's payment key hash and the due timestamp.

The active datum is derived from the consumed offer datum and the borrower who signs the accept transaction. The offer identifier and all terms must remain unchanged across the state transition. Acceptance cannot change the lender's recorded stake credential either.

## Validator parameters

`latch.spend` is parameterised by:

1. `settings_policy` and `settings_token_name`: identify the Contracts Library Settings NFT that gates new acceptances.
2. `treasury`: payment key hash that receives the protocol fee on repayment.
3. `fee_bps`: protocol fee in basis points, from 0 to 1000 (0% to 10%).
4. `grace_period_ms`: grace window in milliseconds, from 0 to 604,800,000 (7 days).

Every spend also checks that `fee_bps` and `grace_period_ms` are inside those ranges, so a script deployed with out-of-range parameters rejects every spend.

The builder and frontend default to `fee_bps = 0` and `grace_period_ms = 3_600_000` (one hour). A deployment may pick other values before the script is published; the two sides must agree, because the script address depends on every parameter. Test and devnet runs may use a short grace period.

Because every Cardano output needs a minimum amount of ADA, the off-chain builder pays the larger of the basis-point fee and 1 ADA (1,000,000 lovelace) to the treasury when `fee_bps > 0`. The validator requires at least the basis-point amount. Small loans therefore pay a flat minimum fee of 1 ADA when the fee is enabled.

## Redeemers and rules

### Create offer

An offer is created by sending ADA to the script address with an inline `Offer` datum. There is no on-chain creation validator: `latch.ak` only has a `spend` handler, so it cannot inspect the transaction that creates an output. The off-chain builder requires the lender's signature, records the lender's payment key hash and optional stake credential from the wallet, and rejects terms outside the MVP bounds. At spend time the validator checks the same bounds and requires the offer output to hold at least `principal` lovelace. An offer with invalid terms, one holding less than `principal` lovelace, or one with an unspendable lender credential can be neither accepted nor cancelled, so its funds stay locked. A per-offer one-shot (thread) token minted on creation could enforce creation on chain in a future version; the MVP has none.

### Accept

The borrower signs and supplies at least the collateral quantity in the Offer datum. The transaction consumes one Offer UTxO and creates one Active UTxO at the same address (same payment and stake credential) with the same offer identifier and terms, the borrower credential recorded, and the required collateral present. The loan lovelace is paid to the borrower. Exactly one output at the validator may carry a Latch datum for that offer identifier, and it must be that Active UTxO. The loan terms cannot be changed during acceptance.

The transaction's validity interval must have finite lower and upper bounds, `accept_from` and `accept_until`, and the window `accept_until - accept_from` must be at most 900,000 ms (15 minutes). The loan's due time is `accept_until + duration_ms`. The window cap anchors the due time near the real acceptance time: without it, a borrower could set a far-future upper bound and push the due time arbitrarily far ahead while keeping the same nominal term.

Acceptance is rejected while the Contracts Library Settings `pause_protocol` flag is set. Repayment, default claims and cancellation are not affected by the pause.

### Repay

The borrower signs when the transaction's whole validity interval lies strictly before `due_at + grace_period_ms`. The transaction consumes the Active UTxO and:

- pays at least the exact repayment lovelace amount to outputs whose payment credential is the lender's payment key hash; when the terms record a lender stake credential, those outputs must also carry that same stake credential (inline verification key). When the terms record no stake credential, only the payment credential is checked;
- pays at least `repayment * fee_bps / 10_000` lovelace (rounded down) to outputs whose payment credential is the treasury key hash;
- returns at least the collateral quantity to the borrower's payment credential;
- leaves no Active continuation for that offer identifier.

Extra ADA used for fees is not part of repayment. Repayment is on time before the due time and stays open during the grace period. It is rejected at or after `due_at + grace_period_ms`. Default claims and cancellations are not affected by the pause.

### Default claim

After the grace period, the lender signs. The transaction's whole validity interval must lie strictly after `due_at + grace_period_ms`. The transaction consumes the Active UTxO and pays the specified collateral quantity to the lender's payment credential. No Active continuation for that offer identifier may remain. Default pays no protocol fee. The pause does not block a default claim.

### Cancel offer

The lender signs and may consume only an Offer UTxO, receiving at least the loan lovelace back. No output at the validator may carry a Latch datum for that offer identifier. Active loans cannot be cancelled. The pause does not block cancellation.

## Time checks

Time checks use the transaction validity interval, not a timestamp supplied by the redeemer.

- **Accept** requires a finite lower bound and a finite upper bound, and rejects a window wider than 15 minutes. It establishes `due_at` as the upper bound plus the fixed duration.
- **Repay** requires the upper bound to be strictly before `due_at + grace_period_ms`. A validity interval with no finite upper bound is rejected.
- **Default claim** requires the lower bound to be strictly after `due_at + grace_period_ms`. A validity interval with no finite lower bound is rejected.

## Invariants

1. **Terms are immutable:** accepted loan terms equal the consumed offer terms, including the optional lender stake credential.
2. **Collateral is accounted for:** an active loan contains the required collateral quantity; only the borrower can recover it by repayment, or the lender can receive it after default.
3. **Loan principal is paid once:** acceptance pays the loan amount to the borrower; the offer UTxO cannot be accepted more than once.
4. **Repayment is exact, authorized, and includes the fee:** only the recorded borrower can repay; repayment goes to the recorded lender credential (payment key, and stake credential when set); the treasury receives at least the basis-point fee; the borrower recovers the collateral; repayment is not accepted at or after the end of the grace period.
5. **Default is time-gated:** only the lender can claim collateral, and only strictly after the due time plus the grace period. A default claim pays no fee.
6. **No ambiguous continuation:** each offer/active transition produces at most one continuation for the same offer identifier.
7. **No hidden price assumption:** collateral quantity and repayment terms are explicit in the datum; the contract does not infer market prices.
8. **The term starts near acceptance:** acceptance uses a finite validity window of at most 15 minutes, so a borrower cannot extend the loan term by choosing a distant upper bound.
9. **Parameters are bounded:** `fee_bps` is between 0 and 1000 basis points, and `grace_period_ms` is between 0 and 7 days; out-of-range parameters make every spend fail.

## Off-chain transactions

`off-chain/src/latch.ts` builds each transaction. These are choices the builders make within what the validator allows:

- **Due time:** Accept sets a finite validity window from the current slot to the start of the slot about 10 minutes ahead by default (a caller can pass a shorter `ttlMs`, up to the 15-minute cap). It writes `due_at` as the upper bound plus the duration, which is the value the validator recomputes.
- **Repay window:** Repay's upper bound is the earlier of 10 minutes from now and 1 ms before `due_at + grace_period_ms`. The builder refuses once no whole slot is left before the grace deadline.
- **Default claim:** the lower bound is `due_at + grace_period_ms + 1` ms, so the validator sees a lower bound strictly after the grace deadline.
- **Lender payout address:** Repay pays the lender at a base address with the payment key hash and the recorded stake credential when the terms carry one; otherwise it pays the enterprise address for that key (no stake credential). The off-chain builder records the stake credential from the lender wallet's change address when it has a key stake credential.
- **Protocol fee:** when `feeBps > 0`, Repay adds a treasury output of `max(repayment * feeBps / 10_000, 1 ADA)` lovelace. When `feeBps` is 0, no treasury output is added.
- **Offer id:** 16 random bytes unless the caller supplies one.
- **Before building:** each builder checks state, signer, timing, funding, parameters and the pause flag, and stops with a named error instead of submitting a transaction the validator would reject.
- **Term checks:** `validateTerms` mirrors the validator's term bounds for early errors. It does not replace the on-chain checks, and listings must tolerate malformed offers posted directly to the script.

## Double satisfaction

Each Latch transaction may spend exactly one UTxO locked by the Latch script. The check counts inputs by the script's payment credential, so the same script under a different stake credential still counts. This stops one repayment, payout or collateral output from satisfying two loans at once.

## Threat model and limits

The MVP protects against unauthorized transitions, changed terms, wrong collateral, early liquidation, a borrower moving the due time beyond the acceptance window, and a repayment that skips a non-zero protocol fee.

It does not protect users from market volatility, inadequate collateral ratios, illiquid assets, wallet compromise, validator bugs, chain congestion near deadlines (the grace period adds time, but a transaction delayed beyond it still misses repayment), or malicious counterparties choosing unfavorable terms.

Offer creation is not validated on chain. Anyone can send ADA to the script address with a malformed datum or invalid terms; such funds cannot be spent and stay locked. Offers are identified only by the `offer_id` in their datum; there is no thread token that makes an identifier unique.

The fee is collected only on repayment, not on default claims or cancellations, and it is paid by the borrower on top of the lender's repayment. Because Cardano outputs need a minimum amount of ADA, enabling the fee makes the builder charge at least 1 ADA on small loans. The grace period and fee are fixed for every loan of a given script address and can be changed only by deploying a new parameterised script (a new address).

No oracle means collateral may become insufficient in value; this is an explicit design trade-off, not a guarantee of solvency.

Before any real-fund deployment, the validator requires independent review, comprehensive negative tests, test-network validation, and a documented upgrade and recovery plan.
