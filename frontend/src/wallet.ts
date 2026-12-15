import { BrowserWallet, deserializeAddress } from "@meshsdk/core";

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

export type InstalledWallet = { name: string; icon: string; version: string };

const HEX_56 = /^[0-9a-f]{56}$/i;

/** Wallets the browser exposes through CIP-30 (window.cardano). */
export async function installedWallets(): Promise<InstalledWallet[]> {
  const wallets = await BrowserWallet.getInstalledWallets();
  return wallets.map((wallet) => {
    const read = wallet as { name?: string; icon?: string; version?: string };
    return {
      name: read.name ?? "wallet",
      icon: read.icon ?? "",
      version: read.version ?? "",
    };
  });
}

export async function connectWallet(name: string): Promise<Session> {
  const wallet = await BrowserWallet.enable(name);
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
    name,
    wallet,
    address,
    keyHash: pubKeyHash,
    stakeKeyHash,
    networkId: await wallet.getNetworkId(),
  };
}
