import {
  DEFAULT_GRACE_PERIOD_MS,
  DEFAULT_PROTOCOL_FEES,
  MAX_FEE_BPS,
  MAX_GRACE_PERIOD_MS,
} from "latch-protocol-off-chain/math";
import type { ProtocolFees } from "latch-protocol-off-chain/math";
import type { SettingsDeployment } from "latch-protocol-off-chain";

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

/**
 * Blockfrost-compatible base URL, typically a same-origin proxy that adds the
 * project id server-side so the key never enters this bundle. A relative URL
 * (for example `/api/blockfrost/`) is resolved against the page origin in
 * chainProvider().
 */
export const BLOCKFROST_BASE_URL = (env.VITE_BLOCKFROST_BASE_URL ?? "").trim();

/** Neither a project id nor a proxy URL: show clearly labelled sample rows. */
export const SAMPLE_MODE = BLOCKFROST_PROJECT_ID === "" && BLOCKFROST_BASE_URL === "";

const HEX_64 = /^[0-9a-f]{64}$/i;
const HEX_56 = /^[0-9a-f]{56}$/i;
const ZERO_HASH = "00".repeat(28);

const seedTxHash = (env.VITE_SETTINGS_SEED_TXHASH ?? "").trim();
const authKeyHash = (env.VITE_SETTINGS_AUTH_KEY_HASH ?? "").trim();
const authKindRaw = (env.VITE_SETTINGS_AUTH_KIND ?? "").trim().toLowerCase();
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
if (authKindRaw !== "" && authKindRaw !== "key" && authKindRaw !== "script") {
  settingsProblems.push('VITE_SETTINGS_AUTH_KIND must be "key" (default) or "script"');
}
if (!Number.isSafeInteger(seedIndex) || seedIndex < 0) {
  settingsProblems.push("VITE_SETTINGS_SEED_INDEX must be a non-negative whole number");
}
if (!Number.isSafeInteger(applyDelay) || applyDelay < 0) {
  settingsProblems.push("VITE_SETTINGS_APPLY_DELAY must be a non-negative whole number of ms");
}

const settingsPresent = seedTxHash !== "" && authKeyHash !== "";

// Mesh derives the Blockfrost base URL from the first seven characters of a
// project id, so a key for another network would read that network while the
// UI and every built address say this one. A proxy URL has no such prefix; its
// operator is responsible for serving the network this app is built for.
const providerProblems: string[] = [];
if (BLOCKFROST_PROJECT_ID !== "" && BLOCKFROST_BASE_URL !== "") {
  providerProblems.push(
    "Set either VITE_BLOCKFROST_PROJECT_ID or VITE_BLOCKFROST_BASE_URL, not both",
  );
} else if (BLOCKFROST_PROJECT_ID !== "") {
  const keyNetwork = BLOCKFROST_PROJECT_ID.slice(0, 7).toLowerCase();
  if (keyNetwork !== NETWORK) {
    providerProblems.push(
      `VITE_BLOCKFROST_PROJECT_ID must be a ${NETWORK} project id (it starts with "${NETWORK}")`,
    );
  }
} else if (BLOCKFROST_BASE_URL !== "" && !/^(https?:\/\/|\/)/i.test(BLOCKFROST_BASE_URL)) {
  providerProblems.push("VITE_BLOCKFROST_BASE_URL must start with https:// or /");
}

// Script parameters. The validator is parameterised by the Settings policy and
// token name, the treasury key hash, the fee in basis points and the grace
// period, so all of them change the script address. The frontend, the CLI and
// the deployment must agree on these values.
const feeBpsRaw = (env.VITE_PROTOCOL_FEE_BPS ?? "").trim();
const treasuryRaw = (env.VITE_TREASURY_KEY_HASH ?? "").trim().toLowerCase();
const graceRaw = (env.VITE_GRACE_PERIOD_MS ?? "").trim();

const parsedFeeBps = feeBpsRaw === "" ? DEFAULT_PROTOCOL_FEES.feeBps : Number(feeBpsRaw);
const parsedGrace = graceRaw === "" ? DEFAULT_GRACE_PERIOD_MS : Number(graceRaw);
const feeBpsValid =
  Number.isSafeInteger(parsedFeeBps) && parsedFeeBps >= 0 && parsedFeeBps <= MAX_FEE_BPS;
const graceValid =
  Number.isSafeInteger(parsedGrace) && parsedGrace >= 0 && parsedGrace <= MAX_GRACE_PERIOD_MS;

const protocolProblems: string[] = [];
if (!feeBpsValid) {
  protocolProblems.push(`VITE_PROTOCOL_FEE_BPS must be a whole number from 0 to ${MAX_FEE_BPS}`);
}
if (!graceValid) {
  protocolProblems.push(
    `VITE_GRACE_PERIOD_MS must be a whole number from 0 to ${MAX_GRACE_PERIOD_MS}`,
  );
}
if (treasuryRaw !== "" && !HEX_56.test(treasuryRaw)) {
  protocolProblems.push("VITE_TREASURY_KEY_HASH must be a 56-character hex key hash");
}
if (feeBpsValid && parsedFeeBps > 0 && treasuryRaw === "") {
  protocolProblems.push(
    "VITE_TREASURY_KEY_HASH is required when VITE_PROTOCOL_FEE_BPS is greater than 0",
  );
}

// In sample mode nothing is built or submitted, so use the documented defaults
// and ignore stray values: the page must always render.
export const PROTOCOL_FEES: ProtocolFees = SAMPLE_MODE
  ? DEFAULT_PROTOCOL_FEES
  : {
      feeBps: feeBpsValid ? parsedFeeBps : DEFAULT_PROTOCOL_FEES.feeBps,
      treasuryKeyHash: HEX_56.test(treasuryRaw) ? treasuryRaw : ZERO_HASH,
    };

/** Fee in basis points of the repayment; 0 means the fee is off. */
export const FEE_BPS = PROTOCOL_FEES.feeBps;

/** Grace window after the due time, in milliseconds. */
export const GRACE_MS: number = SAMPLE_MODE
  ? DEFAULT_GRACE_PERIOD_MS
  : graceValid
    ? parsedGrace
    : DEFAULT_GRACE_PERIOD_MS;

/**
 * "key" is the default single-key Settings deployment. "script" means the
 * deployment's auth key hash is a 2-of-3 governance script hash (the browser
 * only reads Settings, so it needs the kind and hash, not the three keys).
 */
export const SETTINGS_AUTH_KIND: "key" | "script" =
  authKindRaw === "script" ? "script" : "key";

export const SETTINGS_DEPLOYMENT: SettingsDeployment | null =
  !settingsPresent || settingsProblems.length > 0
    ? null
    : {
        seedUtxo: { txHash: seedTxHash, outputIndex: seedIndex },
        authKeyHash,
        applyDelay,
        authKind: SETTINGS_AUTH_KIND,
      };

/** What a live run still needs. Empty in sample mode, which needs nothing. */
export const MISSING_CONFIG: string[] = SAMPLE_MODE
  ? []
  : [
      ...(settingsPresent
        ? []
        : ["VITE_SETTINGS_SEED_TXHASH and VITE_SETTINGS_AUTH_KEY_HASH"]),
      ...providerProblems,
      ...settingsProblems,
      ...protocolProblems,
    ];

export const CONFIG_PROBLEM: string | null =
  MISSING_CONFIG.length === 0
    ? null
    : `Fix the frontend configuration: ${MISSING_CONFIG.join("; ")}. ` +
      "Copy the Settings values from off-chain/settings.json into frontend/.env.local; see frontend/.env.example.";

export const explorerTx = (hash: string) =>
  `https://${NETWORK}.cardanoscan.io/transaction/${hash}`;

export const explorerAddress = (address: string) =>
  `https://${NETWORK}.cardanoscan.io/address/${address}`;
