# Latch

**Fixed-term, collateral-backed ADA loans with transparent on-chain settlement.**

Latch lets a lender publish a fixed ADA loan offer. A borrower accepts by locking a specified Cardano native asset as collateral. Repayment returns the collateral before the deadline, or during a grace window after it. After the due time plus the grace window, the lender can claim the collateral if the loan remains unpaid.

This is a Cardano DevX Hackathon prototype built from a `cardano-init` scaffold and the Contracts Library example. It is experimental, unaudited, and not suitable for real funds.

## Why Latch

Users can access short-term ADA liquidity without selling a long-term asset. Lender-set collateral and repayment terms are visible on-chain, and acceptance is voluntary. The MVP does not rely on a price oracle: this reduces dependencies but means collateral value can fall below the loan value. The UI makes this risk explicit.

## Protocol flow

1. **Offer:** a lender escrows principal at the loan validator with immutable terms and mints a one-shot offer token. The terms record the lender's payment key hash and an optional key stake credential, so repayment can return to a delegated address. The token name is the offer ID, derived from a spent seed UTxO, so it is unique. The `latch_offer.mint` policy checks the terms, principal backing and lender signature on chain; the off-chain builder spends the seed UTxO, derives the ID, mints the token and rejects terms outside the MVP bounds (see [Known limitations](#known-limitations)).
2. **Accept:** the borrower signs, supplies the specified collateral, and receives the principal. The transaction uses a finite validity window of at most 15 minutes. The validator sets the due time to the window's upper bound plus the term and records the borrower and due time in an Active continuation. The window cap stops a borrower from pushing the due time far ahead.
3. **Repay:** before the due time, or during the grace window after it (default 1 hour), the borrower pays the repayment to the lender plus any protocol fee to the treasury, and receives the collateral back.
4. **Default:** only after the due time plus the grace window, the lender can claim the collateral.
5. **Cancel:** the lender can reclaim an unaccepted offer at any time.

Emergency pause from Contracts Library blocks new acceptances only. Repayment, default claims and cancellation keep working while paused. See [the protocol specification](spec/latch.md).

## Current implementation status

| Area | State |
|---|---|
| On-chain validators (`latch.ak`, `latch_offer.ak`, `governance.ak`, shared `latch_types.ak`) | Compiles and passes 107 Aiken checks. Tests cover accept, cancel, repay and default with their failure cases, the 15-minute accept window, grace-period boundaries, lender stake matching, the protocol fee, fee and grace parameter bounds, pause behaviour, offer-token mint/custody/burn rules, and the optional 2-of-3 governance script. |
| Off-chain builders and tools (`off-chain/src/`) | `LatchContract` builders for offer, accept, repay, claim and cancel; Settings bindings with optional 2-of-3 governance; deployment manifest check; CLI. Browser-safe builders take a CIP-30 wallet as the payer. Unit tests: 94 pass (64 latch, 4 deterministic property tests, 3 contract, 14 settings, 9 deployment), including generated term cases evaluated against the bundled validator. Two devnet integration tests (gift card and the Latch lifecycle) skip when no devnet is reachable. |
| Frontend (`frontend/`) | Offer market, active loans, create/accept/repay/claim/cancel, grace phases, fee display, collateral asset metadata, pause status, sample mode, shared links (`?offer=` / `?loan=`), local activity receipts, collateral coverage helper, calendar reminders (`.ics`) and an optional hosted proxy with rate limiting. Checked by type-check and production build; its live path and browser UI have not been run against a chain. |
| Deployment manifest check (`off-chain/src/deployment.ts`) | Verifies a JSON manifest against the bundled blueprint and its parameters, recomputing the Settings reference, offer policy, Latch script hash and script address. Tests: 9 pass. `deployments/example.json` is a clearly marked non-live example. |
| CI (`.github/workflows/aiken.yml`) | Four jobs: on-chain, off-chain, frontend and devnet. The first three pass locally via `just build` / `just test`; the new devnet job has not run yet. |
| Devnet lifecycle test (`off-chain/src/latch.integration.test.ts`) | Written and type-checked; self-skips without Yaci DevKit. A CI `devnet` job now runs it with Yaci DevKit; neither the devnet lifecycle nor that CI job has been run in this workspace (Yaci DevKit and a devnet runtime are not available here). |
| Preprod deployment | **None yet.** No script address, transaction ID or Settings instance is published. The offer-token guard adds a sixth Latch validator parameter (`offer_policy`) and changes every script address, so a fresh deployment is needed. |
| End-to-end test-network run | **Not run.** The devnet test needs Yaci DevKit; the frontend's live path needs a funded preprod wallet. |

Do not read this as a tested deployment. Sample rows on the frontend are labelled and are never presented as chain data.

## Repository layout

- `on-chain/` — Aiken validators (`latch.ak`, `latch_offer.ak`, `governance.ak`), shared types, tests and generated blueprint
- `off-chain/` — MeshJS builders, CLI, Settings bindings, deployment manifest check, demo-token helper, devnet integration tests and offline tests
- `deployments/` — deployment manifest schema and `example.json` (a non-live example, not a deployment record)
- `frontend/` — React + Vite demo for preprod, plus `serve-demo.mjs` (static server with a server-side Blockfrost proxy and rate limiting)
- `devnet/` — Yaci DevKit integration environment
- `spec/latch.md` — protocol states, transitions, limits and invariants
- `blueprint/plutus.json` — build artifact produced by the on-chain build (not committed)

## Build

Prerequisites: Aiken 1.1.24, Node.js 22 or newer, and `just`.

```bash
just build    # blueprint → off-chain package → frontend bundle
just test     # on-chain checks, off-chain tests, frontend type-check, devnet step
```

`just test` runs the devnet step, which skips and passes when Yaci DevKit is not installed. The devnet tests self-skip when `INDEXER_URL` is not set or the blueprint has not been bundled.

### Devnet integration tests

With [Yaci DevKit](https://devkit.yaci.xyz) installed (`npm install -g @bloxbean/yaci-devkit`), this starts a throwaway devnet, runs the tests against it and tears it down:

```bash
just -f devnet/Justfile test
```

The off-chain suite then runs two devnet integration tests instead of skipping them: the gift-card example, and the Latch lifecycle test. The Latch test mints a demo collateral token with the demo helper, launches Settings, and runs offer → accept → repay with a protocol fee, a paused acceptance that is refused while cancel still works, a default claim after a short 2-second grace period, and cancel. Offer creation spends a seed UTxO and mints the offer token, Accept carries it and closing actions burn it. It needs the on-chain blueprint (`just build`). See [devnet/README.md](devnet/README.md).

### CI

`.github/workflows/aiken.yml` runs on pushes to `main`, on every pull request (regardless of base branch) and on manual dispatch. It has four jobs:

- **on-chain:** `aiken check` and `aiken build`.
- **off-chain:** build the blueprint, install dependencies, type-check and test.
- **frontend:** build the blueprint and off-chain package, type-check and build the frontend.
- **devnet:** install Node 22, Temurin Java 21, `just`, Aiken 1.1.24 and `@bloxbean/yaci-devkit@0.12.0`, then run `CARDANO_INIT_REQUIRE_DEVNET=1 sh scripts/devnet-test.sh` from `devnet/` (35-minute timeout). It uploads `devnet/.yaci-devnet.log` as an artifact on failure. Setting `CARDANO_INIT_REQUIRE_DEVNET=1` makes a missing devkit fail instead of skip, so a green job must run the devnet suites.

The devnet job has been added but has not run in this workspace or on GitHub Actions yet. In this workspace the devnet lifecycle test was skipped because Yaci DevKit is not installed; a plain `just test` still skips it when the devkit is missing.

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
| `VITE_BLOCKFROST_PROJECT_ID` | Blockfrost project id for preprod. Leave it and the base URL blank to run in **sample mode**. |
| `VITE_BLOCKFROST_BASE_URL` | Blockfrost-compatible base URL instead of a project id, for example `/api/blockfrost/` served by `serve-demo`. The proxy adds the key on the server. Set at most one of the two provider variables. |
| `VITE_NETWORK` | `preprod` (default) or `preview`. |
| `VITE_SETTINGS_SEED_TXHASH` | Seed transaction hash of the Settings instance. |
| `VITE_SETTINGS_SEED_INDEX` | Index of the seed output (default `0`). |
| `VITE_SETTINGS_AUTH_KEY_HASH` | Settings auth credential: the owner payment key hash for single-key Settings, or the governance script hash copied from `off-chain/settings.json` for script-auth Settings. |
| `VITE_SETTINGS_AUTH_KIND` | `key` (default) or `script`. A script-auth Settings instance is read-only in the frontend; changing it needs two governance wallets in the CLI. |
| `VITE_SETTINGS_APPLY_DELAY` | Settings apply delay in milliseconds. |
| `VITE_PROTOCOL_FEE_BPS` | Protocol fee in basis points of the repayment, `0` to `1000` (default `0`). |
| `VITE_TREASURY_KEY_HASH` | Payment key hash that receives the fee. Required when the fee is greater than `0`. |
| `VITE_GRACE_PERIOD_MS` | Grace window after the due time in milliseconds, `0` to `604800000` (default `3600000`, one hour). |

The Settings values are the fields of `off-chain/settings.json`, written by:

```bash
just -f off-chain/Justfile settings-init
```

The last three variables, together with the Settings policy and token name and the offer policy (`offer_policy`, derived automatically from the bundled `latch_offer.mint` blueprint), are validator parameters. They change the script address. The frontend, the CLI (`PROTOCOL_FEE_BPS`, `TREASURY_KEY_HASH`, `GRACE_PERIOD_MS` in `off-chain/.env.local`) and the deployed script must use the same values. The defaults are no fee (0 bps), the zero treasury hash and a one-hour grace period. A fresh deployment is required for the six-parameter Latch validator; addresses from earlier builds do not match.

A browser bundle exposes its `VITE_*` values to anyone who loads the page. Use a throwaway Blockfrost project, or use the proxy below so no key enters the bundle. The wallet signs every transaction; no seed phrase is ever part of this app.

### Hosted demo with a server-side key

```bash
BLOCKFROST_PROJECT_ID=preprod... just -f frontend/Justfile serve-demo
```

This builds the app with `VITE_BLOCKFROST_BASE_URL=/api/blockfrost/` and runs `frontend/serve-demo.mjs`. The server serves `dist/` and proxies `/api/blockfrost/*` to Blockfrost for `BLOCKFROST_NETWORK` (`preprod` by default, or `preview`), adding `project_id` on the server. The key is never in the browser bundle or logs. The proxy allows only the read endpoints the app uses (blocks, epochs, addresses/utxos, assets and txs) plus `POST tx/submit`; other paths get 404, other methods get 405, dot segments are refused, and request bodies are capped at 512 KiB. It rate-limits proxied requests to `RATE_LIMIT_PER_MINUTE` per client (default 120; `0` disables the limit) and returns HTTP 429 with `Retry-After` when the limit is exceeded. The limiter is in memory per process and uses the first `X-Forwarded-For` entry when present, then the socket address; a client that can spoof that header can bypass it, so put a public deployment behind a host or gateway limit too. `PORT` defaults to `4173`, and the server listens on `0.0.0.0`. `VITE_SETTINGS_*` and the script-parameter `VITE_*` values still come from `frontend/.env.local` at build time. `serve-demo` clears `VITE_BLOCKFROST_PROJECT_ID` for its build, so a filled `.env.local` does not set both provider variables. A judge who opens the URL needs no key and no env file.

### Sample mode

With neither a project id nor a base URL, the app shows five clearly labelled sample rows: two open offers and three active loans (one in term, one in its 1-hour grace window and one past grace). It disables every transaction, shows no script address and fetches no asset metadata. It never presents sample rows as on-chain transactions. This is the mode the frontend can be reviewed in without a preprod deployment.

### What the UI shows

- **Grace phases:** an active loan is `in term` (repay open, claim blocked), `grace · repay open` (due time passed, repay still open until the grace window ends, claim blocked) or `due · claimable` (grace ended, repay closed, claim open to the lender). Cards show the due date, the grace end date and a status such as `6 days left` or `grace: 42 min left`.
- **Protocol fee:** when the fee is greater than 0, the `repay` figure shows the borrower's total (repayment plus fee) and a separate `protocol fee` figure shows the fee. The offer preview shows the total cost, the fee and the lender's proceeds.
- **Collateral asset metadata:** in live mode the app looks up the asset's ticker, name and decimals from Blockfrost and shows them next to the raw policy id and asset name. Quantities use the known decimals. If metadata is missing or the lookup fails, the raw hex name and integer quantity are shown.
- **Accept confirmation:** before accepting, the borrower sees a plain dialog naming the collateral asset and quantity, the principal received, the total repayment (including any fee) and the warning that the app cannot check the collateral's price.
- **Listing hygiene:** UTxOs that do not hold their one offer thread token are ignored, and open offers whose terms fail the term checks or lack the principal are hidden and counted. Offers and active loans are each capped at 50 rows, with a note when rows are hidden or capped.
- **Share links:** every open offer and active loan has a copy-link button that builds `?offer=<txHash>#<index>` or `?loan=<txHash>#<index>` (URL-encoded). Opening a link scrolls to and highlights that row, or shows a notice when it is not listed.
- **Collateral coverage helper:** a borrower can enter their own value for the collateral asset to see its coverage against the total repayment and the fall in value tolerated before it is worth less than the repayment. The value is remembered per asset in local storage. It is a user-supplied calculation, not an oracle.
- **Calendar reminders:** each active loan has an add-to-calendar action that downloads an `.ics` file with events for the due time and the end of the grace window.
- **Activity receipts:** submitted transactions are kept as local receipts in this browser's storage, with explorer links and a clear button. They are local records, not chain data.
- **Chain details:** the Settings policy, grace period, protocol fee and treasury are shown alongside the script address and script hash.

### Demo script

1. Get a native asset to lock as collateral. Any preprod native asset works. For a throwaway one, use the demo-only minter: `just -f off-chain/Justfile mint-demo-token 1000`. It needs a funded wallet and provider configuration (see [CLI](#cli)) and prints the unit (policy id followed by the hex asset name). This helper is not part of the Latch protocol.
2. Connect a CIP-30 wallet on preprod. The header shows the network and the pause status.
3. As lender, post an offer: principal, repayment, term, collateral policy id and asset name. The form defaults to 500 ADA, 520 ADA, 14 days.
4. Switch to a second wallet (or a second browser profile) and accept the offer. The borrower locks collateral and receives the principal.
5. Repay from the borrower's wallet before the due time, or during the grace window that follows it. The collateral returns, and the borrower also pays any protocol fee.
6. Alternatively, wait until the due time plus the grace window and claim the collateral from the lender's wallet.
7. An unaccepted offer can be cancelled from the lender's wallet.

Each step builds the transaction with Mesh's local evaluator, so a script failure appears before the wallet signs, and each builder reports a named error code (`PROTOCOL_PAUSED`, `NOT_DUE`, `PAST_DUE`, `WRONG_SIGNER`, `INVALID_PARAMS`, …).

## CLI

Run Latch commands from the repo root with `just -f off-chain/Justfile <target>`. Each `<ref>` is `<txHash>#<outputIndex>`, as printed by `loans` or `offer`.

| Target | What it does |
|---|---|
| `loans` | List offers and active loans at the Latch script, with the fee and grace parameters. |
| `offer <principalLovelace> <repaymentLovelace> <durationMs> <collateralUnit> <quantity>` | Post an offer (lender). `collateralUnit` is the policy id followed by the hex asset name. |
| `accept <ref>` | Accept an offer (borrower). Prints the due time and the repay-until time (due plus grace). |
| `repay <ref>` | Repay an active loan before the due time or within the grace window. |
| `claim <ref>` | Claim the collateral after the due time plus the grace window (lender). |
| `cancel <ref>` | Withdraw an unaccepted offer (lender). |
| `mint-demo-token [quantity]` | Demo helper: mint a throwaway native token for collateral (default 1000). |
| `settings-init [delayMs] [--multisig key1,key2,key3]` | Launch the Contracts Library Settings instance. Without `--multisig` it uses a single payment key. With `--multisig` it uses a 2-of-3 governance script and requires an apply delay of at least 1 hour (24 hours by default when `delayMs` is omitted). |
| `pause` / `unpause` | Propose and apply the Settings pause flag. For a script-auth Settings instance, also needs `GOVERNANCE_MNEMONIC_2`. |
| `check-deployment [file]` | Verify a deployment manifest against the bundled blueprint and parameters. The default `../deployments/example.json` is a non-live example. |

The CLI reads `off-chain/.env.local` (and the shared root `.env`): `MNEMONIC` (throwaway wallet only), optional `GOVERNANCE_MNEMONIC_2` for a multisig Settings instance, `DEMETER_API_KEY` or a local devnet's `INDEXER_URL`, and the validator parameters `PROTOCOL_FEE_BPS`, `TREASURY_KEY_HASH` and `GRACE_PERIOD_MS`. For single-key Settings, the wallet that runs `settings-init` becomes the Settings auth key. For 2-of-3 multisig, pass three distinct 56-hex key hashes to `--multisig` (for example `just -f off-chain/Justfile settings-init 86400000 --multisig key1,key2,key3`); `MNEMONIC` and `GOVERNANCE_MNEMONIC_2` must be two of those keys and sign the launch and every pause/unpause together. On a devnet, `settings-init` and package commands top up the wallet from the faucet.

Check a deployment manifest with:

```bash
just -f off-chain/Justfile check-deployment file=../deployments/preprod.json
# or, from off-chain/:
npm run deployment-check -- ../deployments/preprod.json
```

The command recomputes the Settings reference, offer policy, Latch script hash and script address from the bundled blueprint and manifest parameters, and exits non-zero if any field or expected identifier does not match.

## Protocol parameters and limits

- **Term:** 1 ms to 30 days (`max_duration_ms = 2_592_000_000`). Repayment must be at least the principal.
- **Accept validity window:** both validity bounds must be finite and the window is at most 15 minutes (`max_accept_window_ms = 900_000`). The off-chain builder uses the current slot as the lower bound and about 10 minutes ahead as the upper bound.
- **Grace period:** `grace_period_ms` from 0 to 7 days (`604_800_000`), default 1 hour. Repayment must end strictly before the due time plus the grace period; a default claim must start strictly after it.
- **Protocol fee:** `fee_bps` from 0 to 1000 (0% to 10%), default 0. It is charged only on repayment, on top of the lender's repayment, and paid to the treasury key hash. Default claims and cancellations pay no fee. When the fee is greater than 0, the builder pays the larger of `repayment * fee_bps / 10_000` and 1 ADA, because a Cardano output needs a minimum amount of ADA. Small loans therefore pay a flat 1 ADA minimum fee when the fee is on. The validator requires at least the basis-point amount.
- **Parameters and script address:** the Settings policy and token name, the treasury key hash, the fee, the grace period and the offer-token policy (`offer_policy`, derived from `latch_offer.mint`) are applied to the validator. Changing any of them gives a different script address. Out-of-range fee or grace parameters make every spend fail.
- **Offer creation and token:** creating an offer spends a seed UTxO from the lender's wallet and mints one offer token with `latch_offer.mint`; the token name is the 64-hex offer ID (`blake2b_256` of the CBOR-serialised seed output reference). The mint policy requires one valid Offer holder output with at least `principal` lovelace and the lender's signature, so the offer ID is unique and creation is checked on chain. The builder derives the ID, rejects a caller-supplied mismatch, rejects collateral in the offer policy, and sends the principal plus the token to the script. Every Offer and Active UTxO must hold exactly one token; Accept carries it, and repay, claim and cancel burn it. A plain output sent to the script without a token cannot be spent, so malformed or underfunded direct outputs lock their ADA. The token name commits only to the seed UTxO, not to the terms; the validator still re-checks terms, principal backing and token custody on every spend.
- **Stake credential:** only a key stake credential from the lender's change address is recorded. Repayment goes to a base address with the recorded stake credential when there is one. When there is none (an enterprise address, or a script stake credential), repayment goes to the enterprise address for the lender's payment key and is not delegated until moved.

## Recovery and upgrade plan

Latch is an unaudited prototype. Before any real-fund deployment, this plan must be reviewed and the validator independently audited.

- **Emergency pause:** setting `pause_protocol = true` in the Contracts Library Settings instance blocks new acceptances only. Existing borrowers can still repay (in term or during grace), lenders can still claim defaulted collateral after grace, and lenders can still cancel offers. A pause cannot trap a borrower's collateral. Pausing is a two-step action (propose, then apply after the Settings apply delay).
- **Settings auth key:** the default deployment is owned by a single payment key hash (`authKeyHash` in `off-chain/settings.json`). Whoever holds that wallet's key can pause and unpause. If the key is lost, the pause flag can no longer change: if the protocol was paused, it stays paused (acceptances stay blocked, while existing loans still settle); if it was unpaused, the protocol continues under its current rules. A deployment can instead use a 2-of-3 governance script (`settings-init --multisig key1,key2,key3`). Then `authKeyHash` is the governance script hash and `authKind` is `script`; every Settings launch, pause proposal and pause apply invokes the `governance` withdraw validator with a withdraw-0 and names two or three governance keys as required signers, signed together by the `MNEMONIC` wallet and `GOVERNANCE_MNEMONIC_2`. A multisig deployment must use an apply delay of at least one hour (24 hours by default when omitted). Losing one of the three keys still leaves a quorum; losing two or more means the pause flag can no longer change. The frontend only reads a script-auth Settings instance and has no propose/apply UI. Switching the Settings auth credential changes the Settings policy ID, and therefore the Latch script address. Live two-wallet signing is wired and type-checked but has not been run on a devnet here. The governance script is optional and unaudited.
- **If a bug is found:** the validator cannot be changed in place. Deploying a new validator (different blueprint, new parameters, or a new Settings instance) gives a new script address. Existing Offer and Active UTxOs stay at the old address and remain spendable only under the old rules: borrowers can repay and lenders can claim or cancel there. There is no migration of live UTxOs. Record the new address, tell users to stop using the old one, move new business to the new address, and keep the old script's settlement paths open. A pause only stops new acceptances; it cannot freeze existing loans. The six-parameter validator with the offer-token guard uses a new script address; latches from earlier blueprint addresses are not compatible with the new script.
- **Deployment record:** for each deployment, record the blueprint commit, network, script address and script hash, offer policy ID, Settings seed transaction/output, auth key hash and auth kind (plus governance keys for multisig), apply delay, treasury key hash, fee in basis points, grace period, and the transaction links for the lifecycle run. Store these in a deployment manifest and verify it with `just -f off-chain/Justfile check-deployment file=../deployments/<name>.json` (or `npm run deployment-check -- ../deployments/<name>.json` in `off-chain/`). `deployments/example.json` shows the schema but is not a live deployment. All script parameters must match between the frontend, the CLI and the deployment.
- **Before launch:** independent review of `on-chain/validators/latch.ak`, `latch_offer.ak` and `governance.ak`, expanded fuzzing and property-based tests, a complete devnet and preprod lifecycle run, a tested recovery drill, and a tested two-wallet multisig flow. The current validators have no audit, no formal verification and no upgrade path for live loans.

## Known limitations

- No oracle: collateral value is a judgement by both parties, and can fall below the loan value.
- One loan per offer, one collateral asset, exact repayment plus any fee, no extensions or partial payments.
- Offer creation is guarded by the `latch_offer.mint` policy, but the token name commits only to the seed UTxO, not to the terms. Plain ADA or a malformed datum sent to the script address without the right token stays locked, and a token holder can move a token to an output with different terms; the Latch validator still checks terms, principal backing and token custody at spend time.
- The protocol fee applies only on repayment, not on default claims or cancellations, and enabling it adds a 1 ADA minimum fee output for small loans.
- Only a key stake credential is recorded for the lender; script stake credentials are not stored, and repayment falls back to an enterprise address (no delegation until moved).
- Fee, treasury and grace period are fixed per script address and can be changed only by deploying a new script. A fresh deployment is required for the offer-policy parameter.
- Settings governance is optional: single-key remains the default, and the 2-of-3 governance script and two-wallet signing flow have not been run on a devnet here. The frontend cannot propose or apply Settings changes for a script-auth instance.
- No audit, no independent fuzzing, no formal verification.
- The frontend is verified by type-check and production build; the live preprod path and browser interactions (share links, coverage helper, calendar files, activity panel) have not been exercised. The devnet lifecycle test is written but was not run in this workspace (Yaci DevKit is not installed), and the CI devnet job has not run yet.
- The frontend lazy-loads the chain provider, Mesh builders and wallet connector and keeps pure math in the main bundle, so the heavy Cardano code loads on first live read or wallet action rather than at first paint. There is no QR-code button; adding one needs a QR encoder.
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
- [x] Add a Latch lifecycle devnet integration test and a CI `devnet` job (the local test skips without Yaci DevKit; neither the local devnet test nor the CI job has been run yet).
- [x] Add the offer-token creation guard, optional 2-of-3 Settings governance, deployment manifest check, frontend safety tools and proxy rate limiting.
- [ ] Run the full flow on devnet and preprod; publish script address, script hash, Settings reference, offer policy and transaction links (use a checked deployment manifest).
- [ ] Record a short end-to-end demo.
- [ ] Resolve the eligibility questions in `PLAN.md` (kickoff registration and the first-commit rule).
- [ ] Add team member names, the demo link and the pitch PDF (with explicit profitability assumptions); `PITCH.md` is drafted with placeholders.
- [x] Merge the earlier stacked pull requests into `main`: `on-chain` Gate A (PR #1), `off-chain` Gate B (PR #2), `frontend` Gate D (PR #3), and the follow-up sync (PR #4, `53c58dc`).
