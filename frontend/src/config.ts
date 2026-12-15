import { settingsRefFor } from "latch-protocol-off-chain";
import type { SettingsDeployment, SettingsRef } from "latch-protocol-off-chain";

// Everything the frontend needs from the environment. The blueprint is not
// here: the off-chain package compiles it in at build time, which is the
// interface contract between these two components.
const env = import.meta.env;

export type NetworkName = "preview" | "preprod";

export const NETWORK: NetworkName =
  (env.VITE_NETWORK ?? "preprod").trim() === "preview" ? "preview" : "preprod";

/** Preview and preprod are both testnets, so both use network id 0. */
export const NETWORK_ID: 0 | 1 = 0;

export const BLOCKFROST_PROJECT_ID = (env.VITE_BLOCKFROST_PROJECT_ID ?? "").trim();

/** No provider key: show clearly labelled sample rows instead of the chain. */
export const SAMPLE_MODE = BLOCKFROST_PROJECT_ID === "";

const HEX_64 = /^[0-9a-f]{64}$/i;
const HEX_56 = /^[0-9a-f]{56}$/i;

const seedTxHash = (env.VITE_SETTINGS_SEED_TXHASH ?? "").trim();
const authKeyHash = (env.VITE_SETTINGS_AUTH_KEY_HASH ?? "").trim();
const seedIndex = Number(env.VITE_SETTINGS_SEED_INDEX ?? "0");
const applyDelay = Number(env.VITE_SETTINGS_APPLY_DELAY ?? "0");

// Presence is not enough: a malformed seed or key would derive a valid-looking
// script address for a Settings instance that does not exist, and the app would
// read an empty market. Reject bad shapes before they reach a builder.
const settingsProblems: string[] = [];
if (seedTxHash !== "" && !HEX_64.test(seedTxHash)) {
  settingsProblems.push("VITE_SETTINGS_SEED_TXHASH must be a 64-character hex transaction hash");
}
if (authKeyHash !== "" && !HEX_56.test(authKeyHash)) {
  settingsProblems.push("VITE_SETTINGS_AUTH_KEY_HASH must be a 56-character hex key hash");
}
if (!Number.isSafeInteger(seedIndex) || seedIndex < 0) {
  settingsProblems.push("VITE_SETTINGS_SEED_INDEX must be a non-negative whole number");
}
if (!Number.isSafeInteger(applyDelay) || applyDelay < 0) {
  settingsProblems.push("VITE_SETTINGS_APPLY_DELAY must be a non-negative whole number of ms");
}

const settingsPresent = seedTxHash !== "" && authKeyHash !== "";

// Mesh derives the Blockfrost base URL from the first seven characters of the
// project id, so a key for another network would read that network while the UI
// and every built address say this one.
const keyNetwork = BLOCKFROST_PROJECT_ID.slice(0, 7).toLowerCase();
const providerProblems =
  !SAMPLE_MODE && keyNetwork !== NETWORK
    ? [`VITE_BLOCKFROST_PROJECT_ID must be a ${NETWORK} project id (it starts with "${NETWORK}")`]
    : [];

export const SETTINGS_DEPLOYMENT: SettingsDeployment | null =
  !settingsPresent || settingsProblems.length > 0
    ? null
    : {
        seedUtxo: { txHash: seedTxHash, outputIndex: seedIndex },
        authKeyHash,
        applyDelay,
      };

export const SETTINGS_REF: SettingsRef | null =
  SETTINGS_DEPLOYMENT === null ? null : settingsRefFor(SETTINGS_DEPLOYMENT, NETWORK_ID);

/** What a live run still needs. Empty in sample mode, which needs nothing. */
export const MISSING_CONFIG: string[] = SAMPLE_MODE
  ? []
  : [
      ...(settingsPresent
        ? []
        : ["VITE_SETTINGS_SEED_TXHASH and VITE_SETTINGS_AUTH_KEY_HASH"]),
      ...providerProblems,
      ...settingsProblems,
    ];

export const CONFIG_PROBLEM: string | null =
  MISSING_CONFIG.length === 0
    ? null
    : `Fix the frontend configuration: ${MISSING_CONFIG.join("; ")}. ` +
      "Copy the values from off-chain/settings.json into frontend/.env.local (see .env.example).";

export const explorerTx = (hash: string) =>
  `https://${NETWORK}.cardanoscan.io/transaction/${hash}`;

export const explorerAddress = (address: string) =>
  `https://${NETWORK}.cardanoscan.io/address/${address}`;
