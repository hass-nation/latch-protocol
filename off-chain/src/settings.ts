import {
  applyParamsToScript,
  type BuiltTx,
  type Data,
  deserializeAddress,
  deserializeDatum,
  guard,
  type IFetcher,
  mConStr0,
  mConStr1,
  networkConfig,
  type NetworkInput,
  type PartEntry,
  resolveScriptHash,
  toMeshUtxo,
  TxBuilder,
  type TxWallet,
  type UTxO,
} from "@meshsdk/core";
import {
  applyParts,
  type Credential,
  launchParts,
  proposalTiming,
  proposeParts,
  type ScriptAuthorizer,
  SETTINGS_TOKEN_NAME,
  type SettingsDatum,
  type SettingsParams,
  settingsScriptAddress,
  settingsTypedScript,
} from "@contracts-library/meshjs";

import {
  bundledBlueprint,
  findSettingsUtxo,
  findValidator,
  type GiftCardProvider,
  LANGUAGE_VERSION,
  type SettingsRef,
} from "./contract.js";

// Version note: @contracts-library/meshjs (package.json) ships the Settings
// validator that the on-chain code reads through contracts-library-aiken
// (../on-chain/aiken.toml). Bump the two together.
//
// The protocol's Settings instance, driven through @contracts-library/meshjs
// (beta). It holds one value, `{ pause_protocol: Bool }`, that the gift card's
// `redeem` validator reads. Changing it takes two transactions: `propose` writes
// the new value as pending, and `apply` makes it current once `applyDelay` ms
// have passed since the proposal's validity window closed. The library gives
// each transaction as Mesh `TxBuilder` parts; this module builds them, the same
// way ./contract.ts builds the gift-card transactions.
//
// Like ./contract.ts, this module has no Node-only dependencies.

/**
 * How long a propose transaction stays valid. It must outlast block production
 * (about 20 s on public networks) plus submission; apply waits for it to end.
 */
export const PROPOSE_TTL_MS = 180_000;

/** Minimum apply delay for a multisig Settings instance: one hour. */
export const MIN_GOVERNANCE_DELAY_MS = 3_600_000;

/** Default apply delay for a multisig Settings instance when none is given: 24 hours. */
export const DEFAULT_GOVERNANCE_DELAY_MS = 86_400_000;

/** Blueprint title of the 2-of-3 Settings governance withdrawal validator. */
export const GOVERNANCE_VALIDATOR = "governance.governance.withdraw";

/** How a Settings instance authorizes changes: one wallet key (default) or a 2-of-3 script. */
export type SettingsAuthKind = "key" | "script";

/** Three distinct payment key hashes for the 2-of-3 governance script. */
export type GovernanceKeys = [string, string, string];

const HASH28 = /^[0-9a-f]{56}$/i;

/**
 * The chain's "now": the latest block's time (POSIX ms). Validity ranges built
 * from it never start ahead of the slot the node checks them against, as the
 * local clock can while the next block is pending.
 */
export async function chainTime(fetcher: IFetcher): Promise<number> {
  const block = await fetcher.get("blocks/latest");
  return Number(block.time) * 1000;
}

/**
 * Everything needed to re-derive a Settings instance: its one-shot seed UTxO,
 * the key that may propose and apply changes, and the apply delay. Persist it
 * (see `saveDeployment` in ./node.ts); gift cards are bound to it.
 */
export type SettingsDeployment = {
  seedUtxo: { txHash: string; outputIndex: number };
  /**
   * Hash of the credential allowed to propose and apply changes: the payment
   * key hash for key auth, or the governance script hash for script auth.
   */
  authKeyHash: string;
  /** Minimum ms between a proposal's validity window and its apply. */
  applyDelay: number;
  /** Authorization credential kind; defaults to "key". */
  authKind?: SettingsAuthKind;
  /**
   * The three key hashes of the 2-of-3 governance script when authKind is
   * "script". Readers that only derive the Settings address need authKind and
   * authKeyHash; building or signing a change needs these keys too.
   */
  governanceKeys?: GovernanceKeys;
};

/** The deployment's auth kind, defaulting old deployments to a single key. */
export function settingsAuthKind(deployment: SettingsDeployment): SettingsAuthKind {
  const kind = deployment.authKind ?? "key";
  if (kind !== "key" && kind !== "script") {
    throw new Error(`Unknown Settings authKind "${String(kind)}"; use "key" or "script".`);
  }
  return kind;
}

/** Validate and lowercase three distinct governance key hashes. */
export function normalizeGovernanceKeys(keys: readonly string[]): GovernanceKeys {
  if (!Array.isArray(keys) || keys.length !== 3) {
    throw new Error("Governance keys must be exactly three key hashes.");
  }
  const normalized = keys.map((key) => {
    if (typeof key !== "string" || !HASH28.test(key)) {
      throw new Error("Each governance key must be a 56-character hex key hash.");
    }
    return key.toLowerCase();
  });
  if (new Set(normalized).size !== 3) {
    throw new Error("Governance keys must be distinct.");
  }
  return normalized as GovernanceKeys;
}

/** Multisig deployments must wait at least one hour between proposal and apply. */
export function assertGovernanceDelay(applyDelay: number): void {
  if (!Number.isSafeInteger(applyDelay) || applyDelay < MIN_GOVERNANCE_DELAY_MS) {
    throw new Error(
      `Multisig Settings need an apply delay of at least ${MIN_GOVERNANCE_DELAY_MS} ms (one hour).`,
    );
  }
}

function governanceValidatorCode(): string {
  if (bundledBlueprint === null) {
    throw new Error(
      "No blueprint was bundled into this build. Build the on-chain component first.",
    );
  }
  return findValidator(bundledBlueprint, GOVERNANCE_VALIDATOR);
}

/** The 2-of-3 governance withdrawal script for `keys`, in CBOR hex. */
export function governanceScriptCbor(keys: readonly string[]): string {
  return applyParamsToScript(governanceValidatorCode(), [...normalizeGovernanceKeys(keys)]);
}

/** The script hash (credential hash) of the 2-of-3 governance script for `keys`. */
export function governanceScriptHash(keys: readonly string[]): string {
  return resolveScriptHash(governanceScriptCbor(keys), LANGUAGE_VERSION);
}

/**
 * The credential of the deployment's auth hash. For a script deployment this
 * only needs authKind and authKeyHash (the script hash); building and signing
 * governance transactions additionally needs the keys (see governanceAuthorizer).
 */
function authCredential(deployment: SettingsDeployment): Credential {
  const kind = settingsAuthKind(deployment);
  if (!HASH28.test(deployment.authKeyHash)) {
    throw new Error("The Settings authKeyHash must be a 56-character hex hash.");
  }
  return { kind, hash: deployment.authKeyHash.toLowerCase() };
}

/**
 * The authorizer that satisfies a script auth credential through a withdraw-0,
 * or undefined for a single-key deployment. Checks that authKeyHash matches the
 * script derived from governanceKeys before any transaction is built.
 */
export function governanceAuthorizer(
  deployment: SettingsDeployment,
): ScriptAuthorizer | undefined {
  if (settingsAuthKind(deployment) !== "script") return undefined;
  if (deployment.governanceKeys === undefined) {
    throw new Error(
      "This Settings deployment uses script auth; governanceKeys are required to build changes.",
    );
  }
  const keys = normalizeGovernanceKeys(deployment.governanceKeys);
  const scriptHash = governanceScriptHash(keys);
  if (deployment.authKeyHash.toLowerCase() !== scriptHash) {
    throw new Error(
      "The Settings authKeyHash does not match the governance script derived from governanceKeys.",
    );
  }
  return {
    scriptCbor: governanceScriptCbor(keys),
    version: LANGUAGE_VERSION,
    redeemer: mConStr0([]),
  };
}

/**
 * Normalize and validate the key hashes that will sign a governance transaction.
 * They must be two or three distinct keys from the deployment's governance keys.
 */
export function normalizeGovernanceSigners(
  governanceKeys: readonly string[],
  signers: readonly string[],
): string[] {
  const keys = normalizeGovernanceKeys(governanceKeys) as readonly string[];
  if (!Array.isArray(signers) || signers.length < 2 || signers.length > 3) {
    throw new Error("A governance transaction needs two or three distinct signer key hashes.");
  }
  const normalized = signers.map((key) => {
    if (typeof key !== "string" || !HASH28.test(key)) {
      throw new Error("Each governance signer must be a 56-character hex key hash.");
    }
    const lower = key.toLowerCase();
    if (!keys.includes(lower)) {
      throw new Error("Every governance signer must be one of the deployment's governance keys.");
    }
    return lower;
  });
  if (new Set(normalized).size !== normalized.length) {
    throw new Error("Governance signers must be distinct.");
  }
  return normalized;
}

/**
 * Guard parts that name the governance signers as required signers, so the
 * script's `tx.extra_signatories` carries them. With `signers` omitted the
 * first two governance keys are named; callers signing with another pair must
 * pass the two key hashes their wallets control.
 */
export function governanceSignerParts(
  governanceKeys: readonly string[],
  signers?: readonly string[],
): PartEntry[] {
  const keys = normalizeGovernanceKeys(governanceKeys);
  const chosen =
    signers === undefined
      ? [keys[0], keys[1]]
      : normalizeGovernanceSigners(keys, signers);
  return chosen.map((keyHash) => guard.pubKey({ keyHash }));
}

/** The current value and any pending proposal. */
export type SettingsState = {
  paused: boolean;
  pending: { paused: boolean; applyAfter: number } | null;
};

/** The contracts-library parameters of a deployment. */
export function settingsParams(deployment: SettingsDeployment): SettingsParams {
  const auth = authCredential(deployment);
  return {
    seedUtxo: deployment.seedUtxo,
    proposeAuth: auth,
    applyAuth: auth,
    applyDelay: deployment.applyDelay,
    settingsTokenName: SETTINGS_TOKEN_NAME,
  };
}

/**
 * The parameterised settings script. The typed variant only accepts values
 * shaped `Constr(0, [_])`, which `ProtocolSettings` is.
 */
export function settingsScriptFor(deployment: SettingsDeployment) {
  return settingsTypedScript(settingsParams(deployment));
}

/** The settings NFT and address the gift card's `redeem` validator reads. */
export function settingsRefFor(
  deployment: SettingsDeployment,
  networkId: number,
): SettingsRef {
  const script = settingsScriptFor(deployment);
  return {
    policyId: resolveScriptHash(script.code, script.version),
    tokenName: SETTINGS_TOKEN_NAME,
    address: settingsScriptAddress(script, networkId),
  };
}

/**
 * `ProtocolSettings { pause_protocol }` as Plutus data: `Constr 0 [Bool]`,
 * where `False` is `Constr 0 []` and `True` is `Constr 1 []`.
 */
export function protocolSettingsData(paused: boolean): Data {
  return mConStr0([paused ? mConStr1([]) : mConStr0([])]);
}

type PlutusJson = {
  constructor?: number | bigint;
  fields?: PlutusJson[];
  int?: number | bigint;
};

/**
 * A Plutus constructor index, or null for any other value. Every JS object
 * inherits a `constructor` property, so check its type, not its presence.
 */
function constrIndex(value: PlutusJson | undefined): number | null {
  const index = value?.constructor;
  return typeof index === "number" || typeof index === "bigint" ? Number(index) : null;
}

function decodePaused(value: PlutusJson | undefined): boolean {
  const flag = constrIndex(value?.fields?.[0]);
  if (constrIndex(value) !== 0 || (flag !== 0 && flag !== 1)) {
    throw new Error("Settings value is not a ProtocolSettings record");
  }
  return flag === 1;
}

/** Plutus `Option`: `Constr 0 [x]` is Some(x), `Constr 1 []` is None. */
function decodeOption(value: PlutusJson | undefined): PlutusJson | null {
  return constrIndex(value) === 0 ? (value?.fields?.[0] ?? null) : null;
}

/** Decode the Settings UTxO's inline datum. */
export function decodeSettings(datumCbor: string): {
  state: SettingsState;
  datum: SettingsDatum;
} {
  const json = deserializeDatum<PlutusJson>(datumCbor);
  const [current, next, nextApply] = json.fields ?? [];
  const paused = decodePaused(current);
  const nextValue = decodeOption(next);
  const nextApplyValue = decodeOption(nextApply);
  const pending =
    nextValue && nextApplyValue?.int !== undefined
      ? { paused: decodePaused(nextValue), applyAfter: Number(nextApplyValue.int) }
      : null;
  return {
    state: { paused, pending },
    datum: {
      current: protocolSettingsData(paused),
      next: pending ? protocolSettingsData(pending.paused) : null,
      nextApply: pending ? pending.applyAfter : null,
    },
  };
}

/** The payment key hash behind a change address. */
function paymentKeyHash(address: string): string {
  const { pubKeyHash } = deserializeAddress(address);
  if (!pubKeyHash) throw new Error("The wallet's change address has no payment key");
  return pubKeyHash;
}

export type SettingsInput = {
  /**
   * Reads chain state (UTxOs, protocol parameters, cost models) and submits.
   * Give the wallet the same provider object (see `GiftCardProvider`).
   */
  provider: GiftCardProvider;
  /** The wallet that pays, signs, and holds the key that may change Settings. */
  wallet: TxWallet;
  /**
   * "preview", "preprod", "mainnet", or a devnet's `customNetwork(...)` (see
   * `resolveNetwork` in ./node.ts). Its slot clock turns the propose/apply
   * validity ranges into slots, and the local evaluator runs the scripts on it.
   */
  network: NetworkInput;
};

/**
 * Build the transaction that launches a new Settings instance owned by the
 * wallet's key: it spends a wallet UTxO as the one-shot seed, mints the settings
 * NFT and locks it with `{ pause_protocol: paused }`. Returns the built, UNSIGNED
 * transaction (`await built.sign()` then `await built.submit()`) and the
 * deployment to persist once it is submitted.
 */
export async function launchSettings(
  input: SettingsInput & {
    applyDelay?: number;
    paused?: boolean;
    /** When present, launch a 2-of-3 script-auth Settings instance. */
    governanceKeys?: readonly string[];
    /** Key hashes of the wallets that will sign the launch (default: first two keys). */
    governanceSigners?: readonly string[];
  },
): Promise<{ built: BuiltTx; deployment: SettingsDeployment }> {
  const builder = new TxBuilder({ network: input.network, provider: input.provider });
  const { utxos, changeAddress } = await builder.readPayer(input.wallet);
  const seed = utxos[0];
  if (seed === undefined) throw new Error("No UTxOs found in wallet");

  const authKeyHash = paymentKeyHash(changeAddress);
  const seedUtxo = { txHash: seed.txHash, outputIndex: seed.outputIndex };
  let deployment: SettingsDeployment;
  if (input.governanceKeys !== undefined) {
    const governanceKeys = normalizeGovernanceKeys(input.governanceKeys);
    const applyDelay = input.applyDelay ?? DEFAULT_GOVERNANCE_DELAY_MS;
    assertGovernanceDelay(applyDelay);
    deployment = {
      seedUtxo,
      authKeyHash: governanceScriptHash(governanceKeys),
      applyDelay,
      authKind: "script",
      governanceKeys,
    };
  } else {
    deployment = {
      seedUtxo,
      authKeyHash,
      applyDelay: input.applyDelay ?? 0,
    };
  }

  const authorizer = governanceAuthorizer(deployment);
  const parts: PartEntry[] = [
    ...launchParts({
      script: settingsScriptFor(deployment),
      seedUtxo: toMeshUtxo(seed),
      datum: {
        current: protocolSettingsData(input.paused ?? false),
        next: null,
        nextApply: null,
      },
      applyAuth: authCredential(deployment),
      ...(authorizer === undefined ? {} : { authorizer }),
      networkId: networkConfig(input.network).networkId === 1 ? 1 : 0,
    }),
    ...(deployment.governanceKeys === undefined
      ? []
      : governanceSignerParts(deployment.governanceKeys, input.governanceSigners)),
  ];
  const built = await builder.build(parts, { payer: input.wallet });
  return { built, deployment };
}

/** A launched Settings instance: read it, propose a change, apply it. */
export class ProtocolSettings {
  readonly ref: SettingsRef;
  private readonly input: SettingsInput;
  private readonly deployment: SettingsDeployment;
  private readonly builder: TxBuilder;

  constructor(input: SettingsInput & { deployment: SettingsDeployment }) {
    this.input = input;
    this.deployment = input.deployment;
    this.ref = settingsRefFor(input.deployment, networkConfig(input.network).networkId);
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
  }

  /** The Settings UTxO and its decoded datum. */
  async fetch(): Promise<{ utxo: UTxO; state: SettingsState; datum: SettingsDatum }> {
    const utxo = await findSettingsUtxo(this.input.provider, this.ref);
    if (utxo === undefined) {
      throw new Error(
        `Settings UTxO not found at ${this.ref.address}. ` +
          "Launch it first (`just settings-init`).",
      );
    }
    return { utxo, ...decodeSettings(utxo.output.plutusData!) };
  }

  /** The current value and any pending proposal. */
  async read(): Promise<SettingsState> {
    return (await this.fetch()).state;
  }

  /**
   * Build the transaction that proposes `{ pause_protocol: paused }`, valid
   * from `now` (default: the chain's). Returns the built, UNSIGNED transaction
   * and the earliest time (POSIX ms) it can be applied.
   */
  async proposePaused(
    paused: boolean,
    now?: number,
    options: { governanceSigners?: readonly string[] } = {},
  ): Promise<{ built: BuiltTx; applyAfter: number }> {
    const validFrom = now ?? (await chainTime(this.input.provider));
    const { utxo, datum } = await this.fetch();
    const timing = {
      validFrom,
      applyDelay: this.deployment.applyDelay,
      ttlMs: PROPOSE_TTL_MS,
    };
    const authorizer = governanceAuthorizer(this.deployment);
    const parts: PartEntry[] = [
      ...proposeParts({
        ...timing,
        script: settingsScriptFor(this.deployment),
        settingsUtxo: utxo,
        datum,
        newValue: protocolSettingsData(paused),
        proposeAuth: authCredential(this.deployment),
        ...(authorizer === undefined ? {} : { authorizer }),
      }),
      ...(this.deployment.governanceKeys === undefined
        ? []
        : governanceSignerParts(this.deployment.governanceKeys, options.governanceSigners)),
    ];
    const built = await this.builder.build(parts, { payer: this.input.wallet });
    return { built, applyAfter: proposalTiming(timing).nextApply };
  }

  /**
   * Build the transaction that makes the pending proposal current, valid from
   * `now` (default: the chain's). Fails if there is none, or if that time has
   * not reached its `applyAfter`. Returns the built, UNSIGNED transaction.
   */
  async apply(
    now?: number,
    options: { governanceSigners?: readonly string[] } = {},
  ): Promise<BuiltTx> {
    const validFrom = now ?? (await chainTime(this.input.provider));
    const { utxo, datum } = await this.fetch();
    const authorizer = governanceAuthorizer(this.deployment);
    const parts: PartEntry[] = [
      ...applyParts({
        script: settingsScriptFor(this.deployment),
        settingsUtxo: utxo,
        datum,
        validFrom,
        applyAuth: authCredential(this.deployment),
        ...(authorizer === undefined ? {} : { authorizer }),
      }),
      ...(this.deployment.governanceKeys === undefined
        ? []
        : governanceSignerParts(this.deployment.governanceKeys, options.governanceSigners)),
    ];
    return this.builder.build(parts, { payer: this.input.wallet });
  }
}

