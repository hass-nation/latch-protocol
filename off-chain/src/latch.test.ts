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
  DEFAULT_GRACE_PERIOD_MS,
  DEFAULT_PROTOCOL_FEES,
  impliedApr,
  LatchContract,
  LatchError,
  type LoanTerms,
  loanDatumToData,
  MAX_ACCEPT_WINDOW_MS,
  MAX_DURATION_MS,
  MAX_FEE_BPS,
  MAX_GRACE_PERIOD_MS,
  MIN_FEE_LOVELACE,
  protocolFee,
  type ProtocolFees,
  redeemers,
  totalRepayment,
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
const TREASURY = hash("04");
const LENDER_STAKE = hash("0a");
const COLLATERAL_POLICY = hash("cc");
const COLLATERAL_NAME = "544f4b454e"; // "TOKEN"
const UNIT = COLLATERAL_POLICY + COLLATERAL_NAME;
const SETTINGS_POLICY = hash("5e");
const SETTINGS_NAME = "73657474696e6773"; // "settings"

const address = (keyHash: string) => serializeAddressObj(pubKeyAddress(keyHash), 0);
const baseAddress = (keyHash: string, stakeKeyHash: string) =>
  serializeAddressObj(pubKeyAddress(keyHash, stakeKeyHash), 0);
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

type ContractOptions = {
  changeAddress?: string;
  protocolFees?: ProtocolFees;
  gracePeriodMs?: number;
};

function contractFor(
  keyHash: string,
  extra: Record<string, bigint> = {},
  options: ContractOptions = {},
): LatchContract {
  const changeAddress = options.changeAddress ?? address(keyHash);
  const wallet = {
    changeAddress,
    utxos: [
      utxo(Number.parseInt(keyHash.slice(0, 2), 16), changeAddress, {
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
    protocolFees: options.protocolFees,
    gracePeriodMs: options.gracePeriodMs,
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
const stakedLender = () =>
  contractFor(LENDER, {}, { changeAddress: baseAddress(LENDER, LENDER_STAKE) });
const borrower = () => contractFor(BORROWER, { [UNIT]: 100n });
const stranger = () => contractFor(STRANGER, { [UNIT]: 100n });
const feeBorrower = () =>
  contractFor(
    BORROWER,
    { [UNIT]: 100n },
    { protocolFees: { treasuryKeyHash: TREASURY, feeBps: 100 } },
  );

function terms(overrides: Partial<LoanTerms> = {}): LoanTerms {
  return {
    offerId: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    lender: LENDER,
    lenderStake: null,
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
  // Every live Latch UTxO carries its one offer thread token. The helpers add
  // it automatically; a test can build a bare UTxO with utxo() to exercise the
  // missing-token failure.
  return utxo(
    n,
    contract.scriptAddress,
    { ...amount, [contract.offerPolicyId + datum.terms.offerId]: 1n },
    serializeData(loanDatumToData(datum)),
  );
}

const offerUtxo = (c: LatchContract) =>
  scriptUtxo(c, 10, { lovelace: 50_000_000n }, { state: "offer", terms: terms() });

const DUE = BigInt(NOW) + ONE_DAY;
const GRACE_END = DUE + BigInt(DEFAULT_GRACE_PERIOD_MS);

const activeUtxo = (c: LatchContract, due = DUE, t: LoanTerms = terms()) =>
  scriptUtxo(
    c,
    11,
    { lovelace: 2_000_000n, [UNIT]: 100n },
    { state: "active", terms: t, borrower: BORROWER, dueAt: due },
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

  it("round-trips terms with a lender stake credential", () => {
    const staked = terms({ lenderStake: LENDER_STAKE });
    const offer = { state: "offer", terms: staked } as const;
    const active = { state: "active", terms: staked, borrower: BORROWER, dueAt: DUE } as const;
    expect(staked.lenderStake).toBe(LENDER_STAKE);
    expect(decodeLoanDatum(serializeData(loanDatumToData(offer)))).toEqual(offer);
    expect(decodeLoanDatum(serializeData(loanDatumToData(active)))).toEqual(active);
  });

  it("returns null for data that is not a Latch datum", () => {
    expect(decodeLoanDatum(serializeData(mConStr0([])))).toBeNull();
    expect(decodeLoanDatum(serializeData(mConStr0([42])))).toBeNull();
    expect(decodeLoanDatum("zz")).toBeNull();
  });
});

describe("Latch terms and protocol fees", () => {
  it("accepts valid terms", () => {
    expect(() => validateTerms(terms())).not.toThrow();
    expect(() => validateTerms(terms({ lenderStake: LENDER_STAKE }))).not.toThrow();
  });

  it.each([
    ["zero principal", { principal: 0n }],
    ["repayment below principal", { repayment: 49_999_999n }],
    ["zero duration", { durationMs: 0n }],
    ["duration over 30 days", { durationMs: BigInt(MAX_DURATION_MS) + 1n }],
    ["zero collateral", { collateralQuantity: 0n }],
    ["ADA as collateral", { collateralPolicy: "" }],
    ["malformed lender", { lender: "abc" }],
    ["malformed lender stake", { lenderStake: "abc" }],
    ["short lender stake", { lenderStake: "ab".repeat(27) }],
  ])("rejects %s", (_name, overrides) => {
    expect(() => validateTerms(terms(overrides))).toThrow(LatchError);
  });

  it("computes the implied APR", () => {
    // 10% over 36.5 days is 100% a year.
    expect(
      impliedApr({ principal: 100n, repayment: 110n, durationMs: 3_153_600_000n }),
    ).toBeCloseTo(100);
  });

  it("charges no fee when the fee is off", () => {
    expect(protocolFee(55_000_000n, 0)).toBe(0n);
    expect(totalRepayment(55_000_000n, 0)).toBe(55_000_000n);
  });

  it("charges basis points when above the 1 ADA floor", () => {
    // 50 bps of 500 ADA is 2.5 ADA.
    expect(protocolFee(500_000_000n, 50)).toBe(2_500_000n);
    expect(totalRepayment(500_000_000n, 50)).toBe(502_500_000n);
  });

  it("raises small fees to the 1 ADA treasury output floor", () => {
    // 100 bps of 55 ADA is 0.55 ADA, below the ledger minimum for an output.
    expect(protocolFee(55_000_000n, 100)).toBe(MIN_FEE_LOVELACE);
    expect(totalRepayment(55_000_000n, 100)).toBe(56_000_000n);
  });
});

describe.runIf(bundled)("LatchContract construction", () => {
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

  it("applies fee and grace parameters that change the script address", () => {
    const plain = lender();
    const custom = contractFor(
      LENDER,
      {},
      {
        protocolFees: { treasuryKeyHash: TREASURY, feeBps: 100 },
        gracePeriodMs: 60_000,
      },
    );
    expect(plain.fees).toEqual(DEFAULT_PROTOCOL_FEES);
    expect(plain.gracePeriodMs).toBe(DEFAULT_GRACE_PERIOD_MS);
    expect(custom.fees).toEqual({ treasuryKeyHash: TREASURY, feeBps: 100 });
    expect(custom.gracePeriodMs).toBe(60_000);
    expect(custom.scriptAddress).not.toBe(plain.scriptAddress);
  });

  it.each([
    ["negative fee", { protocolFees: { treasuryKeyHash: TREASURY, feeBps: -1 } }],
    ["fee above the cap", { protocolFees: { treasuryKeyHash: TREASURY, feeBps: MAX_FEE_BPS + 1 } }],
    ["fractional fee", { protocolFees: { treasuryKeyHash: TREASURY, feeBps: 1.5 } }],
    ["bad treasury hash", { protocolFees: { treasuryKeyHash: "abc", feeBps: 10 } }],
    ["negative grace", { gracePeriodMs: -1 }],
    ["grace above the cap", { gracePeriodMs: MAX_GRACE_PERIOD_MS + 1 }],
    ["fractional grace", { gracePeriodMs: 1.5 }],
  ])("rejects %s parameters", (_name, options: ContractOptions) => {
    expect(() => contractFor(LENDER, {}, options)).toThrow(LatchError);
    try {
      contractFor(LENDER, {}, options);
    } catch (e) {
      expect(e).toBeInstanceOf(LatchError);
      expect((e as LatchError).code).toBe("INVALID_PARAMS");
    }
  });
});

describe.runIf(bundled)("Latch transaction builders", () => {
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
      expect(t.lenderStake).toBeNull();
      expect(t.offerId).toMatch(/^[0-9a-f]{64}$/);
      const out = built.outputs.find((o) => o.address === c.scriptAddress);
      expect(out).toBeDefined();
      expect(lovelace(out)).toBe(50_000_000n);
      expect(quantity(out, c.offerPolicyId + t.offerId)).toBe(1n);
      expect(c.scriptAddress).not.toBe("");
    });

    it("rejects a caller-supplied offerId that differs from the seed name", async () => {
      await rejects(
        lender().createOffer({
          principal: 50_000_000n,
          repayment: 55_000_000n,
          durationMs: ONE_DAY,
          collateralUnit: UNIT,
          collateralQuantity: 100n,
          offerId: "00".repeat(32),
        }),
        "INVALID_PARAMS",
      );
    });

    it("refuses the offer-token policy as collateral", async () => {
      const c = lender();
      await rejects(
        c.createOffer({
          principal: 50_000_000n,
          repayment: 55_000_000n,
          durationMs: ONE_DAY,
          collateralUnit: c.offerPolicyId + COLLATERAL_NAME,
          collateralQuantity: 100n,
        }),
        "INVALID_TERMS",
      );
    });

    it("records the lender's key stake credential from a base-address wallet", async () => {
      const c = stakedLender();
      const { terms: t } = await c.createOffer({
        principal: 50_000_000n,
        repayment: 55_000_000n,
        durationMs: ONE_DAY,
        collateralUnit: UNIT,
        collateralQuantity: 100n,
      });
      expect(t.lender).toBe(LENDER);
      expect(t.lenderStake).toBe(LENDER_STAKE);
      const decoded = decodeLoanDatum(serializeData(loanDatumToData({ state: "offer", terms: t })));
      expect(decoded).toEqual({ state: "offer", terms: t });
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

  describe("generated term cases", () => {
    // A small deterministic generator (mulberry32) explores valid terms and
    // single-field mutations. Valid generated offers must pass the real
    // validator through acceptOffer; mutated terms must fail validateTerms at
    // the same bounds the validator enforces.
    function generator(seed: number) {
      let state = seed >>> 0;
      return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
    }
    const between = (next: () => number, lo: number, hi: number) =>
      lo + Math.floor(next() * (hi - lo + 1));

    it("accepts generated valid terms, including the exact limits", () => {
      const next = generator(0x1a7c4);
      for (let i = 0; i < 60; i++) {
        const principal = BigInt(between(next, 1, 50_000)) * 1_000_000n;
        const repayment = principal + BigInt(between(next, 0, 50_000)) * 1_000_000n;
        const t = terms({
          principal,
          repayment,
          durationMs: BigInt(between(next, 1, 60 * 24 * 30)),
          collateralQuantity: BigInt(between(next, 1, 1_000_000)),
        });
        expect(() => validateTerms(t)).not.toThrow();
      }
      expect(() =>
        validateTerms(
          terms({
            durationMs: MAX_DURATION_MS,
            repayment: 50_000_000n,
            collateralQuantity: 1n,
          }),
        ),
      ).not.toThrow();
    });

    it("refuses generated single-field mutations", () => {
      const next = generator(0x5eed);
      const invalid: Array<(t: LoanTerms) => LoanTerms> = [
        (t) => ({ ...t, principal: 0n }),
        (t) => ({ ...t, repayment: t.principal - 1n }),
        (t) => ({ ...t, durationMs: 0n }),
        (t) => ({ ...t, durationMs: MAX_DURATION_MS + 1n }),
        (t) => ({ ...t, collateralQuantity: 0n }),
        (t) => ({ ...t, offerId: "zz" }),
        (t) => ({ ...t, lender: "not-a-hash" }),
      ];
      for (let i = 0; i < 60; i++) {
        const principal = BigInt(between(next, 1, 50_000)) * 1_000_000n;
        const base = terms({
          principal,
          repayment: principal + BigInt(between(next, 0, 50_000)) * 1_000_000n,
          durationMs: BigInt(between(next, 1, 60 * 24 * 30)),
          collateralQuantity: BigInt(between(next, 1, 1_000_000)),
        });
        expect(() => validateTerms(base)).not.toThrow();
        for (const mutate of invalid) {
          expect(() => validateTerms(mutate(base))).toThrow();
        }
      }
    });

    it("accepts three generated offers with the real validator", async () => {
      const next = generator(0xacc3);
      const c = borrower();
      for (let i = 0; i < 3; i++) {
        const principal = BigInt(between(next, 10, 100)) * 1_000_000n;
        const repayment = principal + BigInt(between(next, 0, 20)) * 1_000_000n;
        const durationMs = BigInt(between(next, 1, 60 * 24 * 30));
        const t = terms({
          principal,
          repayment,
          durationMs,
          collateralQuantity: BigInt(between(next, 1, 100)),
        });
        const offer = scriptUtxo(c, 20 + i, { lovelace: principal }, { state: "offer", terms: t });
        const { built, dueAt } = await c.acceptOffer(offer);
        expect(dueAt).toBe(BigInt(built.validity!.until!) + durationMs);
      }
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

    it("sets both validity bounds inside the 15-minute window", async () => {
      const c = borrower();
      const { built } = await c.acceptOffer(offerUtxo(c));
      expect(built.validity!.from).toBeTypeOf("number");
      const from = BigInt(built.validity!.from!);
      const until = BigInt(built.validity!.until!);
      expect(until).toBeGreaterThan(from);
      expect(until - from).toBeLessThanOrEqual(BigInt(MAX_ACCEPT_WINDOW_MS));
    });

    it("refuses a validity window above the 15-minute cap", async () => {
      const c = borrower();
      await rejects(
        c.acceptOffer(offerUtxo(c), { ttlMs: MAX_ACCEPT_WINDOW_MS + 1 }),
        "INVALID_PARAMS",
      );
      await rejects(c.acceptOffer(offerUtxo(c), { ttlMs: 0 }), "INVALID_PARAMS");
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

    it("works with custom fee and grace parameters", async () => {
      const c = contractFor(
        BORROWER,
        { [UNIT]: 100n },
        { protocolFees: { treasuryKeyHash: TREASURY, feeBps: 100 }, gracePeriodMs: 60_000 },
      );
      const { built } = await c.acceptOffer(offerUtxo(c));
      expect(built.redeemers.length).toBe(1);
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

    it("refuses an offer without its offer thread token", async () => {
      const c = borrower();
      const bare = utxo(
        15,
        c.scriptAddress,
        { lovelace: 50_000_000n },
        serializeData(loanDatumToData({ state: "offer", terms: terms() })),
      );
      await rejects(c.acceptOffer(bare), "MISSING_OFFER_TOKEN");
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

    it("adds no treasury output when the fee is off", async () => {
      const c = borrower();
      const built = await c.repay(activeUtxo(c));
      expect(built.outputs.find((o) => o.address === c.addressOfKey(TREASURY))).toBeUndefined();
    });

    it("pays the protocol fee to the treasury when the fee is on", async () => {
      const c = feeBorrower();
      const built = await c.repay(activeUtxo(c));
      const feeOut = built.outputs.find((o) => o.address === c.addressOfKey(TREASURY));
      expect(lovelace(feeOut)).toBe(MIN_FEE_LOVELACE);
      const toLender = built.outputs.find((o) => o.address === c.addressOfKey(LENDER));
      expect(lovelace(toLender)).toBe(55_000_000n);
    });

    it("pays a staked lender at the recorded base address", async () => {
      const c = borrower();
      const staked = terms({ lenderStake: LENDER_STAKE });
      const built = await c.repay(activeUtxo(c, DUE, staked));
      const toLender = built.outputs.find(
        (o) => o.address === baseAddress(LENDER, LENDER_STAKE),
      );
      expect(lovelace(toLender)).toBe(55_000_000n);
      expect(
        built.outputs.find((o) => o.address === c.addressOfKey(LENDER) && lovelace(o) >= 50_000_000n),
      ).toBeUndefined();
    });

    it("repays during the grace period", async () => {
      const c = borrower();
      world.now = Number(DUE) + 60_000;
      await expect(c.repay(activeUtxo(c))).resolves.toBeDefined();
    });

    it("caps the validity strictly before the grace deadline when it is near", async () => {
      const c = borrower();
      world.now = Number(GRACE_END) - 30_000;
      const built = await c.repay(activeUtxo(c));
      expect(BigInt(built.validity!.until!)).toBeLessThan(GRACE_END);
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

    it("refuses a non-positive or fractional ttlMs", async () => {
      const c = borrower();
      await rejects(c.repay(activeUtxo(c), { ttlMs: 0 }), "INVALID_PARAMS");
      await rejects(c.repay(activeUtxo(c), { ttlMs: -1_000 }), "INVALID_PARAMS");
      await rejects(c.repay(activeUtxo(c), { ttlMs: 1.5 }), "INVALID_PARAMS");
    });

    it("refuses once the grace period has ended", async () => {
      const c = borrower();
      world.now = Number(GRACE_END);
      await rejects(c.repay(activeUtxo(c)), "PAST_DUE");
    });
  });

  describe("claimDefault", () => {
    it("builds a transaction the validator accepts after the grace period", async () => {
      const c = lender();
      world.now = Number(GRACE_END) + 60_000;
      const built = await c.claimDefault(activeUtxo(c));
      expect(BigInt(built.validity!.from!)).toBeGreaterThan(GRACE_END);
      const toLender = built.outputs.find(
        (o) => o.address === address(LENDER) && quantity(o, UNIT) > 0n,
      );
      expect(quantity(toLender, UNIT)).toBe(100n);
    });

    it("works while the protocol is paused", async () => {
      setPaused(true);
      const c = lender();
      world.now = Number(GRACE_END) + 60_000;
      await expect(c.claimDefault(activeUtxo(c))).resolves.toBeDefined();
    });

    it("refuses inside the grace period", async () => {
      const c = lender();
      world.now = Number(DUE) + 60_000;
      await rejects(c.claimDefault(activeUtxo(c)), "NOT_DUE");
    });

    it("refuses before the due time", async () => {
      const c = lender();
      await rejects(c.claimDefault(activeUtxo(c)), "NOT_DUE");
    });

    it("refuses anyone but the lender", async () => {
      const c = stranger();
      world.now = Number(GRACE_END) + 60_000;
      await rejects(c.claimDefault(activeUtxo(c)), "WRONG_SIGNER");
    });
  });

  describe("cancelOffer", () => {
    it("builds a transaction the validator accepts", async () => {
      const c = lender();
      const built = await c.cancelOffer(offerUtxo(c));
      // One spend redeemer for the Offer and one mint redeemer to burn its token.
      expect(built.redeemers.length).toBe(2);
    });

    it("works while the protocol is paused", async () => {
      setPaused(true);
      const c = lender();
      await expect(c.cancelOffer(offerUtxo(c))).resolves.toBeDefined();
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
        utxo(
          15,
          c.scriptAddress,
          { lovelace: 50_000_000n },
          serializeData(loanDatumToData({ state: "offer", terms: terms() })),
        ),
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
