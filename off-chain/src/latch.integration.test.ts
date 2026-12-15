import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import { MeshWallet, type BuiltTx, YaciProvider } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { hasBundledBlueprint } from "./contract.js";
import { mintDemoToken } from "./demoToken.js";
import { LatchContract, protocolFee, type LoanUtxo } from "./latch.js";
import { resolveNetwork, waitForTx, waitUntil } from "./node.js";
import { launchSettings, ProtocolSettings } from "./settings.js";

// End-to-end Latch lifecycle against a real local devnet (Yaci DevKit): launch
// a Settings instance, mint a throwaway collateral token, then run offer /
// accept / repay with the protocol fee, the grace-period default claim,
// cancel, and a paused acceptance. Gated so it runs ONLY when a devnet is
// available and the on-chain blueprint has been built:
//
//   - INDEXER_URL - written to ../.env by `just -f devnet/Justfile dev`, or
//     exported by the devnet component's ephemeral `just test`.
//   - a bundled blueprint - produced by the on-chain `just build`.
//
// Otherwise it skips, so `just test` stays green with no devnet. The test uses
// a short grace period (2 s) so the default path finishes in seconds; the
// deployed default is one hour.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();

// When set (by the end-to-end CI smoke test), a skip is a failure - but only
// once a devnet is actually live (INDEXER_URL set).
const requireDevnet = (process.env.CARDANO_INIT_REQUIRE_DEVNET ?? "").trim() !== "";

if (requireDevnet && indexerUrl !== "" && !hasBundledBlueprint()) {
  describe("Latch lifecycle on a Yaci devnet", () => {
    it("must run under CARDANO_INIT_REQUIRE_DEVNET (devnet is live)", () => {
      throw new Error(
        "Devnet is live but no bundled blueprint - build the on-chain component first.",
      );
    });
  });
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Poll `fn` until `ok(result)` or we run out of tries. */
async function poll<T>(
  fn: () => Promise<T>,
  ok: (v: T) => boolean,
  tries = 60,
  ms = 1000,
): Promise<T> {
  let last!: T;
  for (let i = 0; i < tries; i++) {
    last = await fn();
    if (ok(last)) return last;
    await wait(ms);
  }
  throw new Error("timed out waiting for the devnet to reach the expected state");
}

async function signAndSubmit(built: BuiltTx): Promise<string> {
  await built.sign();
  await built.submit();
  return built.txHash;
}

async function findOffer(latch: LatchContract, offerId: string): Promise<LoanUtxo | undefined> {
  const offers = await latch.listOffers();
  return offers.find(
    ({ datum }) => datum.state === "offer" && datum.terms.offerId === offerId,
  );
}

async function findActive(latch: LatchContract, offerId: string): Promise<LoanUtxo | undefined> {
  const loans = await latch.listLoans();
  return loans.find(
    ({ datum }) => datum.state === "active" && datum.terms.offerId === offerId,
  );
}

function newWallet(provider: YaciProvider): MeshWallet {
  const brewed = MeshWallet.brew();
  const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
  return new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words },
  });
}

async function fundFromFaucet(provider: YaciProvider, address: string): Promise<void> {
  // Three UTxOs so the wallet has one for collateral and others to spend. The
  // faucet's topup amount is in ADA, not lovelace.
  await provider.addressTopup(address, "10");
  await provider.addressTopup(address, "10000");
  await provider.addressTopup(address, "10000");
  await poll(
    () => provider.fetchAddressUTxOs(address),
    (utxos) => utxos.length >= 3,
    120,
    1000,
  );
}

(canRun ? describe : describe.skip)("Latch lifecycle on a Yaci devnet", () => {
  it(
    "runs offer, accept, repay with fee, grace-period default claim, cancel and pause",
    async () => {
      // Separate provider objects: each wallet shares one provider with the
      // contracts it pays for, so a submission clears the right UTxO cache.
      const lenderProvider = new YaciProvider(indexerUrl, adminUrl);
      const borrowerProvider = new YaciProvider(indexerUrl, adminUrl);
      const lenderWallet = newWallet(lenderProvider);
      const borrowerWallet = newWallet(borrowerProvider);
      await lenderWallet.init();
      await borrowerWallet.init();
      const lenderAddress = await lenderWallet.getChangeAddress();
      const borrowerAddress = await borrowerWallet.getChangeAddress();
      await fundFromFaucet(lenderProvider, lenderAddress);
      await fundFromFaucet(borrowerProvider, borrowerAddress);

      const network = await resolveNetwork(
        {
          network: "preview",
          networkId: 0,
          provider: { kind: "yaci", url: indexerUrl, adminUrl },
          mnemonic: [],
        },
        lenderProvider,
      );

      // A throwaway native token for collateral, minted with the demo helper.
      const token = await mintDemoToken({
        provider: borrowerProvider,
        wallet: borrowerWallet,
        network,
        quantity: 1_000n,
      });
      expect(token.unit).toBe(token.policyId + token.assetName);
      await poll(
        async () => {
          const utxos = await borrowerProvider.fetchAddressUTxOs(borrowerAddress);
          return utxos.reduce(
            (sum, utxo) =>
              sum +
              BigInt(
                utxo.output.amount.find((asset) => asset.unit === token.unit)?.quantity ?? "0",
              ),
            0n,
          );
        },
        (sum) => sum >= 1_000n,
      );

      // Launch the Settings instance, unpaused.
      const launch = await launchSettings({
        provider: lenderProvider,
        wallet: lenderWallet,
        network,
        applyDelay: 0,
      });
      await waitForTx(lenderProvider, await signAndSubmit(launch.built), lenderAddress);
      const settings = new ProtocolSettings({
        provider: lenderProvider,
        wallet: lenderWallet,
        network,
        deployment: launch.deployment,
      });
      expect(await settings.read()).toEqual({ paused: false, pending: null });

      // A 1% fee with a 2 s grace period keeps the lifecycle short. The fee
      // floor (1 ADA) applies because 1% of 55 ADA is below the minimum UTxO.
      const treasuryKeyHash = "ab".repeat(28);
      const feeBps = 100;
      const gracePeriodMs = 2_000;
      const lenderLatch = new LatchContract({
        provider: lenderProvider,
        network,
        wallet: lenderWallet,
        settings: settings.ref,
        protocolFees: { treasuryKeyHash, feeBps },
        gracePeriodMs,
      });
      const borrowerLatch = new LatchContract({
        provider: borrowerProvider,
        network,
        wallet: borrowerWallet,
        settings: settings.ref,
        protocolFees: { treasuryKeyHash, feeBps },
        gracePeriodMs,
      });
      expect(borrowerLatch.scriptAddress).toBe(lenderLatch.scriptAddress);

      const createOffer = async (durationMs: bigint) => {
        const created = await lenderLatch.createOffer({
          principal: 50_000_000n,
          repayment: 55_000_000n,
          durationMs,
          collateralUnit: token.unit,
          collateralQuantity: 100n,
        });
        await waitForTx(lenderProvider, await signAndSubmit(created.built), lenderAddress);
        const offer = await poll(
          () => findOffer(lenderLatch, created.terms.offerId),
          (found) => found !== undefined,
        );
        if (offer === undefined) throw new Error("the new offer was not indexed");
        return { offerId: created.terms.offerId, offer };
      };

      const acceptOffer = async (offer: LoanUtxo, offerId: string, ttlMs: number) => {
        const accepted = await borrowerLatch.acceptOffer(offer.utxo, { ttlMs });
        await waitForTx(borrowerProvider, await signAndSubmit(accepted.built), borrowerAddress);
        const active = await poll(
          () => findActive(lenderLatch, offerId),
          (found) => found !== undefined,
        );
        if (active === undefined) throw new Error("the accepted loan was not indexed");
        return { active, dueAt: accepted.dueAt };
      };

      // --- 1. Offer -> accept -> repay, with the protocol fee ---------------
      const a = await createOffer(2_000n);
      const aActive = await acceptOffer(a.offer, a.offerId, 60_000);
      // The default claim must be refused while the loan is in its term.
      await expect(lenderLatch.claimDefault(aActive.active.utxo)).rejects.toMatchObject({
        code: "NOT_DUE",
      });
      const repaid = await borrowerLatch.repay(aActive.active.utxo);
      await waitForTx(borrowerProvider, await signAndSubmit(repaid), borrowerAddress);
      await poll(() => findActive(lenderLatch, a.offerId), (found) => found === undefined);

      const fee = protocolFee(55_000_000n, feeBps);
      expect(fee).toBe(1_000_000n);
      const treasuryAddress = lenderLatch.addressOfKey(treasuryKeyHash);
      const treasuryLovelace = await poll(
        async () => {
          const utxos = await lenderProvider.fetchAddressUTxOs(treasuryAddress);
          return utxos.reduce(
            (sum, utxo) =>
              sum +
              BigInt(
                utxo.output.amount.find((asset) => asset.unit === "lovelace")?.quantity ?? "0",
              ),
            0n,
          );
        },
        (sum) => sum >= fee,
      );
      expect(treasuryLovelace).toBeGreaterThanOrEqual(fee);

      // --- 2. Offer -> accept -> wait out grace -> default claim ------------
      const c = await createOffer(2_000n);
      const cActive = await acceptOffer(c.offer, c.offerId, 20_000);
      const graceEnd = Number(cActive.dueAt + BigInt(gracePeriodMs));
      await waitUntil(lenderProvider, graceEnd + 1_500, 120_000);
      await expect(borrowerLatch.repay(cActive.active.utxo)).rejects.toMatchObject({
        code: "PAST_DUE",
      });
      const claimed = await lenderLatch.claimDefault(cActive.active.utxo);
      await waitForTx(lenderProvider, await signAndSubmit(claimed), lenderAddress);
      await poll(() => findActive(lenderLatch, c.offerId), (found) => found === undefined);

      // --- 3. Offer -> cancel ------------------------------------------------
      const d = await createOffer(3_600_000n);
      await expect(borrowerLatch.cancelOffer(d.offer.utxo)).rejects.toMatchObject({
        code: "WRONG_SIGNER",
      });
      await waitForTx(
        lenderProvider,
        await signAndSubmit(await lenderLatch.cancelOffer(d.offer.utxo)),
        lenderAddress,
      );
      await poll(() => findOffer(lenderLatch, d.offerId), (found) => found === undefined);

      // --- 4. Pause: accept is refused, cancel still works -------------------
      const b = await createOffer(3_600_000n);
      const proposal = await settings.proposePaused(true);
      await waitForTx(lenderProvider, await signAndSubmit(proposal.built), lenderAddress);
      await waitUntil(lenderProvider, proposal.applyAfter, 120_000);
      await waitForTx(
        lenderProvider,
        await signAndSubmit(await settings.apply()),
        lenderAddress,
      );
      expect(await settings.read()).toEqual({ paused: true, pending: null });
      await expect(borrowerLatch.acceptOffer(b.offer.utxo)).rejects.toMatchObject({
        code: "PROTOCOL_PAUSED",
      });
      await waitForTx(
        lenderProvider,
        await signAndSubmit(await lenderLatch.cancelOffer(b.offer.utxo)),
        lenderAddress,
      );
      await poll(() => findOffer(lenderLatch, b.offerId), (found) => found === undefined);
    },
    600_000,
  );
});
