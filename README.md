# Latch

**Fixed-term, collateral-backed ADA loans with transparent on-chain settlement.**

Latch lets a lender publish a fixed ADA loan offer. A borrower accepts by locking a specified Cardano native asset as collateral. Repayment returns the collateral before the deadline; after expiry, the lender can claim it if the loan remains unpaid.

This is a Cardano DevX Hackathon prototype built from a `cardano-init` scaffold and the Contracts Library example. It is experimental, unaudited, and not suitable for real funds.

## Why Latch

Users can access short-term ADA liquidity without selling a long-term asset. Lender-set collateral and repayment terms are visible on-chain, and acceptance is voluntary. The MVP does not rely on a price oracle: this reduces dependencies but means collateral value can fall below the loan value. The UI makes this risk explicit.

## Protocol flow

1. **Offer:** a lender escrows principal at the loan validator with immutable terms.
2. **Accept:** the borrower signs, supplies the specified collateral, and receives principal. The validator records the borrower and due time in an Active continuation.
3. **Repay:** before the due time, the borrower pays the stated amount to the lender and receives collateral back.
4. **Default:** after the due time, the lender can claim the collateral.
5. **Cancel:** the lender can reclaim an unaccepted offer.

Emergency pause from Contracts Library blocks new acceptances while leaving repayment and default settlement available. See [the protocol specification](spec/latch.md).

## Current implementation status

| Area | State |
|---|---|
| On-chain validator (`on-chain/validators/latch.ak`) | Compiles and passes `aiken check`. Tests cover accept, cancel, repay and default, each with its failure cases. |
| Off-chain builders (`off-chain/src/latch.ts`) | Offer, accept, repay, claim, cancel, plus the `loans` CLI. Browser-safe: they take a CIP-30 wallet as the payer. |
| Frontend (`frontend/`) | Offer market, active loans, create/accept/repay/claim/cancel, pause status, sample mode. Checked by type-check and production build. |
| Preprod deployment | **None yet.** No script address, transaction ID or Settings instance is published. |
| End-to-end test-network run | **Not run here.** The devnet test needs Yaci DevKit; the frontend's live path needs a funded preprod wallet. |

Do not read this as a tested deployment. Sample rows on the frontend are labelled and are never presented as chain data.

## Repository layout

- `on-chain/` — Aiken validator, tests and generated blueprint
- `off-chain/` — MeshJS builders, CLI, Settings bindings and offline tests
- `frontend/` — React + Vite demo for preprod
- `devnet/` — Yaci DevKit integration environment
- `spec/latch.md` — protocol states, transitions, limits and invariants
- `blueprint/plutus.json` — build artifact produced by the on-chain build (not committed)

## Build

Prerequisites: Aiken 1.1.24, Node.js 22 or newer, and `just`.

```bash
just build    # blueprint → off-chain package → frontend bundle
just test     # on-chain tests, off-chain tests, frontend type-check, devnet test
```

`just test` runs the devnet integration test, which skips itself and passes when Yaci DevKit is not installed. GitHub Actions runs the on-chain, off-chain and frontend jobs.

## Run the demo

```bash
just frontend     # builds, then serves http://localhost:5173
```

`just frontend` builds the blueprint and the off-chain package first, because the frontend imports the builders from it. That is also the one deliberate exception to the AGENTS.md rule against aggregating a long-running task: Gate D asks for a single documented command. A clean checkout cannot build `frontend/` on its own, because it consumes the blueprint and the off-chain package; `just build` produces both. To serve it without rebuilding:

```bash
just -f frontend/Justfile dev
```

### Configuration

The frontend reads only `VITE_*` variables, from `frontend/.env.local` (gitignored):

```bash
cp frontend/.env.example frontend/.env.local
```

| Variable | Meaning |
|---|---|
| `VITE_BLOCKFROST_PROJECT_ID` | Blockfrost project id for preprod. Without it the app runs in **sample mode**. |
| `VITE_NETWORK` | `preprod` (default) or `preview`. |
| `VITE_SETTINGS_SEED_TXHASH` | Seed transaction hash of the Settings instance. |
| `VITE_SETTINGS_SEED_INDEX` | Index of the seed output (default `0`). |
| `VITE_SETTINGS_AUTH_KEY_HASH` | Payment key hash allowed to change Settings. |
| `VITE_SETTINGS_APPLY_DELAY` | Settings apply delay in milliseconds. |

The Settings values are the fields of `off-chain/settings.json`, written by:

```bash
just -f off-chain/Justfile settings-init
```

A browser bundle exposes its `VITE_*` values to anyone who loads the page, so use a throwaway Blockfrost project. The wallet signs every transaction; no seed phrase is ever part of this app.

### Sample mode

With no `VITE_BLOCKFROST_PROJECT_ID`, the app shows four clearly labelled sample loans, disables every transaction, and shows no script address. It never presents sample rows as on-chain transactions. This is the mode the frontend can be reviewed in without a preprod deployment.

### Demo script

1. Connect a CIP-30 wallet on preprod. The header shows the network and the pause status.
2. As lender, post an offer: principal, repayment, term, collateral policy id and asset name.
3. Switch to a second wallet (or a second browser profile) and accept the offer. The borrower locks collateral and receives the principal.
4. Repay from the borrower's wallet before the due time; the collateral returns.
5. Alternatively, wait until the due time and claim the collateral from the lender's wallet.

Each step builds the transaction with Mesh's local evaluator, so a script failure appears before the wallet signs, and each builder reports a named error code (`PROTOCOL_PAUSED`, `NOT_DUE`, `PAST_DUE`, `WRONG_SIGNER`, …).

## Known limitations

- No oracle: collateral value is a judgement by both parties, and can fall below the loan value.
- One loan per offer, one collateral asset, exact repayment, no extensions or partial payments.
- No audit, no fuzzing, no formal verification.
- The frontend is verified offline: type-check, production build and sample-mode rendering. The live preprod path has not been exercised.
- The Contracts Library Settings package is pre-release; the Aiken and npm versions are pinned and must be bumped together.

## Safety

Latch is a research prototype, not financial advice or a production lending protocol. It has no oracle, partial repayments, liquidation auctions, credit scoring, or audited security review. Do not use real funds.

## Hackathon checklist

- [x] Select a distinct Cardano-native project concept and document its threat model.
- [x] Add the Latch state validator and continuous Aiken checks.
- [x] Compile and resolve all validator diagnostics.
- [x] Add adversarial tests for all transitions and invalid states.
- [x] Implement off-chain offer, accept, repay, default and cancel transactions.
- [x] Add a preprod frontend with one documented command.
- [ ] Run the full flow on testnet and publish script details.
- [ ] Record a short end-to-end demo.
