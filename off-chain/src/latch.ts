import {
  applyParamsToScript,
  type BuiltTx,
  type Data,
  deserializeAddress,
  deserializeDatum,
  guard,
  mConStr0,
  mConStr1,
  mConStr2,
  mConStr3,
  mint,
  type NetworkInput,
  output,
  pubKeyAddress,
  referenceInput,
  resolveDataHash,
  resolveScriptHash,
  serializeAddressObj,
  spend,
  toMeshUtxo,
  TxBuilder,
  type TxBuilderOptions,
  type Payer,
  type UTxO,
  validity,
} from "@meshsdk/core";

import {
  type Blueprint,
  bundledBlueprint,
  findSettingsUtxo,
  findValidator,
  type GiftCardProvider,
  LANGUAGE_VERSION,
  type SettingsRef,
} from "./contract.js";
import { chainTime, decodeSettings } from "./settings.js";

import {
  collateralUnit,
  DEFAULT_GRACE_PERIOD_MS,
  DEFAULT_PROTOCOL_FEES,
  DEFAULT_TTL_MS,
  impliedApr,
  LatchError,
  MAX_ACCEPT_WINDOW_MS,
  MAX_DURATION_MS,
  MAX_FEE_BPS,
  MAX_GRACE_PERIOD_MS,
  MIN_FEE_LOVELACE,
  protocolFee,
  totalRepayment,
  validateTerms,
} from "./math.js";
import type { LoanDatum, LoanTerms, ProtocolFees } from "./math.js";

export * from "./math.js";

const HASH28 = /^[0-9a-f]{56}$/;

// Off-chain bindings for the Latch loan validator (on-chain/validators/latch.ak).
// Like ./contract.ts, this module has no Node-only dependencies, so a browser
// frontend can import it and pass its CIP-30 wallet as the payer.
//
// Each builder returns a built, UNSIGNED transaction: `await built.sign()` then
// `await built.submit()` with a wallet payer, or hand `built.tx` to your own
// signer. Before building, each one checks what the validator will check and
// throws a `LatchError` naming the problem, so a user sees "the loan is not due
// yet" rather than a script failure.

/** A Latch UTxO with its decoded datum. */
export type LoanUtxo = { utxo: UTxO; datum: LoanDatum };

/** The offer-token minting policy derived from the blueprint. */
export type OfferPolicyArtifacts = { cbor: string; policyId: string };

/** Derive the unparameterized offer-token minting policy and its policy id. */
export function deriveOfferPolicy(blueprint: Blueprint): OfferPolicyArtifacts {
  const cbor = applyParamsToScript(findValidator(blueprint, "latch_offer.mint"), []);
  return { cbor, policyId: resolveScriptHash(cbor, LANGUAGE_VERSION) };
}

/** Parameter order of the Latch spend validator (must match latch.ak). */
export function latchValidatorParams(
  settings: SettingsRef,
  fees: ProtocolFees,
  gracePeriodMs: number,
  offerPolicyId: string,
): Array<string | number> {
  return [
    settings.policyId,
    settings.tokenName,
    fees.treasuryKeyHash,
    fees.feeBps,
    gracePeriodMs,
    offerPolicyId,
  ];
}

// ---------------------------------------------------------------------------
// Encoding. Constructor indices follow the Aiken type declarations:
//   LoanDatum: Offer = 0, Active = 1
//   Action:    Accept = 0, Repay = 1, ClaimDefault = 2, CancelOffer = 3
//   Option:    Some = 0, None = 1
// ---------------------------------------------------------------------------

/**
 * Encode the Aiken `Option<VerificationKeyHash>` of the lender stake field.
 * Aiken's Option is `Constr 0 [x]` for Some(x) and `Constr 1 []` for None.
 */
function optionData(value: string | null): Data {
  return value === null ? mConStr1([]) : mConStr0([value]);
}

export function termsToData(terms: LoanTerms): Data {
  return mConStr0([
    terms.offerId,
    terms.lender,
    optionData(terms.lenderStake),
    terms.principal,
    terms.repayment,
    terms.durationMs,
    terms.collateralPolicy,
    terms.collateralName,
    terms.collateralQuantity,
  ]);
}

export function loanDatumToData(datum: LoanDatum): Data {
  return datum.state === "offer"
    ? mConStr0([termsToData(datum.terms)])
    : mConStr1([termsToData(datum.terms), datum.borrower, datum.dueAt]);
}

export const redeemers = {
  accept: (borrower: string): Data => mConStr0([borrower]),
  repay: (): Data => mConStr1([]),
  claimDefault: (): Data => mConStr2([]),
  cancelOffer: (): Data => mConStr3([]),
};

/** Redeemers of the offer-token minting policy: Create = 0, Burn = 1. */
export const offerTokenRedeemers = {
  create: (): Data => mConStr0([]),
  burn: (): Data => mConStr1([]),
};

type PlutusJson = {
  constructor?: number | bigint;
  fields?: PlutusJson[];
  int?: number | bigint;
  bytes?: string;
};

function constrOf(value: PlutusJson | undefined, arity: number): PlutusJson[] | null {
  const index = value?.constructor;
  if (typeof index !== "number" && typeof index !== "bigint") return null;
  if (!Array.isArray(value?.fields) || value.fields.length !== arity) return null;
  return value.fields;
}

function bytesOf(value: PlutusJson | undefined): string {
  if (typeof value?.bytes !== "string") throw new Error("expected bytes");
  return value.bytes;
}

function intOf(value: PlutusJson | undefined): bigint {
  if (value?.int === undefined) throw new Error("expected an integer");
  return BigInt(value.int);
}

/** Decode an Aiken `Option<ByteArray>` field: Some is 0 with one field, None is 1 with none. */
function optionOf(value: PlutusJson | undefined): string | null {
  const index = Number(value?.constructor);
  if (index === 0) {
    const f = constrOf(value, 1);
    if (f !== null) return bytesOf(f[0]);
  }
  if (index === 1) {
    if (constrOf(value, 0) !== null) return null;
  }
  throw new Error("bad Option");
}

function decodeTerms(value: PlutusJson | undefined): LoanTerms {
  const f = constrOf(value, 9);
  if (f === null || Number(value!.constructor) !== 0) throw new Error("bad LoanTerms");
  return {
    offerId: bytesOf(f[0]),
    lender: bytesOf(f[1]),
    lenderStake: optionOf(f[2]),
    principal: intOf(f[3]),
    repayment: intOf(f[4]),
    durationMs: intOf(f[5]),
    collateralPolicy: bytesOf(f[6]),
    collateralName: bytesOf(f[7]),
    collateralQuantity: intOf(f[8]),
  };
}

/** Decode a Latch inline datum (CBOR hex), or return null if it is not one. */
export function decodeLoanDatum(datumCbor: string): LoanDatum | null {
  try {
    const json = deserializeDatum<PlutusJson>(datumCbor);
    const index = Number(json.constructor);
    if (index === 0) {
      const f = constrOf(json, 1);
      if (f === null) return null;
      return { state: "offer", terms: decodeTerms(f[0]) };
    }
    if (index === 1) {
      const f = constrOf(json, 3);
      if (f === null) return null;
      return {
        state: "active",
        terms: decodeTerms(f[0]),
        borrower: bytesOf(f[1]),
        dueAt: intOf(f[2]),
      };
    }
    return null;
  } catch {
    return null;
  }
}

function lovelaceOf(utxo: UTxO): bigint {
  const entry = utxo.output.amount.find((a) => a.unit === "lovelace");
  return BigInt(entry?.quantity ?? "0");
}

function assetQuantityOf(utxo: UTxO, unit: string): bigint {
  const entry = utxo.output.amount.find((a) => a.unit === unit);
  return BigInt(entry?.quantity ?? "0");
}

/**
 * The offer token name derived from a wallet UTxO: blake2b-256 of the
 * serialised OutputReference. Mirrors `offer_token_name` in latch_offer.ak.
 * Because the seed UTxO can be spent only once, the name is unique.
 */
function offerTokenNameForSeed(seed: UTxO): string {
  return resolveDataHash(mConStr0([seed.input.txHash, seed.input.outputIndex]));
}

function networkIdOf(network: NetworkInput): 0 | 1 {
  if (network === "mainnet") return 1;
  if (typeof network === "object" && network !== null && "networkId" in network) {
    return (network as { networkId?: number }).networkId === 1 ? 1 : 0;
  }
  return 0;
}

// ---------------------------------------------------------------------------
// The contract.
// ---------------------------------------------------------------------------

export type LatchContractInput = {
  /** Reads chain state and submits. */
  provider: GiftCardProvider;
  /** "preview", "preprod", "mainnet", or a devnet's `customNetwork(...)`. */
  network: NetworkInput;
  /**
   * Who pays fees, gets change and signs: a wallet (CIP-30 or MeshWallet), or a
   * `{ changeAddress, utxos }` snapshot. Its payment key is the lender for
   * createOffer / cancelOffer / claimDefault and the borrower for accept / repay.
   */
  wallet: Payer;
  /** The Settings instance whose pause flag gates acceptance. */
  settings: SettingsRef;
  /**
   * Protocol fee parameters applied to the validator. The defaults are no fee
   * (0 bps) and an all-zero treasury key hash. Changing them changes the script
   * address, so the frontend, CLI and deployment must use the same values.
   */
  protocolFees?: ProtocolFees;
  /**
   * Grace period in milliseconds after the due time (0 to MAX_GRACE_PERIOD_MS).
   * The default is one hour. Changing it changes the script address too.
   */
  gracePeriodMs?: number;
  /**
   * Builder options to use in place of reading them from the provider, such as
   * `params` and `costModels` for an offline build. Mainly for tests.
   */
  builderOptions?: Partial<TxBuilderOptions>;
  /** The chain's current time (POSIX ms). Defaults to the latest block's time. */
  now?: () => Promise<number>;
  /** Compiled validator to use instead of the bundled blueprint's. */
  compiledCode?: string;
};

export type CreateOfferInput = {
  principal: bigint;
  repayment: bigint;
  durationMs: bigint;
  /** Collateral asset unit: policy id followed by the hex asset name. */
  collateralUnit: string;
  collateralQuantity: bigint;
  /**
   * Optional hex offer id. The id is derived from the seed UTxO (the 32-byte
   * hash that names the offer token); a supplied value must match it.
   */
  offerId?: string;
};

export class LatchContract {
  private readonly input: LatchContractInput;
  private readonly builder: TxBuilder;
  /** The validator applied to the Settings parameters, in CBOR hex. */
  readonly scriptCbor: string;
  /** The validator's script hash (its payment credential). */
  readonly scriptHash: string;
  /** The enterprise address offers are posted to. */
  readonly scriptAddress: string;
  /** The offer-token minting policy id applied to the validator. */
  readonly offerPolicyId: string;
  /** The unparameterized offer-token minting policy (CBOR). */
  private readonly offerPolicyCbor: string;
  /** The protocol fee parameters applied to the validator. */
  readonly fees: ProtocolFees;
  /** The grace period after the due time, in milliseconds. */
  readonly gracePeriodMs: number;

  constructor(input: LatchContractInput) {
    this.input = input;
    this.builder = new TxBuilder({
      network: input.network,
      provider: input.provider,
      ...input.builderOptions,
    });

    const fees = input.protocolFees ?? DEFAULT_PROTOCOL_FEES;
    const gracePeriodMs = input.gracePeriodMs ?? DEFAULT_GRACE_PERIOD_MS;
    if (!Number.isSafeInteger(fees.feeBps) || fees.feeBps < 0 || fees.feeBps > MAX_FEE_BPS) {
      throw new LatchError(
        "INVALID_PARAMS",
        `feeBps must be a whole number from 0 to ${MAX_FEE_BPS}.`,
      );
    }
    if (!HASH28.test(fees.treasuryKeyHash)) {
      throw new LatchError("INVALID_PARAMS", "treasuryKeyHash must be a 28-byte hex key hash.");
    }
    if (
      !Number.isSafeInteger(gracePeriodMs) ||
      gracePeriodMs < 0 ||
      gracePeriodMs > MAX_GRACE_PERIOD_MS
    ) {
      throw new LatchError(
        "INVALID_PARAMS",
        `gracePeriodMs must be a whole number from 0 to ${MAX_GRACE_PERIOD_MS}.`,
      );
    }
    this.fees = { treasuryKeyHash: fees.treasuryKeyHash, feeBps: fees.feeBps };
    this.gracePeriodMs = gracePeriodMs;

    if (bundledBlueprint === null) {
      throw new LatchError(
        "NO_BLUEPRINT",
        "No blueprint was bundled into this build. Build the on-chain component " +
          "(`just -f on-chain/Justfile build`), then rebuild the off-chain one.",
      );
    }
    const code = input.compiledCode ?? findValidator(bundledBlueprint, "latch.spend");
    const offer = deriveOfferPolicy(bundledBlueprint);
    this.offerPolicyCbor = offer.cbor;
    this.offerPolicyId = offer.policyId;
    this.scriptCbor = applyParamsToScript(
      code,
      latchValidatorParams(input.settings, this.fees, this.gracePeriodMs, this.offerPolicyId),
    );
    this.scriptHash = resolveScriptHash(this.scriptCbor, LANGUAGE_VERSION);
    this.scriptAddress = this.builder.scriptAddress({
      code: this.scriptCbor,
      version: LANGUAGE_VERSION,
    });
  }

  private get script() {
    return { code: this.scriptCbor, version: LANGUAGE_VERSION } as const;
  }

  private get offerScript() {
    return { code: this.offerPolicyCbor, version: LANGUAGE_VERSION } as const;
  }

  private burnOfferToken(offerId: string) {
    return mint.plutus({
      script: this.offerScript,
      redeemer: { data: offerTokenRedeemers.burn() },
      assets: { [offerId]: -1n },
      label: "offerTokenBurn",
    });
  }

  private async now(): Promise<number> {
    return this.input.now ? this.input.now() : chainTime(this.input.provider);
  }

  /** The payer's change address, payment key hash and optional key stake hash. */
  private async signer(): Promise<{
    address: string;
    keyHash: string;
    stakeKeyHash: string | null;
  }> {
    const { changeAddress } = await this.builder.readPayer(this.input.wallet);
    const { pubKeyHash, stakeCredentialHash } = deserializeAddress(changeAddress);
    if (!pubKeyHash) {
      throw new LatchError(
        "WRONG_SIGNER",
        "The wallet's change address has no payment key; Latch needs a key-based wallet.",
      );
    }
    // Only a key stake credential can be recorded in the terms. An enterprise
    // address returns an empty string; a script stake credential is not stored.
    const stakeKeyHash = HASH28.test(stakeCredentialHash ?? "") ? stakeCredentialHash : null;
    return { address: changeAddress, keyHash: pubKeyHash, stakeKeyHash };
  }

  /**
   * An address for a payment key hash on this network: a base address carrying
   * the stake credential when one is given, else the enterprise address.
   */
  addressOfKey(keyHash: string, stakeKeyHash: string | null = null): string {
    return serializeAddressObj(
      pubKeyAddress(keyHash, stakeKeyHash ?? undefined),
      networkIdOf(this.input.network),
    );
  }

  private build(parts: Parameters<TxBuilder["build"]>[0]): Promise<BuiltTx> {
    return this.builder.build(parts, { payer: this.input.wallet });
  }

  /** Decode a UTxO at the script, or throw NOT_A_LATCH_UTXO. */
  readLoan(utxo: UTxO): LoanDatum {
    const atScript = deserializeAddress(utxo.output.address).scriptHash === this.scriptHash;
    const datum =
      atScript && utxo.output.plutusData
        ? decodeLoanDatum(utxo.output.plutusData)
        : null;
    if (datum === null) {
      throw new LatchError(
        "NOT_A_LATCH_UTXO",
        `${utxo.input.txHash}#${utxo.input.outputIndex} is not a Latch loan at ${this.scriptAddress}`,
      );
    }
    if (assetQuantityOf(utxo, this.offerPolicyId + datum.terms.offerId) !== 1n) {
      throw new LatchError(
        "MISSING_OFFER_TOKEN",
        `${utxo.input.txHash}#${utxo.input.outputIndex} does not hold its one Latch offer token. ` +
          "Only offers created with a valid thread token can move through the protocol.",
      );
    }
    return datum;
  }

  /** Every Offer and Active loan at the script address. */
  async listLoans(): Promise<LoanUtxo[]> {
    const utxos = await this.input.provider.fetchAddressUTxOs(this.scriptAddress);
    return utxos.flatMap((utxo) => {
      const datum = utxo.output.plutusData ? decodeLoanDatum(utxo.output.plutusData) : null;
      if (datum === null) return [];
      // Ignore forged or legacy UTxOs that do not hold their one offer token.
      return assetQuantityOf(utxo, this.offerPolicyId + datum.terms.offerId) === 1n
        ? [{ utxo, datum }]
        : [];
    });
  }

  /** Open offers that hold the principal they promise. */
  async listOffers(): Promise<LoanUtxo[]> {
    return (await this.listLoans()).filter(
      ({ utxo, datum }) => datum.state === "offer" && lovelaceOf(utxo) >= datum.terms.principal,
    );
  }

  /**
   * Post an offer: lock `principal` lovelace at the script with the terms in an
   * inline datum. The wallet's payment key becomes the lender, and its key
   * stake credential (when the change address has one) is recorded so repayment
   * can return to a delegated address.
   */
  createOffer = async (offer: CreateOfferInput): Promise<{ built: BuiltTx; terms: LoanTerms }> => {
    const lender = await this.signer();
    if (!/^[0-9a-f]{56}([0-9a-f]{2})*$/.test(offer.collateralUnit)) {
      throw new LatchError(
        "INVALID_TERMS",
        "collateralUnit must be a policy id followed by a hex asset name",
      );
    }
    const { utxos } = await this.builder.readPayer(this.input.wallet);
    const rawSeed = utxos[0];
    if (rawSeed === undefined) {
      throw new LatchError("UNDERFUNDED", "No UTxOs found in wallet to seed an offer.");
    }
    const seed = toMeshUtxo(rawSeed);
    const offerId = offerTokenNameForSeed(seed);
    if (offer.offerId !== undefined && offer.offerId !== offerId) {
      throw new LatchError(
        "INVALID_PARAMS",
        "offerId is derived from the seed UTxO and cannot be chosen by the caller.",
      );
    }
    const collateralPolicy = offer.collateralUnit.slice(0, 56);
    if (collateralPolicy === this.offerPolicyId) {
      throw new LatchError(
        "INVALID_TERMS",
        "The Latch offer-token policy cannot be used as collateral.",
      );
    }
    const terms: LoanTerms = {
      offerId,
      lender: lender.keyHash,
      lenderStake: lender.stakeKeyHash,
      principal: offer.principal,
      repayment: offer.repayment,
      durationMs: offer.durationMs,
      collateralPolicy,
      collateralName: offer.collateralUnit.slice(56),
      collateralQuantity: offer.collateralQuantity,
    };
    validateTerms(terms);
    const built = await this.build([
      // Spend the seed UTxO explicitly: the mint policy derives the unique
      // token name from this spent reference.
      spend.pubKey({ utxo: seed, label: "offerSeed" }),
      mint.plutus({
        script: this.offerScript,
        redeemer: { data: offerTokenRedeemers.create() },
        assets: { [terms.offerId]: 1n },
        label: "offerToken",
      }),
      output({
        address: this.scriptAddress,
        value: {
          lovelace: terms.principal,
          [this.offerPolicyId + terms.offerId]: 1n,
        },
        datum: { type: "inline", data: loanDatumToData({ state: "offer", terms }) },
        label: "offer",
      }),
      guard.pubKey({ keyHash: lender.keyHash, label: "lender" }),
    ]);
    return { built, terms };
  };

  /**
   * Accept an offer: lock the collateral in an Active continuation, take the
   * principal, and record the wallet's payment key as the borrower. The loan is
   * due `durationMs` after the transaction's upper validity bound. Both validity
   * bounds are set: the transaction is valid from the current slot to the start
   * of the slot `ttlMs` ahead (at most 15 minutes ahead, by default 10).
   */
  acceptOffer = async (
    offerUtxo: UTxO,
    options: { ttlMs?: number } = {},
  ): Promise<{ built: BuiltTx; dueAt: bigint }> => {
    const datum = this.readLoan(offerUtxo);
    if (datum.state !== "offer") {
      throw new LatchError("WRONG_STATE", "This loan has already been accepted.");
    }
    const { terms } = datum;
    validateTerms(terms);
    if (lovelaceOf(offerUtxo) < terms.principal) {
      throw new LatchError("UNDERFUNDED", "The offer holds less ADA than its principal.");
    }
    const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0 || ttlMs > MAX_ACCEPT_WINDOW_MS) {
      throw new LatchError(
        "INVALID_PARAMS",
        `ttlMs must be a whole number from 1 to ${MAX_ACCEPT_WINDOW_MS} ms (15 minutes).`,
      );
    }
    const settingsUtxo = await this.settingsUtxo();
    if (decodeSettings(settingsUtxo.output.plutusData!).state.paused) {
      throw new LatchError(
        "PROTOCOL_PAUSED",
        "The protocol is paused: new loans cannot be accepted. Repayment and default claims still work.",
      );
    }
    const borrower = await this.signer();

    // The validator sets due_at from the upper bound it sees, which is the start
    // of the slot `invalidHereafter`; take that slot explicitly so the datum
    // carries exactly that time. The lower bound is the current slot, so the
    // validator's 15-minute window check sees a finite, short interval.
    const now = await this.now();
    const fromSlot = this.builder.slotAt(now);
    const slot = this.builder.slotAt(now + ttlMs);
    if (slot <= fromSlot) {
      throw new LatchError(
        "INVALID_PARAMS",
        "ttlMs is shorter than one slot; use at least 1000 ms on a one-second network.",
      );
    }
    const acceptUntil = BigInt(this.builder.timeAt(slot));
    const dueAt = acceptUntil + terms.durationMs;

    const built = await this.build([
      spend.plutus({
        utxo: offerUtxo,
        script: this.script,
        redeemer: { data: redeemers.accept(borrower.keyHash) },
        label: "offer",
      }),
      referenceInput({ utxo: settingsUtxo, label: "settings" }),
      output({
        // Same address as the offer, stake part included: the validator checks it.
        address: offerUtxo.output.address,
        value: {
          [collateralUnit(terms)]: terms.collateralQuantity,
          [this.offerPolicyId + terms.offerId]: 1n,
        },
        datum: {
          type: "inline",
          data: loanDatumToData({ state: "active", terms, borrower: borrower.keyHash, dueAt }),
        },
        label: "active",
      }),
      output({
        address: borrower.address,
        value: { lovelace: terms.principal },
        label: "principal",
      }),
      guard.pubKey({ keyHash: borrower.keyHash, label: "borrower" }),
      validity({ invalidBefore: fromSlot, invalidHereafter: slot }),
    ]);
    return { built, dueAt };
  };

  /**
   * Repay an active loan: pay the lender (to the recorded stake credential when
   * there is one), pay the protocol fee to the treasury when the fee is on, and
   * take the collateral back. The wallet must be the recorded borrower. The
   * validity interval stays strictly before due time plus the grace period.
   */
  repay = async (activeUtxo: UTxO, options: { ttlMs?: number } = {}): Promise<BuiltTx> => {
    const datum = this.readLoan(activeUtxo);
    if (datum.state !== "active") {
      throw new LatchError("WRONG_STATE", "This offer has not been accepted, so there is nothing to repay.");
    }
    const borrower = await this.signer();
    if (borrower.keyHash !== datum.borrower) {
      throw new LatchError("WRONG_SIGNER", "Only the borrower who accepted this loan can repay it.");
    }
    if (
      options.ttlMs !== undefined &&
      (!Number.isSafeInteger(options.ttlMs) || options.ttlMs <= 0)
    ) {
      throw new LatchError("INVALID_PARAMS", "ttlMs must be a positive whole number of milliseconds.");
    }
    const now = await this.now();
    const { terms } = datum;
    // The validator requires the whole interval strictly before due + grace.
    // One millisecond of margin keeps the slot at or before the deadline from
    // landing on it; the slot rounding only moves the bound earlier.
    const graceDeadline = datum.dueAt + BigInt(this.gracePeriodMs);
    const until = Math.min(now + (options.ttlMs ?? DEFAULT_TTL_MS), Number(graceDeadline) - 1);
    if (this.builder.slotAt(until) <= this.builder.slotAt(now)) {
      throw new LatchError(
        "PAST_DUE",
        "The grace period has ended; this loan can no longer be repaid.",
      );
    }
    const fee = protocolFee(terms.repayment, this.fees.feeBps);
    const feeOutput =
      fee > 0n
        ? [
            output({
              address: this.addressOfKey(this.fees.treasuryKeyHash),
              value: { lovelace: fee },
              label: "fee",
            }),
          ]
        : [];
    return this.build([
      spend.plutus({
        utxo: activeUtxo,
        script: this.script,
        redeemer: { data: redeemers.repay() },
        label: "loan",
      }),
      this.burnOfferToken(terms.offerId),
      output({
        address: this.addressOfKey(terms.lender, terms.lenderStake),
        value: { lovelace: terms.repayment },
        label: "repayment",
      }),
      ...feeOutput,
      output({
        address: borrower.address,
        value: { [collateralUnit(terms)]: terms.collateralQuantity },
        label: "collateral",
      }),
      guard.pubKey({ keyHash: borrower.keyHash, label: "borrower" }),
      validity({ until }),
    ]);
  };

  /**
   * Claim the collateral of a loan that was not repaid by the end of its grace
   * period. The wallet must be the lender.
   */
  claimDefault = async (activeUtxo: UTxO): Promise<BuiltTx> => {
    const datum = this.readLoan(activeUtxo);
    if (datum.state !== "active") {
      throw new LatchError("WRONG_STATE", "This offer has not been accepted; cancel it instead.");
    }
    const lender = await this.signer();
    if (lender.keyHash !== datum.terms.lender) {
      throw new LatchError("WRONG_SIGNER", "Only the lender can claim a defaulted loan.");
    }
    // The lower bound must be strictly after due + grace; the ledger rounds
    // `from` up to a slot start.
    const graceDeadline = datum.dueAt + BigInt(this.gracePeriodMs);
    const from = Number(graceDeadline) + 1;
    const now = await this.now();
    if (this.builder.slotAt(from, "up") > this.builder.slotAt(now)) {
      throw new LatchError(
        "NOT_DUE",
        `The loan is not due until ${new Date(Number(graceDeadline)).toISOString()} (after the grace period).`,
      );
    }
    return this.build([
      spend.plutus({
        utxo: activeUtxo,
        script: this.script,
        redeemer: { data: redeemers.claimDefault() },
        label: "loan",
      }),
      this.burnOfferToken(datum.terms.offerId),
      output({
        address: lender.address,
        value: { [collateralUnit(datum.terms)]: datum.terms.collateralQuantity },
        label: "collateral",
      }),
      guard.pubKey({ keyHash: lender.keyHash, label: "lender" }),
      validity({ from }),
    ]);
  };

  /** Withdraw an offer nobody has accepted. The wallet must be the lender. */
  cancelOffer = async (offerUtxo: UTxO): Promise<BuiltTx> => {
    const datum = this.readLoan(offerUtxo);
    if (datum.state !== "offer") {
      throw new LatchError("WRONG_STATE", "An accepted loan cannot be cancelled.");
    }
    const lender = await this.signer();
    if (lender.keyHash !== datum.terms.lender) {
      throw new LatchError("WRONG_SIGNER", "Only the lender can cancel this offer.");
    }
    return this.build([
      spend.plutus({
        utxo: offerUtxo,
        script: this.script,
        redeemer: { data: redeemers.cancelOffer() },
        label: "offer",
      }),
      this.burnOfferToken(datum.terms.offerId),
      output({
        address: lender.address,
        value: { lovelace: datum.terms.principal },
        label: "principal",
      }),
      guard.pubKey({ keyHash: lender.keyHash, label: "lender" }),
    ]);
  };

  private async settingsUtxo(): Promise<UTxO> {
    const utxo = await findSettingsUtxo(this.input.provider, this.input.settings);
    if (utxo === undefined) {
      throw new LatchError(
        "SETTINGS_NOT_FOUND",
        `Settings UTxO not found at ${this.input.settings.address}. ` +
          "Launch the Settings instance first (`just -f off-chain/Justfile settings-init`).",
      );
    }
    return utxo;
  }
}
