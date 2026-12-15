import {
  DEFAULT_PROTOCOL_PARAMETERS,
  DEFAULT_V1_COST_MODEL_LIST,
  DEFAULT_V2_COST_MODEL_LIST,
  DEFAULT_V3_COST_MODEL_LIST,
  mConStr0,
  mConStr1,
  OfflineFetcher,
  pubKeyAddress,
  scriptAddress,
  serializeAddressObj,
  serializeData,
  type UTxO,
} from "@meshsdk/core";
import { beforeEach, describe, expect, it } from "vitest";

import { hasBundledBlueprint, type SettingsRef } from "./contract.js";
import {
  decodeLoanDatum,
  impliedApr,
  LatchContract,
  LatchError,
  type LoanTerms,
  loanDatumToData,
  MAX_DURATION_MS,
  redeemers,
  validateTerms,
} from "./latch.js";

// Offline tests of the Latch transaction builders. Each build runs Mesh's
// local evaluator over the real compiled validator from the bundled blueprint,
// so a build that succeeds is one the script accepts. No network or wallet:
// the chain is an OfflineFetcher with fixture UTxOs, protocol parameters and
// cost models are Mesh's defaults, and each party pays from a UTxO snapshot.

const bundled = hasBundledBlueprint();

const hash = (byte: string) => byte.repeat(28);
const LENDER = hash("01");
const BORROWER = hash("02");
const STRANGER = hash("03");
const COLLATERAL_POLICY = hash("cc");
const COLLATERAL_NAME = "544f4b454e"; // "TOKEN"
const UNIT = COLLATERAL_POLICY + COLLATERAL_NAME;
const SETTINGS_POLICY = hash("5e");
const SETTINGS_NAME = "73657474696e6773"; // "settings"

const address = (keyHash: string) => serializeAddressObj(pubKeyAddress(keyHash), 0);
const txHash = (n: number) => n.toString(16).padStart(64, "0");

// A time well inside preprod's slot clock; the builders take it as "now".
const NOW = Date.parse("2026-12-01T00:00:00Z");
const ONE_DAY = 86_400_000n;

function utxo(
  n: number,
  owner: string,
  amount: Record<string, bigint>,
  plutusData?: string,
): UTxO {
  return {
    input: { txHash: txHash(n), outputIndex: 0 },
    output: {
      address: owner,
      amount: Object.entries(amount).map(([unit, quantity]) => ({
        unit,
        quantity: quantity.toString(),
      })),
      plutusData,
    },
  };
}

const settingsAddress = serializeAddressObj(scriptAddress(hash("5a")), 0);

function settingsDatum(paused: boolean): string {
  // SettingsDatum { current: ProtocolSettings { pause_protocol }, next: None, next_apply: None }
  const flag = paused ? mConStr1([]) : mConStr0([]);
  return serializeData(mConStr0([mConStr0([flag]), mConStr1([]), mConStr1([])]));
}

const SETTINGS: SettingsRef = {
  policyId: SETTINGS_POLICY,
  tokenName: SETTINGS_NAME,
  address: settingsAddress,
};

type World = {
  fetcher: OfflineFetcher;
  now: number;
  paused: boolean;
};

let world: World;

function setPaused(paused: boolean) {
  world.paused = paused;
  world.fetcher = new OfflineFetcher();
  world.fetcher.addUTxOs([
    utxo(90, settingsAddress, { lovelace: 2_000_000n, [SETTINGS_POLICY + SETTINGS_NAME]: 1n }, settingsDatum(paused)),
  ]);
}

beforeEach(() => {
  world = { fetcher: new OfflineFetcher(), now: NOW, paused: false };
  setPaused(false);
});

function contractFor(keyHash: string, extra: Record<string, bigint> = {}): LatchContract {
  const wallet = {
    changeAddress: address(keyHash),
    utxos: [
      utxo(Number.parseInt(keyHash.slice(0, 2), 16), address(keyHash), {
        lovelace: 200_000_000n,
        ...extra,
      }),
    ],
  };
  return new LatchContract({
    provider: world.fetcher as never,
    network: "preprod",
    wallet,
    settings: SETTINGS,
    now: async () => world.now,
    builderOptions: {
      params: DEFAULT_PROTOCOL_PARAMETERS,
      costModels: [
        DEFAULT_V1_COST_MODEL_LIST,
        DEFAULT_V2_COST_MODEL_LIST,
        DEFAULT_V3_COST_MODEL_LIST,
      ],
    },
  });
}

const lender = () => contractFor(LENDER);
const borrower = () => contractFor(BORROWER, { [UNIT]: 100n });
const stranger = () => contractFor(STRANGER, { [UNIT]: 100n });

function terms(overrides: Partial<LoanTerms> = {}): LoanTerms {
  return {
    offerId: "0123456789abcdef0123456789abcdef",
    lender: LENDER,
    principal: 50_000_000n,
    repayment: 55_000_000n,
    durationMs: ONE_DAY,
    collateralPolicy: COLLATERAL_POLICY,
    collateralName: COLLATERAL_NAME,
    collateralQuantity: 100n,
    ...overrides,
  };
}

function scriptUtxo(
  contract: LatchContract,
  n: number,
  amount: Record<string, bigint>,
  datum: Parameters<typeof loanDatumToData>[0],
): UTxO {
  return utxo(n, contract.scriptAddress, amount, serializeData(loanDatumToData(datum)));
}

const offerUtxo = (c: LatchContract) =>
  scriptUtxo(c, 10, { lovelace: 50_000_000n }, { state: "offer", terms: terms() });

const DUE = BigInt(NOW) + ONE_DAY;

const activeUtxo = (c: LatchContract, due = DUE) =>
  scriptUtxo(
    c,
    11,
    { lovelace: 2_000_000n, [UNIT]: 100n },
    { state: "active", terms: terms(), borrower: BORROWER, dueAt: due },
  );

async function rejects(promise: Promise<unknown>, code: string) {
  await expect(promise).rejects.toSatisfy(
    (e: unknown) => e instanceof LatchError && e.code === code,
  );
}

describe("Latch datum encoding", () => {
  it("round-trips Offer and Active datums", () => {
    const offer = { state: "offer", terms: terms() } as const;
    const active = { state: "active", terms: terms(), borrower: BORROWER, dueAt: DUE } as const;
    expect(decodeLoanDatum(serializeData(loanDatumToData(offer)))).toEqual(offer);
    expect(decodeLoanDatum(serializeData(loanDatumToData(active)))).toEqual(active);
  });

  it("returns null for data that is not a Latch datum", () => {
    expect(decodeLoanDatum(serializeData(mConStr0([])))).toBeNull();
    expect(decodeLoanDatum(serializeData(mConStr0([42])))).toBeNull();
    expect(decodeLoanDatum("zz")).toBeNull();
  });
});

describe("Latch terms", () => {
  it("accepts valid terms", () => {
    expect(() => validateTerms(terms())).not.toThrow();
  });

  it.each([
    ["zero principal", { principal: 0n }],
    ["repayment below principal", { repayment: 49_999_999n }],
    ["zero duration", { durationMs: 0n }],
    ["duration over 30 days", { durationMs: BigInt(MAX_DURATION_MS) + 1n }],
    ["zero collateral", { collateralQuantity: 0n }],
    ["ADA as collateral", { collateralPolicy: "" }],
    ["malformed lender", { lender: "abc" }],
  ])("rejects %s", (_name, overrides) => {
    expect(() => validateTerms(terms(overrides))).toThrow(LatchError);
  });

  it("computes the implied APR", () => {
    // 10% over 36.5 days is 100% a year.
    expect(
      impliedApr({ principal: 100n, repayment: 110n, durationMs: 3_153_600_000n }),
    ).toBeCloseTo(100);
  });
});

describe.runIf(bundled)("Latch transaction builders", () => {
  it("derives a script address bound to the Settings instance", () => {
    const a = lender();
    const b = new LatchContract({
      provider: world.fetcher as never,
      network: "preprod",
      wallet: address(LENDER),
      settings: { ...SETTINGS, tokenName: "00" },
    });
    expect(a.scriptAddress.startsWith("addr_test1w")).toBe(true);
    expect(b.scriptAddress).not.toBe(a.scriptAddress);
  });

  describe("createOffer", () => {
    it("locks the principal with an Offer datum", async () => {
      const c = lender();
      const { built, terms: t } = await c.createOffer({
        principal: 50_000_000n,
        repayment: 55_000_000n,
        durationMs: ONE_DAY,
        collateralUnit: UNIT,
        collateralQuantity: 100n,
      });
      expect(t.lender).toBe(LENDER);
      expect(t.offerId).toMatch(/^[0-9a-f]{32}$/);
      const out = built.outputs.find((o) => o.address === c.scriptAddress);
      expect(out).toBeDefined();
      expect(lovelace(out)).toBe(50_000_000n);
    });

    it("rejects invalid terms before building", async () => {
      await rejects(
        lender().createOffer({
          principal: 50_000_000n,
          repayment: 40_000_000n,
          durationMs: ONE_DAY,
          collateralUnit: UNIT,
          collateralQuantity: 100n,
        }),
        "INVALID_TERMS",
      );
    });
  });

  describe("acceptOffer", () => {
    it("builds a transaction the validator accepts", async () => {
      const c = borrower();
      const { built, dueAt } = await c.acceptOffer(offerUtxo(c));
      // The due time is the upper bound the script sees plus the term.
      expect(dueAt).toBe(BigInt(built.validity!.until!) + ONE_DAY);
      expect(built.redeemers.length).toBe(1);
      const active = built.outputs.find((o) => o.address === c.scriptAddress);
      expect(quantity(active, UNIT)).toBe(100n);
    });

    it("is checked by the validator itself, not just these builders", async () => {
      const c = borrower();
      const { built } = await c.acceptOffer(offerUtxo(c));
      expect(built.exUnits.steps).toBeGreaterThan(0n);
      // Name someone else as borrower in the redeemer: the off-chain checks
      // pass, and the script must refuse it (the stranger has not signed).
      const original = redeemers.accept;
      redeemers.accept = () => original(STRANGER);
      try {
        await expect(c.acceptOffer(offerUtxo(c))).rejects.toThrow(/script|evaluat|fail/i);
      } finally {
        redeemers.accept = original;
      }
    });

    it("refuses while the protocol is paused", async () => {
      setPaused(true);
      const c = borrower();
      await rejects(c.acceptOffer(offerUtxo(c)), "PROTOCOL_PAUSED");
    });

    it("refuses an already accepted loan", async () => {
      const c = borrower();
      await rejects(c.acceptOffer(activeUtxo(c)), "WRONG_STATE");
    });

    it("refuses a UTxO that is not at the Latch script", async () => {
      const c = borrower();
      const foreign = { ...offerUtxo(c), output: { ...offerUtxo(c).output, address: address(STRANGER) } };
      await rejects(c.acceptOffer(foreign), "NOT_A_LATCH_UTXO");
    });

    it("refuses an underfunded offer", async () => {
      const c = borrower();
      const thin = scriptUtxo(c, 12, { lovelace: 10_000_000n }, { state: "offer", terms: terms() });
      await rejects(c.acceptOffer(thin), "UNDERFUNDED");
    });
  });

  describe("repay", () => {
    it("builds a transaction the validator accepts", async () => {
      const c = borrower();
      const built = await c.repay(activeUtxo(c));
      const toLender = built.outputs.find((o) => o.address === c.addressOfKey(LENDER));
      expect(lovelace(toLender)).toBe(55_000_000n);
      expect(BigInt(built.validity!.until!)).toBeLessThanOrEqual(DUE);
    });

    it("caps the validity at the due time when it is near", async () => {
      const c = borrower();
      const soon = BigInt(NOW) + 60_000n;
      const built = await c.repay(activeUtxo(c, soon));
      expect(BigInt(built.validity!.until!)).toBeLessThanOrEqual(soon);
    });

    it("works while the protocol is paused", async () => {
      setPaused(true);
      const c = borrower();
      await expect(c.repay(activeUtxo(c))).resolves.toBeDefined();
    });

    it("refuses anyone but the borrower", async () => {
      const c = stranger();
      await rejects(c.repay(activeUtxo(c)), "WRONG_SIGNER");
    });

    it("refuses once the loan is due", async () => {
      const c = borrower();
      world.now = Number(DUE);
      await rejects(c.repay(activeUtxo(c)), "PAST_DUE");
    });
  });

  describe("claimDefault", () => {
    it("builds a transaction the validator accepts after the due time", async () => {
      const c = lender();
      world.now = Number(DUE) + 60_000;
      const built = await c.claimDefault(activeUtxo(c));
      expect(BigInt(built.validity!.from!)).toBeGreaterThan(DUE);
      const toLender = built.outputs.find(
        (o) => o.address === address(LENDER) && quantity(o, UNIT) > 0n,
      );
      expect(quantity(toLender, UNIT)).toBe(100n);
    });

    it("refuses before the due time", async () => {
      const c = lender();
      await rejects(c.claimDefault(activeUtxo(c)), "NOT_DUE");
    });

    it("refuses anyone but the lender", async () => {
      const c = stranger();
      world.now = Number(DUE) + 60_000;
      await rejects(c.claimDefault(activeUtxo(c)), "WRONG_SIGNER");
    });
  });

  describe("cancelOffer", () => {
    it("builds a transaction the validator accepts", async () => {
      const c = lender();
      const built = await c.cancelOffer(offerUtxo(c));
      expect(built.redeemers.length).toBe(1);
    });

    it("refuses anyone but the lender", async () => {
      const c = stranger();
      await rejects(c.cancelOffer(offerUtxo(c)), "WRONG_SIGNER");
    });

    it("refuses an active loan", async () => {
      const c = lender();
      await rejects(c.cancelOffer(activeUtxo(c)), "WRONG_STATE");
    });
  });

  describe("listOffers", () => {
    it("lists funded offers and skips foreign data", async () => {
      const c = lender();
      world.fetcher.addUTxOs([
        offerUtxo(c),
        activeUtxo(c),
        utxo(13, c.scriptAddress, { lovelace: 5_000_000n }, serializeData(mConStr0([]))),
        scriptUtxo(c, 14, { lovelace: 1_000_000n }, { state: "offer", terms: terms() }),
      ]);
      expect((await c.listLoans()).length).toBe(3);
      const offers = await c.listOffers();
      expect(offers.map((o) => o.utxo.input.txHash)).toEqual([txHash(10)]);
    });
  });
});

type AnyOutput = { value?: Record<string, bigint | number | string> } | undefined;

function quantity(out: AnyOutput, unit: string): bigint {
  return BigInt(out?.value?.[unit] ?? 0);
}

function lovelace(out: AnyOutput): bigint {
  return quantity(out, "lovelace");
}
