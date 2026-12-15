import { readFileSync } from "node:fs";

import {
  DEFAULT_PROTOCOL_PARAMETERS,
  DEFAULT_V1_COST_MODEL_LIST,
  DEFAULT_V2_COST_MODEL_LIST,
  DEFAULT_V3_COST_MODEL_LIST,
  OfflineFetcher,
  pubKeyAddress,
  serializeAddressObj,
} from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { hasBundledBlueprint } from "./contract.js";
import {
  buildDeploymentManifest,
  computeDeployment,
  verifyDeploymentManifest,
  type DeploymentInputs,
  type DeploymentManifest,
} from "./deployment.js";
import {
  LatchContract,
  MAX_FEE_BPS,
  MAX_GRACE_PERIOD_MS,
  type ProtocolFees,
} from "./latch.js";
import { governanceScriptHash, MIN_GOVERNANCE_DELAY_MS } from "./settings.js";

const hash = (byte: string) => byte.repeat(28);

const SETTINGS = {
  seedUtxo: {
    txHash: "11".repeat(32),
    outputIndex: 0,
  },
  authKeyHash: hash("22"),
  applyDelay: 3_600_000,
};

const FEES: ProtocolFees = {
  treasuryKeyHash: hash("33"),
  feeBps: 100,
};

const INPUTS: DeploymentInputs = {
  network: "preprod",
  settings: SETTINGS,
  protocolFees: FEES,
  gracePeriodMs: 3_600_000,
};

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

describe.runIf(hasBundledBlueprint())("Deployment manifest derivation", () => {
  it("builds a manifest whose expected identifiers verify", () => {
    const manifest = buildDeploymentManifest({
      ...INPUTS,
      note: "Test fixture, not a live deployment.",
    });
    expect(manifest.expected.scriptHash).toMatch(/^[0-9a-f]{56}$/);
    expect(manifest.expected.scriptAddress.startsWith("addr_test1")).toBe(true);
    expect(manifest.expected.offerPolicyId).toMatch(/^[0-9a-f]{56}$/);
    expect(manifest.expected.settingsPolicyId).toMatch(/^[0-9a-f]{56}$/);
    const result = verifyDeploymentManifest(manifest);
    expect(result.problems).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.computed?.scriptHash).toBe(manifest.expected.scriptHash);
  });

  it("matches LatchContract's script hash, address and offer policy", () => {
    const computed = computeDeployment(INPUTS);
    const lifeline = serializeAddressObj(pubKeyAddress(hash("44")), 0);
    const contract = new LatchContract({
      provider: new OfflineFetcher() as never,
      network: "preprod",
      wallet: {
        changeAddress: lifeline,
        utxos: [],
      },
      settings: computed.settingsRef,
      protocolFees: FEES,
      gracePeriodMs: INPUTS.gracePeriodMs,
      builderOptions: {
        params: DEFAULT_PROTOCOL_PARAMETERS,
        costModels: [
          DEFAULT_V1_COST_MODEL_LIST,
          DEFAULT_V2_COST_MODEL_LIST,
          DEFAULT_V3_COST_MODEL_LIST,
        ],
      },
    });
    expect(computed.offerPolicyId).toBe(contract.offerPolicyId);
    expect(computed.scriptHash).toBe(contract.scriptHash);
    expect(computed.scriptAddress).toBe(contract.scriptAddress);
    expect(computed.settingsRef.policyId).toBe(computed.settingsPolicyId);
    expect(computed.settingsRef.address).toBe(computed.settingsAddress);
  });

  it("derives different addresses for mainnet and changes with fee, grace and treasury", () => {
    const preprod = computeDeployment(INPUTS);
    const mainnet = computeDeployment({ ...INPUTS, network: "mainnet" });
    expect(mainnet.networkId).toBe(1);
    expect(mainnet.scriptAddress.startsWith("addr1")).toBe(true);
    expect(mainnet.scriptAddress).not.toBe(preprod.scriptAddress);
    expect(mainnet.scriptHash).toBe(preprod.scriptHash);

    const feeChanged = computeDeployment({
      ...INPUTS,
      protocolFees: { ...FEES, feeBps: 0 },
    });
    expect(feeChanged.scriptAddress).not.toBe(preprod.scriptAddress);

    const treasuryChanged = computeDeployment({
      ...INPUTS,
      protocolFees: { ...FEES, treasuryKeyHash: hash("55") },
    });
    expect(treasuryChanged.scriptAddress).not.toBe(preprod.scriptAddress);

    const graceChanged = computeDeployment({ ...INPUTS, gracePeriodMs: 0 });
    expect(graceChanged.scriptAddress).not.toBe(preprod.scriptAddress);

    const seedChanged = computeDeployment({
      ...INPUTS,
      settings: { ...SETTINGS, seedUtxo: { ...SETTINGS.seedUtxo, outputIndex: 1 } },
    });
    expect(seedChanged.settingsPolicyId).not.toBe(preprod.settingsPolicyId);
    expect(seedChanged.scriptAddress).not.toBe(preprod.scriptAddress);
  });

  it("verifies a script-auth governance deployment record", () => {
    const governanceKeys = [hash("67"), hash("68"), hash("69")];
    const inputs: DeploymentInputs = {
      ...INPUTS,
      settings: {
        ...SETTINGS,
        authKeyHash: governanceScriptHash(governanceKeys),
        authKind: "script",
        governanceKeys,
      },
    };
    const manifest = buildDeploymentManifest(inputs);
    const result = verifyDeploymentManifest(manifest);
    expect(result.problems).toEqual([]);
    expect(result.ok).toBe(true);
    expect(manifest.settings.authKind).toBe("script");

    const keyRef = computeDeployment(INPUTS);
    expect(result.computed?.settingsPolicyId).not.toBe(keyRef.settingsPolicyId);

    const wrongHash = clone(manifest);
    wrongHash.settings.authKeyHash = hash("66");
    expect(verifyDeploymentManifest(wrongHash).problems.join(" ")).toMatch(/does not match.*governance/i);

    const wrongKeys = clone(manifest);
    wrongKeys.settings.governanceKeys = [hash("67"), hash("68"), hash("6a")];
    expect(verifyDeploymentManifest(wrongKeys).problems.join(" ")).toMatch(/does not match.*governance/i);

    const shortDelay = clone(manifest);
    shortDelay.settings.applyDelay = MIN_GOVERNANCE_DELAY_MS - 1;
    expect(verifyDeploymentManifest(shortDelay).problems.join(" ")).toMatch(/applyDelay/);

    const strayKeys = clone(buildDeploymentManifest(INPUTS));
    strayKeys.settings.governanceKeys = governanceKeys;
    expect(verifyDeploymentManifest(strayKeys).problems.join(" ")).toMatch(/governanceKeys.*authKind/);
  });

  it("reports tampered expected identifiers", () => {
    const base = buildDeploymentManifest(INPUTS);
    const cases: Array<[string, (m: DeploymentManifest) => void, RegExp]> = [
      ["scriptHash", (m) => { m.expected.scriptHash = hash("aa"); }, /scriptHash/],
      ["scriptAddress", (m) => { m.expected.scriptAddress = "addr_test1wqqqq"; }, /scriptAddress/],
      ["settingsPolicyId", (m) => { m.expected.settingsPolicyId = hash("bb"); }, /settingsPolicyId/],
      ["settingsTokenName", (m) => { m.expected.settingsTokenName = "00"; }, /settingsTokenName/],
      ["settingsAddress", (m) => { m.expected.settingsAddress = "addr_test1wqqqq"; }, /settingsAddress/],
      ["offerPolicyId", (m) => { m.expected.offerPolicyId = hash("cc"); }, /offerPolicyId/],
    ];
    for (const [_name, mutate, pattern] of cases) {
      const manifest = clone(base);
      mutate(manifest);
      const result = verifyDeploymentManifest(manifest);
      expect(result.ok).toBe(false);
      expect(result.problems.join(" ")).toMatch(pattern);
    }
  });

  it("reports malformed inputs and parameters", () => {
    const base = buildDeploymentManifest(INPUTS);
    const mutate = (fn: (m: Record<string, any>) => void) => {
      const manifest = clone(base) as unknown as Record<string, any>;
      fn(manifest);
      return verifyDeploymentManifest(manifest);
    };

    expect(mutate((m) => { m.network = "devnet"; }).problems.join(" ")).toMatch(/network/);
    for (const forged of ["toString", "constructor", "__proto__", "hasOwnProperty"]) {
      const result = mutate((m) => { m.network = forged; });
      expect(result.ok).toBe(false);
      expect(result.problems.join(" ")).toMatch(/network/);
      expect(result.computed).toBeNull();
    }
    expect(mutate((m) => { m.settings.seedUtxo.txHash = "abc"; }).problems.join(" ")).toMatch(/seedUtxo\.txHash/);
    expect(mutate((m) => { m.settings.seedUtxo.outputIndex = -1; }).problems.join(" ")).toMatch(/outputIndex/);
    expect(mutate((m) => { m.settings.authKeyHash = "xyz"; }).problems.join(" ")).toMatch(/authKeyHash/);
    expect(mutate((m) => { m.settings.applyDelay = 1.5; }).problems.join(" ")).toMatch(/applyDelay/);
    expect(mutate((m) => { m.settings.authKind = "multisig"; }).problems.join(" ")).toMatch(/authKind/);
    expect(mutate((m) => { m.settings.authKind = "script"; m.settings.governanceKeys = undefined; }).problems.join(" ")).toMatch(/governanceKeys/);
    expect(mutate((m) => { m.settings.governanceKeys = [hash("67"), hash("67"), hash("69")]; }).problems.join(" ")).toMatch(/distinct/);
    expect(mutate((m) => { m.protocolFees.feeBps = MAX_FEE_BPS + 1; }).problems.join(" ")).toMatch(/feeBps/);
    expect(mutate((m) => { m.protocolFees.feeBps = -1; }).problems.join(" ")).toMatch(/feeBps/);
    expect(mutate((m) => { m.protocolFees.treasuryKeyHash = "00"; }).problems.join(" ")).toMatch(/treasuryKeyHash/);
    expect(mutate((m) => { m.gracePeriodMs = MAX_GRACE_PERIOD_MS + 1; }).problems.join(" ")).toMatch(/gracePeriodMs/);
    expect(mutate((m) => { m.gracePeriodMs = 1.5; }).problems.join(" ")).toMatch(/gracePeriodMs/);
    expect(mutate((m) => { m.expected.scriptHash = "nothex"; }).problems.join(" ")).toMatch(/expected\.scriptHash/);
    expect(mutate((m) => { m.deployedAt = "not-a-date"; }).problems.join(" ")).toMatch(/deployedAt/);
    expect(mutate((m) => { m.transactions = { offer: 5 }; }).problems.join(" ")).toMatch(/transactions/);
    expect(verifyDeploymentManifest(null).ok).toBe(false);
    expect(verifyDeploymentManifest([]).ok).toBe(false);
  });

  it("fails cleanly when no blueprint is bundled", () => {
    const manifest = buildDeploymentManifest(INPUTS);
    const result = verifyDeploymentManifest(manifest, null);
    expect(result.ok).toBe(false);
    expect(result.problems.join(" ")).toMatch(/blueprint/i);
    expect(result.computed).toBeNull();
  });

  it("throws a clear error from computeDeployment for invalid inputs", () => {
    expect(() =>
      computeDeployment({ ...INPUTS, protocolFees: { ...FEES, feeBps: MAX_FEE_BPS + 1 } }),
    ).toThrow(/feeBps/);
    expect(() => computeDeployment(INPUTS, null)).toThrow(/blueprint/i);
  });

  it("accepts the committed example manifest", () => {
    const example = JSON.parse(
      readFileSync(new URL("../../deployments/example.json", import.meta.url), "utf-8"),
    ) as DeploymentManifest;
    expect(example.note).toMatch(/example/i);
    const result = verifyDeploymentManifest(example);
    expect(result.problems).toEqual([]);
    expect(result.ok).toBe(true);
    expect(hasBundledBlueprint()).toBe(true);
  });
});
