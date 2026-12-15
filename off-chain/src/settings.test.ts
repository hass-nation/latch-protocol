import { mConStr0, serializeData } from "@meshsdk/core";
import { settingsDatumToData } from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import {
  assertGovernanceDelay,
  decodeSettings,
  DEFAULT_GOVERNANCE_DELAY_MS,
  governanceAuthorizer,
  governanceScriptCbor,
  governanceScriptHash,
  governanceSignerParts,
  MIN_GOVERNANCE_DELAY_MS,
  normalizeGovernanceKeys,
  normalizeGovernanceSigners,
  protocolSettingsData,
  settingsAuthKind,
  type SettingsDeployment,
  settingsParams,
  settingsRefFor,
} from "./settings.js";

// Offline: Settings script derivation and datum encoding are pure.
const DEPLOYMENT: SettingsDeployment = {
  seedUtxo: {
    txHash: "0000000000000000000000000000000000000000000000000000000000000000",
    outputIndex: 0,
  },
  authKeyHash: "00000000000000000000000000000000000000000000000000000000",
  applyDelay: 0,
};

const KEY_A = "0a".repeat(28);
const KEY_B = "0b".repeat(28);
const KEY_C = "0c".repeat(28);
const GOVERNANCE_KEYS: [string, string, string] = [KEY_A, KEY_B, KEY_C];

function scriptDeployment(keys: [string, string, string] = GOVERNANCE_KEYS): SettingsDeployment {
  return {
    ...DEPLOYMENT,
    authKind: "script",
    authKeyHash: governanceScriptHash(keys),
    governanceKeys: keys,
    applyDelay: MIN_GOVERNANCE_DELAY_MS,
  };
}

describe("ProtocolSettings off-chain", () => {
  it("derives the settings NFT and address from a deployment", () => {
    const ref = settingsRefFor(DEPLOYMENT, 0);
    expect(ref.policyId).toMatch(/^[0-9a-f]{56}$/);
    expect(ref.tokenName).toBe("73657474696e6773"); // "settings"
    expect(ref.address.startsWith("addr_test")).toBe(true);
  });

  it("binds the instance to its seed UTxO", () => {
    const other = { ...DEPLOYMENT, seedUtxo: { ...DEPLOYMENT.seedUtxo, outputIndex: 1 } };
    expect(settingsRefFor(other, 0).policyId).not.toBe(
      settingsRefFor(DEPLOYMENT, 0).policyId,
    );
  });

  it.each([true, false])("round-trips pause_protocol = %s through the datum", (paused) => {
    const cbor = serializeData(
      settingsDatumToData({
        current: protocolSettingsData(paused),
        next: protocolSettingsData(!paused),
        nextApply: 1_700_000_000_000,
      }),
      "Mesh",
    );
    expect(decodeSettings(cbor).state).toEqual({
      paused,
      pending: { paused: !paused, applyAfter: 1_700_000_000_000 },
    });
  });

  it("decodes a datum with no pending proposal", () => {
    const cbor = serializeData(
      settingsDatumToData({
        current: protocolSettingsData(false),
        next: null,
        nextApply: null,
      }),
      "Mesh",
    );
    expect(decodeSettings(cbor).state).toEqual({ paused: false, pending: null });
  });

  it("rejects a value that is not a ProtocolSettings record", () => {
    const cbor = serializeData(
      settingsDatumToData({ current: mConStr0([5]), next: null, nextApply: null }),
      "Mesh",
    );
    expect(() => decodeSettings(cbor)).toThrow(/not a ProtocolSettings record/);
  });

  it("defaults old deployments to a single-key credential", () => {
    expect(settingsAuthKind(DEPLOYMENT)).toBe("key");
    expect(governanceAuthorizer(DEPLOYMENT)).toBeUndefined();
    expect(settingsParams(DEPLOYMENT).proposeAuth).toEqual({
      kind: "key",
      hash: DEPLOYMENT.authKeyHash,
    });
  });

  it("derives a deterministic 2-of-3 governance script hash", () => {
    const cbor = governanceScriptCbor(GOVERNANCE_KEYS);
    expect(cbor.length).toBeGreaterThan(0);
    const hash = governanceScriptHash(GOVERNANCE_KEYS);
    expect(hash).toMatch(/^[0-9a-f]{56}$/);
    expect(governanceScriptHash(GOVERNANCE_KEYS)).toBe(hash);
    expect(governanceScriptHash([KEY_C, KEY_B, KEY_A])).not.toBe(hash);
  });

  it("rejects malformed or repeated governance keys", () => {
    expect(() => normalizeGovernanceKeys([KEY_A, KEY_B])).toThrow(/three key hashes/);
    expect(() => normalizeGovernanceKeys([KEY_A, KEY_A, KEY_C])).toThrow(/distinct/);
    expect(() => normalizeGovernanceKeys([KEY_A, "abc", KEY_C])).toThrow(/56-character/);
  });

  it("derives a different Settings policy and address for script auth", () => {
    const script = scriptDeployment();
    const readerOnly: SettingsDeployment = {
      ...DEPLOYMENT,
      authKind: "script",
      authKeyHash: script.authKeyHash,
      applyDelay: MIN_GOVERNANCE_DELAY_MS,
    };
    const keyRef = settingsRefFor(DEPLOYMENT, 0);
    const scriptRef = settingsRefFor(script, 0);
    expect(scriptRef.policyId).not.toBe(keyRef.policyId);
    expect(scriptRef.address).not.toBe(keyRef.address);
    expect(settingsRefFor(readerOnly, 0)).toEqual(scriptRef);
    expect(settingsAuthKind(script)).toBe("script");
    expect(settingsParams(script).proposeAuth).toEqual({
      kind: "script",
      hash: script.authKeyHash,
    });
  });

  it("rejects script auth whose hash does not match its keys", () => {
    const script = scriptDeployment();
    expect(() =>
      governanceAuthorizer({ ...script, authKeyHash: "11".repeat(28) }),
    ).toThrow(/does not match/);
    expect(() =>
      governanceAuthorizer({ ...script, governanceKeys: undefined }),
    ).toThrow(/governanceKeys are required/);
  });

  it("builds the script authorizer for a valid script deployment", () => {
    const script = scriptDeployment();
    const authorizer = governanceAuthorizer(script);
    expect(authorizer).toBeDefined();
    expect(authorizer?.version).toBe("V3");
    expect(authorizer?.scriptCbor).toBe(governanceScriptCbor(GOVERNANCE_KEYS));
  });

  it("requires at least two distinct signer keys from the governance set", () => {
    expect(normalizeGovernanceSigners(GOVERNANCE_KEYS, [KEY_B, KEY_C])).toEqual([KEY_B, KEY_C]);
    expect(() => normalizeGovernanceSigners(GOVERNANCE_KEYS, [KEY_A])).toThrow(/two or three/);
    expect(() => normalizeGovernanceSigners(GOVERNANCE_KEYS, [KEY_A, KEY_A])).toThrow(/distinct/);
    expect(() => normalizeGovernanceSigners(GOVERNANCE_KEYS, [KEY_A, "22".repeat(28)])).toThrow(/one of the deployment/);
    expect(governanceSignerParts(GOVERNANCE_KEYS)).toHaveLength(2);
    expect(governanceSignerParts(GOVERNANCE_KEYS, [KEY_B, KEY_C])).toHaveLength(2);
  });

  it("enforces the minimum multisig apply delay", () => {
    expect(() => assertGovernanceDelay(MIN_GOVERNANCE_DELAY_MS)).not.toThrow();
    expect(() => assertGovernanceDelay(MIN_GOVERNANCE_DELAY_MS - 1)).toThrow(/at least/);
    expect(() => assertGovernanceDelay(DEFAULT_GOVERNANCE_DELAY_MS)).not.toThrow();
  });
});

