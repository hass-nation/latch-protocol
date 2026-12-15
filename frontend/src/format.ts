import type { UTxO } from "@meshsdk/core";
import { impliedApr } from "latch-protocol-off-chain";
import type { LoanTerms } from "latch-protocol-off-chain";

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

/** "1000 TOKEN" - token quantities are whole numbers, not ADA. */
export function collateralLabel(terms: LoanTerms): string {
  return `${terms.collateralQuantity.toString()} ${assetName(terms.collateralName)}`;
}

/**
 * The collateral unit (policy id and asset name), short enough for a card. The
 * exact unit is shown in the element's title.
 */
export function collateralUnitLabel(terms: LoanTerms): string {
  return `${shortHash(terms.collateralPolicy, 6)}.${assetName(terms.collateralName)}`;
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

/** "6 days left" or "3 h late". */
export function remainingLabel(dueAt: bigint, now = Date.now()): string {
  const ms = Number(dueAt) - now;
  if (ms <= 0) return `${relative(-ms)} late`;
  return `${relative(ms)} left`;
}

function relative(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} h`;
  return `${Math.round(hours / 24)} days`;
}
