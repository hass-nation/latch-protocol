import type { BrowserWallet } from "@meshsdk/core";

/** A connected CIP-30 wallet: the payer every Latch builder signs with. */
export type Session = {
  name: string;
  wallet: BrowserWallet;
  address: string;
  /** Payment key hash; identifies the lender or borrower on chain. */
  keyHash: string;
  /** Key stake credential hash of the change address, or null if it has none. */
  stakeKeyHash: string | null;
  /** CIP-30 network id: 0 for testnets, 1 for mainnet. */
  networkId: number;
};

export type InstalledWallet = { id: string; name: string; icon: string; version: string };

const HEX_56 = /^[0-9a-f]{56}$/i;

/**
 * Wallets the browser exposes through CIP-30 (window.cardano). Discovered
 * directly so rendering the header does not load the Mesh wallet bundle; Mesh
 * is imported only when the user connects.
 */
export async function installedWallets(): Promise<InstalledWallet[]> {
  const cardano = (globalThis as { cardano?: Record<string, unknown> }).cardano;
  if (cardano === undefined || cardano === null) return [];
  const wallets: InstalledWallet[] = [];
  for (const key of Object.keys(cardano)) {
    try {
      const wallet = cardano[key] as
        | { name?: unknown; icon?: unknown; apiVersion?: unknown }
        | undefined;
      if (wallet === undefined) continue;
      if (wallet.name === undefined) continue;
      if (wallet.icon === undefined) continue;
      if (wallet.apiVersion === undefined) continue;
      // BrowserWallet.enable() resolves window.cardano[id], not the display name.
      // Mesh labels the nufiSnap key "MetaMask"; keep that display convention.
      const name = key === "nufiSnap" ? "MetaMask" : wallet.name;
      wallets.push({
        id: key,
        name: typeof name === "string" && name !== "" ? name : key,
        icon: typeof wallet.icon === "string" ? wallet.icon : "",
        version: typeof wallet.apiVersion === "string" ? wallet.apiVersion : "",
      });
    } catch {
      // A broken wallet extension object must not hide the others.
    }
  }
  return wallets;
}

export async function connectWallet(walletId: string, displayName = walletId): Promise<Session> {
  const { BrowserWallet, deserializeAddress } = await import("@meshsdk/core");
  const wallet = await BrowserWallet.enable(walletId);
  const address = await wallet.getChangeAddress();
  const { pubKeyHash, stakeCredentialHash } = deserializeAddress(address);
  if (!pubKeyHash) {
    throw new Error("This wallet has no payment key; Latch needs a key-based wallet.");
  }
  const stakeKeyHash =
    typeof stakeCredentialHash === "string" && HEX_56.test(stakeCredentialHash)
      ? stakeCredentialHash
      : null;
  return {
    name: displayName,
    wallet,
    address,
    keyHash: pubKeyHash,
    stakeKeyHash,
    networkId: await wallet.getNetworkId(),
  };
}
