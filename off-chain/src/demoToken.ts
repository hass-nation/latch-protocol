import {
  deserializeAddress,
  ForgeScript,
  mint,
  resolveNativeScriptHash,
  stringToHex,
  TxBuilder,
  type MeshWallet,
  type NetworkInput,
} from "@meshsdk/core";

import type { ChainProvider } from "./node.js";
import { waitForTx } from "./node.js";

// Demo-only helper: mint a throwaway native asset to use as Latch collateral
// on a testnet or a devnet. It is NOT part of the Latch protocol and has no
// value. The asset's minting policy is a native script locked to the wallet's
// payment key, so the wallet can mint more later if it needs to.

const DEFAULT_QUANTITY = 1_000n;
const DEFAULT_NAME = "LATCHDEMO";

export type MintDemoTokenOptions = {
  provider: ChainProvider;
  wallet: MeshWallet;
  network: NetworkInput;
  /** How many whole tokens to mint (default 1000). */
  quantity?: bigint;
  /** Token name as UTF-8 text, 1-32 bytes (default "LATCHDEMO"). */
  name?: string;
};

export type MintedDemoToken = {
  txHash: string;
  policyId: string;
  /** Asset name as hex. */
  assetName: string;
  /** Policy id followed by the hex asset name: the unit the Latch builders take. */
  unit: string;
};

/**
 * Mint `quantity` demo tokens to the wallet and wait for the transaction to be
 * indexed. Returns the unit to pass as `collateralUnit` to `createOffer`.
 */
export async function mintDemoToken(
  options: MintDemoTokenOptions,
): Promise<MintedDemoToken> {
  const { provider, wallet, network } = options;
  const quantity = options.quantity ?? DEFAULT_QUANTITY;
  if (quantity <= 0n) throw new Error("Demo token quantity must be greater than 0.");

  const name = options.name ?? DEFAULT_NAME;
  const assetName = stringToHex(name);
  if (assetName.length === 0 || assetName.length > 64) {
    throw new Error("Demo token name must be 1 to 32 bytes.");
  }

  const address = await wallet.getChangeAddress();
  const { pubKeyHash } = deserializeAddress(address);
  if (!pubKeyHash) {
    throw new Error("The wallet's change address has no payment key.");
  }

  // A native script requiring the wallet's payment key signature. ForgeScript
  // returns the script as CBOR hex; the policy id is the hash of the equivalent
  // one-signature native script.
  const forgingScript = ForgeScript.withOneSignature(address);
  const policyId = resolveNativeScriptHash({ type: "sig", keyHash: pubKeyHash });
  const unit = policyId + assetName;

  // One provider object for the wallet and the builder, so Mesh's UTxO cache is
  // cleared by the submission (see src/node.ts).
  const builder = new TxBuilder({ network, provider });
  const built = await builder.build(
    [mint.native({ script: forgingScript, assets: { [assetName]: quantity }, label: "demoToken" })],
    { payer: wallet },
  );
  await built.sign();
  await built.submit();
  await waitForTx(provider, built.txHash, address);

  return { txHash: built.txHash, policyId, assetName, unit };
}
