# Devnet - Yaci DevKit

[Yaci DevKit](https://devkit.yaci.xyz) runs a private Cardano **devnet** on your
machine: a local node plus the **Yaci Store** indexer, which exposes a
**Blockfrost-compatible API** (`http://localhost:8080/api/v1/`). You deploy and
exercise your contracts against it end-to-end - no public testnet, no real
funds. A built-in faucet tops up test wallets on demand.

It is a development/testing tool, never deployed, which is why it fills the
**devnet** role rather than infrastructure.

## Tasks

| Command | What it does |
|---|---|
| `just test` | **Self-contained.** Spins up a throwaway devnet, runs the integration tests against it (the dependency-free seam check in `integration.test.mjs`, plus the off-chain suites), then tears it down - one command, no `just dev` first. If `yaci-devkit` isn't installed, it skips and passes. Set `CARDANO_INIT_REQUIRE_DEVNET=1` to turn a missing devkit or unreachable devnet into a hard failure instead. |
| `just dev` | Start a **persistent** devnet (for iterating on transactions with the off-chain `create`/`redeem`) and write its connection details into `../.env`. Long-running - Ctrl-C to stop. |
| `just clean` | Stop the devnet and clear the connection details from `../.env`. |
| `just build` | No-op (a devnet has nothing to build). |

`just test` drives the devnet lifecycle in `scripts/devnet-test.sh` (start 
wait until the chain is advancing and the faucet can fund an address  run
`integration.test.mjs`  always tear down). `just dev` is only for interactive
work where you want a devnet to stay up.

## CI devnet job

`.github/workflows/aiken.yml` has a `devnet` job alongside the on-chain,
off-chain and frontend jobs. It installs Node 22, Temurin Java 21, `just`, Aiken
1.1.24 and `@bloxbean/yaci-devkit@0.12.0`, then runs
`CARDANO_INIT_REQUIRE_DEVNET=1 sh scripts/devnet-test.sh` from `devnet/` with a
35-minute timeout. Setting `CARDANO_INIT_REQUIRE_DEVNET=1` turns every graceful
skip into a failure: the script must start Yaci, run `integration.test.mjs` and
the off-chain devnet suites, and tear the devnet down. On failure the job
uploads `devnet/.yaci-devnet.log` as an artifact.

The job was added in the current changes but has not run on GitHub Actions yet.
It has also not run locally in this workspace because Yaci DevKit is not
installed; a plain `just test` here skips the devnet step.

## How off-chain connects to it

`just dev` writes the standard connection keys into the shared `../.env`:

```
INDEXER_URL=http://localhost:8080/api/v1/
INDEXER_PORT=8080
YACI_ADMIN_URL=http://localhost:10000
```

Off-chain components read `INDEXER_URL` and, when it is set, talk to this local
devnet (MeshJS uses its `YaciProvider`); when it is absent they fall back to a
public provider (Demeter's Blockfrost-compatible API). Nothing about the off-chain code is
Yaci-specific - it just reacts to the presence of `INDEXER_URL`. This is the
interface contract's connection seam, owned by whichever component provisions a
local endpoint.

## Installing Yaci DevKit

`just dev` uses the npm-distributed CLI:

```bash
npm install -g @bloxbean/yaci-devkit
```

Prefer the Docker distribution? Download it and replace the last line of the
`dev` recipe with the devkit directory's `./bin/devkit.sh start`. See the
[DevKit docs](https://devkit.yaci.xyz/introduction) for both paths.

## Funding test wallets

Inside the running devnet shell you can top up any address:

```
devnet:default> topup addr_test1... 1000
```

or fund programmatically from off-chain via the admin API at `YACI_ADMIN_URL`
(MeshJS: `await provider.addressTopup(address, lovelace)`).

## Protocol integration tests

`integration.test.mjs` is dependency-free (Node's built-in `fetch`). It checks
that the devnet serves protocol parameters and that the on-chain blueprint (if
built) loads.

When a devnet is up, `just test` also runs `just -f ../off-chain/Justfile test`
with `INDEXER_URL` and `YACI_ADMIN_URL` set. Two suites in `off-chain/` then run
against the live devnet instead of skipping:

- `GiftCard + Settings` (the scaffold's example): launch Settings, lock a gift
  card, pause and unpause, redeem.
- `Latch lifecycle`: mint a throwaway collateral token with the demo helper
  (`mintDemoToken`), launch Settings, then create an offer (the builder spends a
  seed UTxO and mints the offer token), run accept / repay with the protocol fee
  (the token moves to the Active output and is burned on repayment), cancel, a
  grace-period default claim (the test uses a 2-second grace period), and a
  paused acceptance that is refused while cancel still works.

Both suites need the on-chain blueprint (`just build` or
`just -f on-chain/Justfile build`), because the off-chain package bundles it;
without one they skip. They also skip when `INDEXER_URL` is not set, so a plain
`npm test` in `off-chain/` stays offline. Under
`CARDANO_INIT_REQUIRE_DEVNET=1` they fail instead of skipping if the devnet is
not live. The Latch lifecycle test needs a short wait for devnet time to pass
the due time plus the grace period, so it takes roughly half a minute once the
devnet is ready.

## Extending the test

Grow `integration.test.mjs` into more real deploy/spend round-trips as your
protocol takes shape - add a `package.json` and a richer test runner if you
outgrow plain Node. Component integration suites belong in their own component
(see `off-chain/src/contract.integration.test.ts` and
`off-chain/src/latch.integration.test.ts`) and are picked up automatically when
`just test` runs against the devnet.

