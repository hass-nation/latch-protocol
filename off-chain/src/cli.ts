import { getBundledValidators, hasBundledBlueprint } from "./contract.js";
import {
  createGiftCardContractFromEnv,
  createLatchContractFromEnv,
  createWalletFromEnv,
  DEPLOYMENT_FILE,
  type GiftCardEnv,
  loadDeployment,
  loadEnv,
  resolveNetwork,
  saveDeployment,
  topupOnDevnet,
  waitForTx,
  waitUntil,
} from "./node.js";
import { mintDemoToken } from "./demoToken.js";
import { launchSettings } from "./settings.js";
import { impliedApr, type LoanUtxo } from "./latch.js";

// Runnable entry point for `just dev` / `npm start` and the Settings and gift
// card commands. It submits real transactions when the blueprint is bundled and
// the required environment variables are present, and degrades to guidance
// otherwise. The blueprint is bundled from ../blueprint/plutus.json before this
// runs (the npm "pre" hooks call scripts/bundle-blueprint.mjs).
//
//   npm start                                 # status: blueprint + env + settings
//   npx tsx src/cli.ts settings-init [delayMs] # launch the Settings instance
//   npx tsx src/cli.ts pause | unpause         # propose + apply the pause flag
//   npx tsx src/cli.ts create <name> <lovelace>
//   npx tsx src/cli.ts redeem <createTxHash>
//
// Latch loans (each <ref> is <txHash>#<outputIndex> of a loan UTxO; see `loans`):
//   npx tsx src/cli.ts loans
//   npx tsx src/cli.ts offer <principal> <repayment> <durationMs> <collateralUnit> <quantity>
//   npx tsx src/cli.ts accept <ref> | repay <ref> | claim <ref> | cancel <ref>
// Demo-only helper (not part of the Latch protocol):
//   npx tsx src/cli.ts mint-demo-token [quantity]

async function printStatus(): Promise<void> {
  if (!hasBundledBlueprint()) {
    console.log("No blueprint bundled.");
    console.log(
      "Build the on-chain component first:  just -f ../on-chain/Justfile build",
    );
    return;
  }

  const { giftCard, redeem } = getBundledValidators();
  console.log("Bundled on-chain blueprint:");
  console.log(`  gift_card (mint):  ${giftCard.length} hex chars`);
  console.log(`  redeem    (spend): ${redeem.length} hex chars`);
  console.log("");

  const env = loadEnv();
  if (!env.ok) {
    console.log("To submit transactions, set the following (see .env.example):");
    for (const key of env.missing) console.log(`  - ${key}`);
    return;
  }

  const deployment = loadDeployment();
  if (deployment === null) {
    console.log("Environment ready. No Settings instance yet; launch one with:");
    console.log("  npx tsx src/cli.ts settings-init");
    return;
  }
  const { settings } = await createGiftCardContractFromEnv({ env: env.env, deployment });
  try {
    const state = await settings.read();
    console.log(`Settings: pause_protocol = ${state.paused}`);
    if (state.pending) {
      const at = new Date(state.pending.applyAfter).toISOString();
      console.log(`  pending: pause_protocol = ${state.pending.paused} (apply after ${at})`);
    }
  } catch (err) {
    console.log(err instanceof Error ? err.message : String(err));
  }
}

function requireEnv(): GiftCardEnv {
  if (!hasBundledBlueprint()) {
    throw new Error(
      "No blueprint bundled. Build on-chain first: " +
        "just -f ../on-chain/Justfile build",
    );
  }
  const env = loadEnv();
  if (!env.ok) {
    throw new Error(
      `Missing required configuration: ${env.missing.join(", ")}. ` +
        "See .env.example.",
    );
  }
  return env.env;
}

async function connect() {
  const env = requireEnv();
  const deployment = loadDeployment();
  if (deployment === null) {
    throw new Error(
      `No Settings instance (${DEPLOYMENT_FILE} missing). Launch one first: ` +
        "npx tsx src/cli.ts settings-init",
    );
  }
  return createGiftCardContractFromEnv({ env, deployment });
}

async function settingsInit(applyDelay: number): Promise<void> {
  const env = requireEnv();
  const { wallet, provider } = await createWalletFromEnv(env);

  // On a local devnet, top the wallet up from the faucet so a fresh wallet has
  // funds + collateral. Amount is in ADA. No-op (and not needed) on Blockfrost.
  const address = await wallet.getChangeAddress();
  if (await topupOnDevnet(provider, address, "10000")) {
    console.log(`Funded ${address.slice(0, 20)}. from the devnet faucet.`);
  }

  const { built, deployment } = await launchSettings({
    provider,
    wallet,
    network: await resolveNetwork(env, provider),
    applyDelay,
  });
  await built.sign();
  await built.submit();
  const { txHash } = built;
  await waitForTx(provider, txHash, address);
  saveDeployment(deployment);

  console.log("Settings launched with pause_protocol = false.");
  console.log(`  tx: ${txHash}`);
  console.log(`  saved to ${DEPLOYMENT_FILE}; gift cards are bound to it.`);
}

async function setPaused(paused: boolean): Promise<void> {
  const { settings, provider, wallet } = await connect();
  const address = await wallet.getChangeAddress();

  // The settings validator rejects a proposal that doesn't change the value.
  const state = await settings.read();
  if (state.paused === paused && state.pending === null) {
    console.log(`Already pause_protocol = ${paused}; nothing to do.`);
    return;
  }

  let applyAfter: number;
  if (state.pending?.paused === paused) {
    applyAfter = state.pending.applyAfter;
    console.log(`pause_protocol = ${paused} is already proposed; applying it.`);
  } else {
    const proposal = await settings.proposePaused(paused);
    await proposal.built.sign();
    await proposal.built.submit();
    const proposeTx = proposal.built.txHash;
    console.log(`Proposed pause_protocol = ${paused}.`);
    console.log(`  tx: ${proposeTx}`);
    await waitForTx(provider, proposeTx, address);
    applyAfter = proposal.applyAfter;
  }

  console.log(`Waiting until ${new Date(applyAfter).toISOString()} to apply it.`);
  await waitUntil(provider, applyAfter);

  const apply = await settings.apply();
  await apply.sign();
  await apply.submit();
  const applyTx = apply.txHash;
  await waitForTx(provider, applyTx, address);
  console.log(`Applied: pause_protocol = ${paused}.`);
  console.log(`  tx: ${applyTx}`);
}

async function create(tokenName: string, lovelace: string): Promise<void> {
  const { contract, wallet, provider } = await connect();

  const address = await wallet.getChangeAddress();
  const topped = await topupOnDevnet(provider, address, "10000"); // 10,000 ADA
  if (topped) console.log(`Funded ${address.slice(0, 20)}. from the devnet faucet.`);

  const built = await contract.createGiftCard(tokenName, { lovelace: BigInt(lovelace) });
  await built.sign(); // the wallet signs
  await built.submit();
  const { txHash } = built;
  await waitForTx(provider, txHash, address);

  console.log(`Gift card "${tokenName}" created.`);
  console.log(`  tx: ${txHash}`);
  console.log("Redeem it with:");
  console.log(`  npx tsx src/cli.ts redeem ${txHash}`);
}

async function redeem(createTxHash: string): Promise<void> {
  const { contract, provider, wallet } = await connect();

  const giftCardUtxo = await contract.getGiftCardUtxo(createTxHash);
  if (giftCardUtxo === undefined) {
    throw new Error(
      `No gift-card UTxO (output with an inline datum) found in tx ${createTxHash}.`,
    );
  }

  const built = await contract.redeemGiftCard(giftCardUtxo);
  await built.sign();
  await built.submit();
  const { txHash } = built;
  await waitForTx(provider, txHash, await wallet.getChangeAddress());

  console.log("Gift card redeemed; assets released to your wallet.");
  console.log(`  tx: ${txHash}`);
}

// ---------------------------------------------------------------------------
// Latch loans
// ---------------------------------------------------------------------------

async function connectLatch() {
  const env = requireEnv();
  const deployment = loadDeployment();
  if (deployment === null) {
    throw new Error(
      `No Settings instance (${DEPLOYMENT_FILE} missing). Launch one first: ` +
        "npx tsx src/cli.ts settings-init",
    );
  }
  return createLatchContractFromEnv({ env, deployment });
}

function describeLoan({ utxo, datum }: LoanUtxo, gracePeriodMs: number): string {
  const t = datum.terms;
  const ada = (l: bigint) => `${Number(l) / 1_000_000} ADA`;
  const head =
    `${utxo.input.txHash}#${utxo.input.outputIndex}  ${datum.state.toUpperCase()}\n` +
    `  principal ${ada(t.principal)}, repay ${ada(t.repayment)} ` +
    `(${impliedApr(t).toFixed(1)}% APR) over ${Number(t.durationMs) / 3_600_000} h\n` +
    `  collateral ${t.collateralQuantity} x ${t.collateralPolicy}.${t.collateralName}\n` +
    `  lender ${t.lender}`;
  if (datum.state !== "active") return head;
  const graceDeadline = datum.dueAt + BigInt(gracePeriodMs);
  return (
    `${head}\n  borrower ${datum.borrower}, due ${new Date(Number(datum.dueAt)).toISOString()}` +
    `, repay until ${new Date(Number(graceDeadline)).toISOString()} (grace period)`
  );
}

async function findLoan(latch: Awaited<ReturnType<typeof connectLatch>>["latch"], ref: string) {
  const [txHash, index] = ref.split("#");
  const loans = await latch.listLoans();
  const found = loans.find(
    (l) => l.utxo.input.txHash === txHash && l.utxo.input.outputIndex === Number(index ?? 0),
  );
  if (found === undefined) throw new Error(`No Latch loan at ${ref}. List them with: loans`);
  return found;
}

async function submit(
  built: { sign(): Promise<unknown>; submit(): Promise<unknown>; txHash: string },
  provider: Awaited<ReturnType<typeof connectLatch>>["provider"],
  address: string,
): Promise<string> {
  await built.sign();
  await built.submit();
  await waitForTx(provider, built.txHash, address);
  return built.txHash;
}

async function mintDemoTokenCommand(args: string[]): Promise<void> {
  const quantityText = args[0] ?? "1000";
  if (!/^\d+$/.test(quantityText) || BigInt(quantityText) <= 0n) {
    throw new Error("usage: mint-demo-token [quantity] (a whole number greater than 0)");
  }
  const quantity = BigInt(quantityText);
  // No Settings instance is needed: this is a plain native-script mint.
  const env = requireEnv();
  const { wallet, provider } = await createWalletFromEnv(env);
  const address = await wallet.getChangeAddress();
  if (await topupOnDevnet(provider, address, "10000")) {
    console.log(`Funded ${address.slice(0, 20)}. from the devnet faucet.`);
  }
  const network = await resolveNetwork(env, provider);
  const token = await mintDemoToken({ provider, wallet, network, quantity });
  console.log(`Minted ${quantity} demo tokens (test asset, not part of the Latch protocol).`);
  console.log(`  tx:         ${token.txHash}`);
  console.log(`  policy id:  ${token.policyId}`);
  console.log(`  asset name: ${token.assetName} (hex)`);
  console.log(`  unit:       ${token.unit}`);
  console.log("Use it as collateral in an offer:");
  console.log(
    `  npx tsx src/cli.ts offer 50000000 55000000 86400000 ${token.unit} ${quantity}`,
  );
}

async function latchCommand(command: string, args: string[]): Promise<void> {
  const { latch, wallet, provider } = await connectLatch();
  const address = await wallet.getChangeAddress();

  switch (command) {
    case "loans": {
      const loans = await latch.listLoans();
      console.log(`Latch script: ${latch.scriptAddress}`);
      console.log(
        `Protocol parameters: fee ${latch.fees.feeBps} bps, grace ${latch.gracePeriodMs} ms`,
      );
      if (loans.length === 0) console.log("No offers or loans.");
      for (const loan of loans) console.log(describeLoan(loan, latch.gracePeriodMs));
      return;
    }
    case "offer": {
      if (args.length < 5) {
        throw new Error(
          "usage: offer <principalLovelace> <repaymentLovelace> <durationMs> <collateralUnit> <quantity>",
        );
      }
      if (await topupOnDevnet(provider, address, "10000")) {
        console.log(`Funded ${address.slice(0, 20)}. from the devnet faucet.`);
      }
      const { built, terms } = await latch.createOffer({
        principal: BigInt(args[0]!),
        repayment: BigInt(args[1]!),
        durationMs: BigInt(args[2]!),
        collateralUnit: args[3]!,
        collateralQuantity: BigInt(args[4]!),
      });
      const txHash = await submit(built, provider, address);
      console.log(`Offer ${terms.offerId} posted.`);
      console.log(`  tx: ${txHash}`);
      console.log(`Accept it with:  npx tsx src/cli.ts accept ${txHash}#0`);
      return;
    }
    case "accept":
    case "repay":
    case "claim":
    case "cancel": {
      if (args.length < 1) throw new Error(`usage: ${command} <txHash>#<outputIndex>`);
      const { utxo } = await findLoan(latch, args[0]!);
      if (command === "accept") {
        const { built, dueAt } = await latch.acceptOffer(utxo);
        const txHash = await submit(built, provider, address);
        const graceDeadline = dueAt + BigInt(latch.gracePeriodMs);
        console.log(`Loan accepted; due ${new Date(Number(dueAt)).toISOString()}.`);
        console.log(
          `Repay until ${new Date(Number(graceDeadline)).toISOString()} (due time plus the grace period).`,
        );
        console.log(`  tx: ${txHash}`);
        console.log(`Repay it with:  npx tsx src/cli.ts repay ${txHash}#0`);
        return;
      }
      const built =
        command === "repay"
          ? await latch.repay(utxo)
          : command === "claim"
            ? await latch.claimDefault(utxo)
            : await latch.cancelOffer(utxo);
      const txHash = await submit(built, provider, address);
      const done = { repay: "Loan repaid", claim: "Collateral claimed", cancel: "Offer cancelled" }[
        command
      ];
      console.log(`${done}.`);
      console.log(`  tx: ${txHash}`);
      return;
    }
  }
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);

  switch (command) {
    case undefined:
    case "status":
      await printStatus();
      break;
    case "settings-init": {
      const delay = Number(args[0] ?? "0");
      if (!Number.isSafeInteger(delay) || delay < 0) {
        throw new Error("usage: settings-init [applyDelayMs]");
      }
      await settingsInit(delay);
      break;
    }
    case "pause":
      await setPaused(true);
      break;
    case "unpause":
      await setPaused(false);
      break;
    case "create":
      if (args.length < 2) {
        throw new Error("usage: create <tokenName> <lovelace>");
      }
      await create(args[0]!, args[1]!);
      break;
    case "redeem":
      if (args.length < 1) {
        throw new Error("usage: redeem <createTxHash>");
      }
      await redeem(args[0]!);
      break;
    case "mint-demo-token":
      await mintDemoTokenCommand(args);
      break;
    case "loans":
    case "offer":
    case "accept":
    case "repay":
    case "claim":
    case "cancel":
      await latchCommand(command, args);
      break;
    default:
      throw new Error(
        `Unknown command "${command}". ` +
          "Use: status | settings-init | pause | unpause | create | redeem | " +
          "mint-demo-token | loans | offer | accept | repay | claim | cancel",
      );
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});

