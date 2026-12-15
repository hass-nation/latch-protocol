import {
  applyParamsToScript,
  resolveScriptHash,
  scriptAddress,
  serializeAddressObj,
} from "@meshsdk/core";

import {
  bundledBlueprint,
  findValidator,
  LANGUAGE_VERSION,
  type Blueprint,
  type SettingsRef,
} from "./contract.js";
import {
  deriveOfferPolicy,
  latchValidatorParams,
  MAX_FEE_BPS,
  MAX_GRACE_PERIOD_MS,
  type ProtocolFees,
} from "./latch.js";
import {
  MIN_GOVERNANCE_DELAY_MS,
  settingsRefFor,
  type SettingsDeployment,
} from "./settings.js";

// Deployment record helpers for Latch.
//
// A deployment is defined by the Settings instance (seed UTxO, authority
// credential, apply delay) plus the protocol parameters applied to the Latch
// validator (treasury, fee, grace period). Those values and the bundled
// blueprint together determine every identifier. This module validates a
// manifest, re-derives the identifiers from scratch, and reports any mismatch.
// It has no Node-only dependencies, so a CI step, CLI or browser can call it.

/** The Cardano networks a Latch manifest can describe. */
export const DEPLOYMENT_NETWORK_IDS = {
  preview: 0,
  preprod: 0,
  mainnet: 1,
} as const;

export type DeploymentNetwork = keyof typeof DEPLOYMENT_NETWORK_IDS;

/** Settings deployment fields accepted in a manifest, including optional governance. */
export type ManifestSettings = {
  seedUtxo: { txHash: string; outputIndex: number };
  /** Payment key hash (key authority) or script hash (script authority). */
  authKeyHash: string;
  applyDelay: number;
  /** Authority credential kind. Defaults to "key" when omitted. */
  authKind?: "key" | "script";
  /** 2-of-3 key hashes of the governance withdrawal validator, when script auth is used. */
  governanceKeys?: string[];
};

/** Expected identifiers a deployment record publishes. */
export type ExpectedDeployment = {
  scriptHash: string;
  scriptAddress: string;
  settingsPolicyId: string;
  settingsTokenName?: string;
  settingsAddress?: string;
  offerPolicyId?: string;
};

/** A committed deployment record (see the README deployment record list). */
export type DeploymentManifest = {
  note?: string;
  network: DeploymentNetwork;
  blueprintCommit?: string;
  settings: ManifestSettings;
  protocolFees: ProtocolFees;
  gracePeriodMs: number;
  expected: ExpectedDeployment;
  deployedAt?: string;
  transactions?: Record<string, string>;
};

/** Values derived from the manifest inputs and the bundled blueprint. */
export type ComputedDeployment = {
  network: DeploymentNetwork;
  networkId: 0 | 1;
  settingsRef: SettingsRef;
  settingsPolicyId: string;
  settingsTokenName: string;
  settingsAddress: string;
  offerPolicyId: string;
  scriptHash: string;
  scriptAddress: string;
};

/** The outcome of checking a manifest against the blueprint. */
export type DeploymentCheckResult = {
  ok: boolean;
  problems: string[];
  computed: ComputedDeployment | null;
};

const HEX_56 = /^[0-9a-f]{56}$/;
const HEX_64 = /^[0-9a-f]{64}$/;
const HEX_BYTES = /^([0-9a-f]{2})*$/;

type CoreInput = {
  network: DeploymentNetwork;
  networkId: 0 | 1;
  settings: ManifestSettings;
  protocolFees: ProtocolFees;
  gracePeriodMs: number;
};

type CoreParse = { value: CoreInput | null; problems: string[] };
type ExpectedParse = { value: ExpectedDeployment | null; problems: string[] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSafeNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function parseSettings(raw: unknown, problems: string[]): ManifestSettings | null {
  if (!isRecord(raw)) {
    problems.push("settings must be an object.");
    return null;
  }
  let ok = true;
  const seed = raw.seedUtxo;
  let seedUtxo: ManifestSettings["seedUtxo"] | null = null;
  if (!isRecord(seed)) {
    problems.push("settings.seedUtxo must be an object with txHash and outputIndex.");
    ok = false;
  } else {
    if (typeof seed.txHash !== "string" || !HEX_64.test(seed.txHash)) {
      problems.push("settings.seedUtxo.txHash must be a 64-character lowercase hex transaction hash.");
      ok = false;
    }
    if (!isSafeNonNegativeInteger(seed.outputIndex)) {
      problems.push("settings.seedUtxo.outputIndex must be a non-negative whole number.");
      ok = false;
    }
    if (ok) seedUtxo = { txHash: seed.txHash as string, outputIndex: seed.outputIndex as number };
  }

  if (typeof raw.authKeyHash !== "string" || !HEX_56.test(raw.authKeyHash)) {
    problems.push("settings.authKeyHash must be a 56-character lowercase hex hash.");
    ok = false;
  }
  if (!isSafeNonNegativeInteger(raw.applyDelay)) {
    problems.push("settings.applyDelay must be a non-negative whole number of milliseconds.");
    ok = false;
  }

  let authKind: "key" | "script" | undefined;
  if (raw.authKind !== undefined) {
    if (raw.authKind !== "key" && raw.authKind !== "script") {
      problems.push('settings.authKind must be "key" or "script".');
      ok = false;
    } else {
      authKind = raw.authKind;
    }
  }

  let governanceKeys: string[] | undefined;
  if (raw.governanceKeys !== undefined) {
    if (
      !Array.isArray(raw.governanceKeys) ||
      raw.governanceKeys.length !== 3 ||
      raw.governanceKeys.some((key) => typeof key !== "string" || !HEX_56.test(key))
    ) {
      problems.push("settings.governanceKeys must be a list of three 56-character lowercase hex key hashes.");
      ok = false;
    } else if (new Set(raw.governanceKeys).size !== 3) {
      problems.push("settings.governanceKeys must contain three distinct key hashes.");
      ok = false;
    } else {
      governanceKeys = [...raw.governanceKeys] as string[];
    }
  }
  if (authKind === "script" && governanceKeys === undefined) {
    // A script credential can be configured with just its hash, but publishing
    // a governance deployment record should carry the keys that can satisfy it.
    problems.push('settings.governanceKeys is required when settings.authKind is "script".');
    ok = false;
  }
  if (governanceKeys !== undefined && authKind !== "script") {
    problems.push('settings.governanceKeys is only valid when settings.authKind is "script".');
    ok = false;
  }
  if (
    authKind === "script" &&
    isSafeNonNegativeInteger(raw.applyDelay) &&
    raw.applyDelay < MIN_GOVERNANCE_DELAY_MS
  ) {
    problems.push(
      `settings.applyDelay must be at least ${MIN_GOVERNANCE_DELAY_MS} ms for script-auth governance.`,
    );
    ok = false;
  }

  if (!ok || seedUtxo === null) return null;
  return {
    seedUtxo,
    authKeyHash: raw.authKeyHash as string,
    applyDelay: raw.applyDelay as number,
    ...(authKind === undefined ? {} : { authKind }),
    ...(governanceKeys === undefined ? {} : { governanceKeys }),
  };
}

function parseCore(raw: Record<string, unknown>, problems: string[]): CoreParse {
  const local: string[] = [];

  let network: DeploymentNetwork | null = null;
  let networkId: 0 | 1 = 0;
  if (
    typeof raw.network !== "string" ||
    !Object.prototype.hasOwnProperty.call(DEPLOYMENT_NETWORK_IDS, raw.network)
  ) {
    local.push('network must be "preview", "preprod" or "mainnet".');
  } else {
    network = raw.network as DeploymentNetwork;
    networkId = DEPLOYMENT_NETWORK_IDS[network];
  }

  const settings = parseSettings(raw.settings, local);

  let protocolFees: ProtocolFees | null = null;
  if (!isRecord(raw.protocolFees)) {
    local.push("protocolFees must be an object with feeBps and treasuryKeyHash.");
  } else {
    const feeBps = raw.protocolFees.feeBps;
    const treasury = raw.protocolFees.treasuryKeyHash;
    let ok = true;
    if (
      typeof feeBps !== "number" ||
      !Number.isSafeInteger(feeBps) ||
      feeBps < 0 ||
      feeBps > MAX_FEE_BPS
    ) {
      local.push(`protocolFees.feeBps must be a whole number from 0 to ${MAX_FEE_BPS}.`);
      ok = false;
    }
    if (typeof treasury !== "string" || !HEX_56.test(treasury)) {
      local.push("protocolFees.treasuryKeyHash must be a 56-character lowercase hex key hash.");
      ok = false;
    }
    if (ok) protocolFees = { feeBps: feeBps as number, treasuryKeyHash: treasury as string };
  }

  const gracePeriodMs = raw.gracePeriodMs;
  if (
    typeof gracePeriodMs !== "number" ||
    !Number.isSafeInteger(gracePeriodMs) ||
    gracePeriodMs < 0 ||
    gracePeriodMs > MAX_GRACE_PERIOD_MS
  ) {
    local.push(`gracePeriodMs must be a whole number from 0 to ${MAX_GRACE_PERIOD_MS}.`);
  }

  problems.push(...local);
  if (local.length > 0 || network === null || settings === null || protocolFees === null) {
    return { value: null, problems: local };
  }
  return {
    value: { network, networkId, settings, protocolFees, gracePeriodMs: gracePeriodMs as number },
    problems: [],
  };
}

function parseExpected(raw: unknown, problems: string[]): ExpectedParse {
  const local: string[] = [];
  if (!isRecord(raw)) {
    local.push("expected must be an object with the derived identifiers.");
    problems.push(...local);
    return { value: null, problems: local };
  }

  if (typeof raw.scriptHash !== "string" || !HEX_56.test(raw.scriptHash)) {
    local.push("expected.scriptHash must be a 56-character lowercase hex hash.");
  }
  if (!isNonEmptyString(raw.scriptAddress)) {
    local.push("expected.scriptAddress must be a non-empty bech32 address.");
  }
  if (typeof raw.settingsPolicyId !== "string" || !HEX_56.test(raw.settingsPolicyId)) {
    local.push("expected.settingsPolicyId must be a 56-character lowercase hex hash.");
  }
  if (
    raw.settingsTokenName !== undefined &&
    (typeof raw.settingsTokenName !== "string" ||
      raw.settingsTokenName.length === 0 ||
      !HEX_BYTES.test(raw.settingsTokenName))
  ) {
    local.push("expected.settingsTokenName must be a non-empty even-length lowercase hex asset name.");
  }
  if (raw.settingsAddress !== undefined && !isNonEmptyString(raw.settingsAddress)) {
    local.push("expected.settingsAddress must be a non-empty bech32 address.");
  }
  if (
    raw.offerPolicyId !== undefined &&
    (typeof raw.offerPolicyId !== "string" || !HEX_56.test(raw.offerPolicyId))
  ) {
    local.push("expected.offerPolicyId must be a 56-character lowercase hex policy id.");
  }
  problems.push(...local);
  if (local.length > 0) return { value: null, problems: local };
  return {
    value: {
      scriptHash: raw.scriptHash as string,
      scriptAddress: raw.scriptAddress as string,
      settingsPolicyId: raw.settingsPolicyId as string,
      ...(raw.settingsTokenName === undefined
        ? {}
        : { settingsTokenName: raw.settingsTokenName as string }),
      ...(raw.settingsAddress === undefined
        ? {}
        : { settingsAddress: raw.settingsAddress as string }),
      ...(raw.offerPolicyId === undefined
        ? {}
        : { offerPolicyId: raw.offerPolicyId as string }),
    },
    problems: [],
  };
}

function settingsDeploymentFor(settings: ManifestSettings): SettingsDeployment {
  return {
    seedUtxo: settings.seedUtxo,
    authKeyHash: settings.authKeyHash,
    applyDelay: settings.applyDelay,
    ...(settings.authKind === undefined ? {} : { authKind: settings.authKind }),
    ...(settings.governanceKeys === undefined
      ? {}
      : { governanceKeys: settings.governanceKeys as [string, string, string] }),
  };
}

function deriveComputed(core: CoreInput, blueprint: Blueprint): ComputedDeployment {
  if (core.settings.authKind === "script" && core.settings.governanceKeys !== undefined) {
    const governanceCode = findValidator(blueprint, "governance.governance.withdraw");
    const governanceCbor = applyParamsToScript(governanceCode, core.settings.governanceKeys);
    const governanceHash = resolveScriptHash(governanceCbor, LANGUAGE_VERSION);
    if (governanceHash !== core.settings.authKeyHash) {
      throw new Error(
        `settings.authKeyHash ${core.settings.authKeyHash} does not match the governance script hash ${governanceHash} derived from settings.governanceKeys.`,
      );
    }
  }
  const settingsRef = settingsRefFor(settingsDeploymentFor(core.settings), core.networkId);
  const offerPolicyId = deriveOfferPolicy(blueprint).policyId;
  const code = findValidator(blueprint, "latch.spend");
  const scriptCbor = applyParamsToScript(
    code,
    latchValidatorParams(settingsRef, core.protocolFees, core.gracePeriodMs, offerPolicyId),
  );
  const scriptHash = resolveScriptHash(scriptCbor, LANGUAGE_VERSION);
  const latchScriptAddress = serializeAddressObj(scriptAddress(scriptHash), core.networkId);

  return {
    network: core.network,
    networkId: core.networkId,
    settingsRef,
    settingsPolicyId: settingsRef.policyId,
    settingsTokenName: settingsRef.tokenName,
    settingsAddress: settingsRef.address,
    offerPolicyId,
    scriptHash,
    scriptAddress: latchScriptAddress,
  };
}

/**
 * Check a deployment manifest against the bundled blueprint. Every mismatch
 * between the declared `expected` identifiers and the values derived from the
 * manifest inputs (settings, fee, grace, treasury, offer policy) is reported.
 */
export function verifyDeploymentManifest(
  input: unknown,
  blueprint: Blueprint | null = bundledBlueprint,
): DeploymentCheckResult {
  if (!isRecord(input)) {
    return { ok: false, problems: ["Deployment manifest must be a JSON object."], computed: null };
  }
  const problems: string[] = [];
  const core = parseCore(input, problems);
  const expected = parseExpected(input.expected, problems);

  if (input.blueprintCommit !== undefined && !isNonEmptyString(input.blueprintCommit)) {
    problems.push("blueprintCommit must be a non-empty string when present.");
  }
  if (input.note !== undefined && typeof input.note !== "string") {
    problems.push("note must be a string when present.");
  }
  if (
    input.deployedAt !== undefined &&
    (typeof input.deployedAt !== "string" || Number.isNaN(Date.parse(input.deployedAt)))
  ) {
    problems.push("deployedAt must be an ISO date string when present.");
  }
  if (input.transactions !== undefined) {
    if (
      !isRecord(input.transactions) ||
      Object.values(input.transactions).some((value) => !isNonEmptyString(value))
    ) {
      problems.push("transactions must be an object whose values are non-empty strings.");
    }
  }

  let computed: ComputedDeployment | null = null;
  if (core.value !== null) {
    if (blueprint === null) {
      problems.push("No on-chain blueprint is bundled in this build; build the on-chain component first.");
    } else {
      try {
        computed = deriveComputed(core.value, blueprint);
      } catch (error) {
        problems.push(
          `Could not derive the deployment identifiers: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  if (computed !== null && expected.value !== null) {
    const comparisons: Array<[string, string | undefined, string]> = [
      ["scriptHash", expected.value.scriptHash, computed.scriptHash],
      ["scriptAddress", expected.value.scriptAddress, computed.scriptAddress],
      ["settingsPolicyId", expected.value.settingsPolicyId, computed.settingsPolicyId],
      ["settingsTokenName", expected.value.settingsTokenName, computed.settingsTokenName],
      ["settingsAddress", expected.value.settingsAddress, computed.settingsAddress],
      ["offerPolicyId", expected.value.offerPolicyId, computed.offerPolicyId],
    ];
    for (const [field, declared, derived] of comparisons) {
      if (declared !== undefined && declared !== derived) {
        problems.push(`expected.${field} is ${declared}, but the manifest inputs derive ${derived}.`);
      }
    }
  }

  return { ok: problems.length === 0, problems, computed };
}

/** Inputs needed to derive every identifier of a deployment. */
export type DeploymentInputs = {
  network: DeploymentNetwork;
  settings: ManifestSettings;
  protocolFees: ProtocolFees;
  gracePeriodMs: number;
};

/**
 * Derive every deployment identifier from its inputs and the bundled blueprint.
 * Throws an Error listing the invalid inputs if any are out of range or shaped
 * wrongly, or if no blueprint is bundled.
 */
export function computeDeployment(
  input: DeploymentInputs,
  blueprint: Blueprint | null = bundledBlueprint,
): ComputedDeployment {
  const problems: string[] = [];
  const raw = {
    network: input.network,
    settings: input.settings,
    protocolFees: input.protocolFees,
    gracePeriodMs: input.gracePeriodMs,
  };
  const core = parseCore(raw, problems);
  if (core.value === null) throw new Error(problems.join(" "));
  if (blueprint === null) {
    throw new Error("No on-chain blueprint is bundled in this build; build the on-chain component first.");
  }
  return deriveComputed(core.value, blueprint);
}

/**
 * Build a complete manifest from deployment inputs and the bundled blueprint.
 * Useful for tests and for turning a verified deployment into a record.
 */
export function buildDeploymentManifest(
  input: DeploymentInputs & {
    note?: string;
    blueprintCommit?: string;
    deployedAt?: string;
    transactions?: Record<string, string>;
  },
  blueprint: Blueprint | null = bundledBlueprint,
): DeploymentManifest {
  const computed = computeDeployment(input, blueprint);
  const manifest: DeploymentManifest = {
    ...(input.note === undefined ? {} : { note: input.note }),
    network: input.network,
    ...(input.blueprintCommit === undefined ? {} : { blueprintCommit: input.blueprintCommit }),
    settings: input.settings,
    protocolFees: input.protocolFees,
    gracePeriodMs: input.gracePeriodMs,
    expected: {
      scriptHash: computed.scriptHash,
      scriptAddress: computed.scriptAddress,
      settingsPolicyId: computed.settingsPolicyId,
      settingsTokenName: computed.settingsTokenName,
      settingsAddress: computed.settingsAddress,
      offerPolicyId: computed.offerPolicyId,
    },
    ...(input.deployedAt === undefined ? {} : { deployedAt: input.deployedAt }),
    ...(input.transactions === undefined ? {} : { transactions: input.transactions }),
  };
  return manifest;
}
