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
  type NetworkInput,
  output,
  pubKeyAddress,
  referenceInput,
  resolveScriptHash,
  serializeAddressObj,
  spend,
  TxBuilder,
  type TxBuilderOptions,
  type Payer,
  type UTxO,
  validity,
} from "@meshsdk/core";

import {
  bundledBlueprint,
  findSettingsUtxo,
  findValidator,
  type GiftCardProvider,
  LANGUAGE_VERSION,
  type SettingsRef,
} from "./contract.js";
import { chainTime, decodeSettings } from "./settings.js";

// Off-chain bindings for the Latch loan validator (on-chain/validators/latch.ak).
// Like ./contract.ts, this module has no Node-only dependencies, so a browser
// frontend can import it and pass its CIP-30 wallet as the payer.
//
// Each builder returns a built, UNSIGNED transaction: `await built.sign()` then
// `await built.submit()` with a wallet payer, or hand `built.tx` to your own
// signer. Before building, each one checks what the validator will check and
// throws a `LatchError` naming the problem, so a user sees "the loan is not due
// yet" rather than a script failure.

/** Longest loan term the validator accepts: 30 days, in milliseconds. */
export const MAX_DURATION_MS = 2_592_000_000;

/** How long an accept or repay transaction stays valid by default: 10 minutes. */
export const DEFAULT_TTL_MS = 600_000;

/**
 * Widest validity window an Accept transaction may use: 15 minutes. The
 * borrower controls the transaction's upper bound, which anchors `due_at`, so
 * the validator caps the window to keep the due date near the acceptance time.
 */
export const MAX_ACCEPT_WINDOW_MS = 900_000;

/**
 * Gap between the due time and the start of default claims, by default: one
 * hour. Repayment stays open during the grace period.
 */
export const DEFAULT_GRACE_PERIOD_MS = 3_600_000;

/** Longest grace period the validator parameters allow: 7 days, in ms. */
export const MAX_GRACE_PERIOD_MS = 604_800_000;

/** Highest protocol fee, in basis points of the repayment: 10%. */
export const MAX_FEE_BPS = 1_000;

/**
 * Smallest treasury payment the builder makes when the fee is on: 1 ADA. The
 * validator asks for bottom-up basis points; a separate treasury output must
 * still hold the ledger's minimum ADA, so small loans pay this floor instead.
 */
export const MIN_FEE_LOVELACE = 1_000_000n;

/** Immutable loan economics, shared by the Offer and Active states. */
export type LoanTerms = {
  /** Hex identifier of the offer, unique per lender. */
  offerId: string;
  /** Payment key hash of the lender. */
  lender: string;
  /** Optional key stake credential hash of the lender, or null. */
  lenderStake: string | null;
  /** Lovelace lent. */
  principal: bigint;
  /** Lovelace the borrower must pay back to the lender. */
  repayment: bigint;
  /** Loan term, counted from the accept transaction's upper validity bound. */
  durationMs: bigint;
  collateralPolicy: string;
  /** Hex asset name. */
  collateralName: string;
  collateralQuantity: bigint;
};

export type LoanDatum =
  | { state: "offer"; terms: LoanTerms }
  | { state: "active"; terms: LoanTerms; borrower: string; dueAt: bigint };

/** A Latch UTxO with its decoded datum. */
export type LoanUtxo = { utxo: UTxO; datum: LoanDatum };

/** Protocol fee parameters applied to the validator at deployment. */
export type ProtocolFees = {
  /** Payment key hash that receives the fee on repayment. */
  treasuryKeyHash: string;
  /** Fee in basis points of the repayment (0 to MAX_FEE_BPS). */
  feeBps: number;
};

/** No fee and a placeholder treasury: the defaults when none are configured. */
export const DEFAULT_PROTOCOL_FEES: ProtocolFees = {
  treasuryKeyHash: "00".repeat(28),
  feeBps: 0,
};

export type LatchErrorCode =
  | "NO_BLUEPRINT"
  | "INVALID_TERMS"
  | "INVALID_PARAMS"
  | "NOT_A_LATCH_UTXO"
  | "WRONG_STATE"
  | "WRONG_SIGNER"
  | "SETTINGS_NOT_FOUND"
  | "PROTOCOL_PAUSED"
  | "NOT_DUE"
  | "PAST_DUE"
  | "UNDERFUNDED";

export class LatchError extends Error {
  constructor(
    readonly code: LatchErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "LatchError";
  }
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

// ---------------------------------------------------------------------------
// Checks the validator makes, done up front for a readable error.
// ---------------------------------------------------------------------------

const HEX = /^([0-9a-f]{2})*$/;
const HASH28 = /^[0-9a-f]{56}$/;

/** Throw INVALID_TERMS unless the validator would accept these terms. */
export function validateTerms(terms: LoanTerms): void {
  const problems: string[] = [];
  if (!HEX.test(terms.offerId) || terms.offerId.length === 0 || terms.offerId.length > 64)
    problems.push("offerId must be 1-32 bytes of hex");
  if (!HASH28.test(terms.lender)) problems.push("lender must be a 28-byte key hash");
  if (terms.lenderStake !== null && !HASH28.test(terms.lenderStake))
    problems.push("lenderStake must be a 28-byte key hash or null");
  if (terms.principal <= 0n) problems.push("principal must be positive");
  if (terms.repayment < terms.principal)
    problems.push("repayment must be at least the principal");
  if (terms.durationMs <= 0n || terms.durationMs > BigInt(MAX_DURATION_MS))
    problems.push(`duration must be between 1 ms and ${MAX_DURATION_MS} ms (30 days)`);
  if (!HASH28.test(terms.collateralPolicy))
    problems.push("collateral policy must be a 28-byte policy id (ADA cannot be collateral)");
  if (!HEX.test(terms.collateralName) || terms.collateralName.length > 64)
    problems.push("collateral asset name must be at most 32 bytes of hex");
  if (terms.collateralQuantity <= 0n) problems.push("collateral quantity must be positive");
  if (problems.length > 0) {
    throw new LatchError("INVALID_TERMS", `Invalid loan terms: ${problems.join("; ")}`);
  }
}

/**
 * The protocol fee the builder charges on a repayment of `repayment` lovelace:
 * `feeBps` basis points, rounded down, with a 1 ADA floor when the fee is on.
 * The floor keeps the treasury output at or above the ledger's minimum UTxO;
 * the validator only requires the basis-point amount, so paying the floor
 * always passes. Returns 0n when `feeBps` is 0.
 */
export function protocolFee(repayment: bigint, feeBps: number): bigint {
  if (feeBps === 0) return 0n;
  const scaled = (repayment * BigInt(feeBps)) / 10_000n;
  return scaled > MIN_FEE_LOVELACE ? scaled : MIN_FEE_LOVELACE;
}

/** What the borrower pays on repayment: the repayment plus the protocol fee. */
export function totalRepayment(repayment: bigint, feeBps: number): bigint {
  return repayment + protocolFee(repayment, feeBps);
}

/**
 * Simple interest implied by the terms, as an annual percentage: the spread
 * over the principal, scaled from the loan term to 365 days. The protocol fee
 * is not part of this figure: it goes to the treasury, not the lender.
 */
export function impliedApr(terms: Pick<LoanTerms, "principal" | "repayment" | "durationMs">): number {
  const spread = Number(terms.repayment - terms.principal) / Number(terms.principal);
  return (spread * (365 * 86_400_000)) / Number(terms.durationMs) * 100;
}

/** The asset unit (policy id + hex name) of the collateral. */
export function collateralUnit(terms: LoanTerms): string {
  return terms.collateralPolicy + terms.collateralName;
}

function randomOfferId(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function lovelaceOf(utxo: UTxO): bigint {
  const entry = utxo.output.amount.find((a) => a.unit === "lovelace");
  return BigInt(entry?.quantity ?? "0");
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
  /** Hex offer id; random 16 bytes when omitted. */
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

    let code = input.compiledCode;
    if (code === undefined) {
      if (bundledBlueprint === null) {
        throw new LatchError(
          "NO_BLUEPRINT",
          "No blueprint was bundled into this build. Build the on-chain component " +
            "(`just -f on-chain/Justfile build`), then rebuild the off-chain one.",
        );
      }
      code = findValidator(bundledBlueprint, "latch.spend");
    }
    this.scriptCbor = applyParamsToScript(code, [
      input.settings.policyId,
      input.settings.tokenName,
      this.fees.treasuryKeyHash,
      this.fees.feeBps,
      this.gracePeriodMs,
    ]);
    this.scriptHash = resolveScriptHash(this.scriptCbor, LANGUAGE_VERSION);
    this.scriptAddress = this.builder.scriptAddress({
      code: this.scriptCbor,
      version: LANGUAGE_VERSION,
    });
  }

  private get script() {
    return { code: this.scriptCbor, version: LANGUAGE_VERSION } as const;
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
    return datum;
  }

  /** Every Offer and Active loan at the script address. */
  async listLoans(): Promise<LoanUtxo[]> {
    const utxos = await this.input.provider.fetchAddressUTxOs(this.scriptAddress);
    return utxos.flatMap((utxo) => {
      const datum = utxo.output.plutusData ? decodeLoanDatum(utxo.output.plutusData) : null;
      return datum === null ? [] : [{ utxo, datum }];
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
    const terms: LoanTerms = {
      offerId: offer.offerId ?? randomOfferId(),
      lender: lender.keyHash,
      lenderStake: lender.stakeKeyHash,
      principal: offer.principal,
      repayment: offer.repayment,
      durationMs: offer.durationMs,
      collateralPolicy: offer.collateralUnit.slice(0, 56),
      collateralName: offer.collateralUnit.slice(56),
      collateralQuantity: offer.collateralQuantity,
    };
    validateTerms(terms);
    const built = await this.build([
      output({
        address: this.scriptAddress,
        value: { lovelace: terms.principal },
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
        value: { [collateralUnit(terms)]: terms.collateralQuantity },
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
