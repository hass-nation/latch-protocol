import type { UTxO } from "@meshsdk/core";
import { impliedApr } from "latch-protocol-off-chain/math";
import type { LoanTerms } from "latch-protocol-off-chain/math";

import type { AssetMeta } from "./assetMeta";

const LOVELACE = 1_000_000n;

/** Parse a decimal ADA string into lovelace, without floating-point rounding. */
export function parseAda(value: string, label = "amount"): bigint {
  const text = value.trim();
  if (!/^\d+(\.\d{1,6})?$/.test(text)) {
    throw new Error(`Enter the ${label} in ADA, with at most 6 decimals.`);
  }
  const [whole = "0", fraction = ""] = text.split(".");
  return BigInt(whole) * LOVELACE + BigInt(fraction.padEnd(6, "0"));
}

export function formatAda(lovelace: bigint): string {
  const whole = lovelace / LOVELACE;
  const fraction = (lovelace % LOVELACE).toString().padStart(6, "0").replace(/0+$/, "");
  return fraction === "" ? whole.toString() : `${whole}.${fraction}`;
}

export function shortHash(hash: string, head = 6): string {
  return hash.length <= head + 6 ? hash : `${hash.slice(0, head)}…${hash.slice(-4)}`;
}

export function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let index = 0; index < out.length; index += 1) {
    out[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return out;
}

/** A collateral asset name: its text when printable, else shortened hex. */
export function assetName(nameHex: string): string {
  // A native asset may have an empty name; that is not ADA. ADA has no policy
  // id at all, and the validator rejects it as collateral.
  if (nameHex === "") return "(unnamed)";
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(hexToBytes(nameHex));
    if (/^[\x20-\x7e]+$/.test(text)) return text;
  } catch {
    // Not UTF-8.
  }
  return nameHex.length > 10 ? `${nameHex.slice(0, 10)}…` : nameHex;
}

function groupThousands(digits: string): string {
  return digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/**
 * Format a token quantity exactly with its metadata decimals, without floating
 * point. Unknown decimals means the raw integer quantity, which is what the
 * chain stores.
 */
export function formatQuantity(quantity: bigint, decimals: number | null): string {
  if (decimals === null || decimals === 0) return groupThousands(quantity.toString());
  const negative = quantity < 0n;
  const absolute = negative ? -quantity : quantity;
  const scale = 10n ** BigInt(decimals);
  const whole = absolute / scale;
  const fraction = (absolute % scale)
    .toString()
    .padStart(decimals, "0")
    .replace(/0+$/, "");
  const formatted = fraction === "" ? groupThousands(whole.toString()) : `${groupThousands(whole.toString())}.${fraction}`;
  return negative ? `-${formatted}` : formatted;
}

/** The collateral symbol to show: ticker, then name, then the on-chain name. */
export function assetSymbol(nameHex: string, meta: AssetMeta | null = null): string {
  return meta?.ticker ?? meta?.name ?? assetName(nameHex);
}

/** "1,000 TOKEN" - the quantity formatted with decimals when metadata knows them. */
export function assetAmountLabel(
  quantity: bigint,
  nameHex: string,
  meta: AssetMeta | null = null,
): string {
  return `${formatQuantity(quantity, meta?.decimals ?? null)} ${assetSymbol(nameHex, meta)}`;
}

/** "1000 TOKEN" with any known ticker/decimals folded in. */
export function collateralLabel(terms: LoanTerms, meta: AssetMeta | null = null): string {
  return assetAmountLabel(terms.collateralQuantity, terms.collateralName, meta);
}

/**
 * The collateral unit (policy id and asset name), short enough for a card. The
 * exact unit is shown in the element's title.
 */
export function collateralUnitLabel(terms: LoanTerms): string {
  return `${shortHash(terms.collateralPolicy, 6)}.${assetName(terms.collateralName)}`;
}

/** "TOKEN · 6 decimals" when metadata is known, else null. */
export function assetMetaLabel(meta: AssetMeta | null): string | null {
  if (meta === null) return null;
  const parts: string[] = [];
  const symbol = meta.ticker ?? meta.name;
  if (symbol !== null) parts.push(symbol);
  if (meta.decimals !== null) parts.push(`${meta.decimals} decimals`);
  return parts.length === 0 ? null : parts.join(" · ");
}

export function lovelaceOf(utxo: UTxO): bigint {
  const entry = utxo.output.amount.find((asset) => asset.unit === "lovelace");
  return BigInt(entry?.quantity ?? "0");
}

export function termLabel(durationMs: bigint): string {
  const hours = Number(durationMs) / 3_600_000;
  if (hours < 1) return `${Math.round(Number(durationMs) / 60_000)} min`;
  if (hours < 48) return `${hours.toFixed(hours < 10 ? 1 : 0)} h`;
  return `${(hours / 24).toFixed(hours < 240 ? 1 : 0)} days`;
}

export function aprLabel(terms: LoanTerms): string {
  const apr = impliedApr(terms);
  return Number.isFinite(apr) && apr >= 0 ? `${apr.toFixed(1)}%` : "—";
}

/** Short due date for a figure cell: a loan term is at most 30 days. */
export function dueLabel(dueAt: bigint): string {
  return new Date(Number(dueAt)).toLocaleDateString(undefined, {
    day: "2-digit",
    month: "short",
  });
}

/** The exact due time, for tooltips and error messages. */
export function dueTimeLabel(dueAt: bigint): string {
  return new Date(Number(dueAt)).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });
}

/** Short date plus local time, for a deadline that can land on the due date. */
export function shortDateTimeLabel(at: bigint): string {
  return new Date(Number(at)).toLocaleString(undefined, {
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export type LoanPhase = "term" | "grace" | "claimable";

export type LoanClock = {
  phase: LoanPhase;
  /** Milliseconds until the due time (term) or until grace ends (grace); 0 after. */
  remainingMs: number;
  /** Short status text for the card: term left, grace left, or past grace. */
  status: string;
};

/** Where a loan sits relative to its due time and the grace window. */
export function loanClock(dueAt: bigint, graceMs: number, now = Date.now()): LoanClock {
  const due = Number(dueAt);
  const graceEnd = due + graceMs;
  if (now < due) {
    return { phase: "term", remainingMs: due - now, status: `${relative(due - now)} left` };
  }
  if (now < graceEnd) {
    return {
      phase: "grace",
      remainingMs: graceEnd - now,
      status: `grace: ${relative(graceEnd - now)} left`,
    };
  }
  return { phase: "claimable", remainingMs: 0, status: `${relative(now - graceEnd)} past grace` };
}

function relative(ms: number): string {
  if (ms < 60_000) return "<1 min";
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} h`;
  return `${Math.round(hours / 24)} days`;
}
