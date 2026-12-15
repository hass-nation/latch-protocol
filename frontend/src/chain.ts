import {
  BlockfrostProvider,
  pubKeyAddress,
  serializeAddressObj,
  type BuiltTx,
  type Payer,
} from "@meshsdk/core";
import {
  decodeSettings,
  findSettingsUtxo,
  LatchContract,
} from "latch-protocol-off-chain";

import {
  BLOCKFROST_BASE_URL,
  BLOCKFROST_PROJECT_ID,
  GRACE_MS,
  NETWORK,
  NETWORK_ID,
  PROTOCOL_FEES,
  SETTINGS_REF,
} from "./config";

// Chain wiring for the browser. Same builders, provider and Settings contract
// the CLI uses (off-chain/src/latch.ts); the only difference is the payer: a
// CIP-30 BrowserWallet instead of a mnemonic wallet.

let provider: BlockfrostProvider | null = null;

export function chainProvider(): BlockfrostProvider {
  if (provider === null) {
    if (BLOCKFROST_BASE_URL !== "") {
      // Mesh treats a full URL as a custom Blockfrost-compatible endpoint. A
      // relative path (a same-origin proxy) is resolved against the page.
      const url = /^https?:\/\//i.test(BLOCKFROST_BASE_URL)
        ? BLOCKFROST_BASE_URL
        : new URL(BLOCKFROST_BASE_URL, window.location.origin).toString();
      provider = new BlockfrostProvider(url);
    } else {
      provider = new BlockfrostProvider(BLOCKFROST_PROJECT_ID);
    }
  }
  return provider;
}

/**
 * The payer used for reads before a wallet is connected. A read never touches
 * the change address, but the builder type requires one.
 */
export const READ_ONLY_PAYER: Payer = {
  changeAddress: serializeAddressObj(pubKeyAddress("00".repeat(28)), NETWORK_ID),
  utxos: [],
};

export function latchFor(wallet: Payer): LatchContract {
  if (SETTINGS_REF === null) {
    throw new Error("No Settings instance configured. See frontend/.env.example.");
  }
  return new LatchContract({
    provider: chainProvider(),
    network: NETWORK,
    wallet,
    settings: SETTINGS_REF,
    protocolFees: PROTOCOL_FEES,
    gracePeriodMs: GRACE_MS,
  });
}

/**
 * The Settings pause flag, read without a wallet. Reading the UTxO directly
 * avoids giving ProtocolSettings a signing wallet just to display a status.
 */
export async function readPaused(): Promise<boolean> {
  if (SETTINGS_REF === null) {
    throw new Error("No Settings instance configured. See frontend/.env.example.");
  }
  const utxo = await findSettingsUtxo(chainProvider(), SETTINGS_REF);
  if (utxo?.output.plutusData === undefined) {
    throw new Error(
      `Settings UTxO not found at ${SETTINGS_REF.address}. ` +
        "Launch it first: just -f off-chain/Justfile settings-init",
    );
  }
  return decodeSettings(utxo.output.plutusData).state.paused;
}

const pause = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms));

/** Wait (bounded) until the indexer serves the transaction's outputs. */
export async function waitForTx(txHash: string, timeoutMs = 90_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if ((await chainProvider().fetchUTxOs(txHash)).length > 0) return true;
    } catch {
      // Not indexed yet.
    }
    await pause(2_500);
  }
  return false;
}

/** Ask the wallet to sign, submit, then wait briefly for inclusion. */
export async function signAndSubmit(
  built: BuiltTx,
  onSubmitted?: (txHash: string) => void,
): Promise<{ txHash: string; confirmed: boolean }> {
  await built.sign();
  await built.submit();
  onSubmitted?.(built.txHash);
  return { txHash: built.txHash, confirmed: await waitForTx(built.txHash) };
}
