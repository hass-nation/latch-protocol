import { useEffect, useState } from "react";

import { SAMPLE_MODE } from "./config";

// Optional display metadata for a collateral asset (ticker, name, decimals),
// read from Blockfrost's asset endpoint. It is a convenience only: the on-chain
// datum holds the raw policy id, asset name and integer quantity, and every
// screen falls back to those when metadata is missing. In sample mode nothing
// is fetched (the sample policy ids are made up).

export type AssetMeta = {
  ticker: string | null;
  name: string | null;
  decimals: number | null;
};

const cache = new Map<string, AssetMeta | null>();
const pending = new Map<string, Promise<AssetMeta | null>>();

function textOf(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (text === "") return null;
  return text.length > 40 ? `${text.slice(0, 40)}…` : text;
}

function decimalsOf(value: unknown): number | null {
  const numeric =
    typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  return typeof numeric === "number" &&
    Number.isInteger(numeric) &&
    numeric >= 0 &&
    numeric <= 19
    ? numeric
    : null;
}

function parseAssetMeta(raw: unknown): AssetMeta | null {
  if (raw === null || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  const sources = [record.metadata, record.onchain_metadata].filter(
    (value): value is Record<string, unknown> =>
      value !== null && typeof value === "object",
  );
  let ticker: string | null = null;
  let name: string | null = null;
  let decimals: number | null = null;
  for (const source of sources) {
    ticker ??= textOf(source.ticker);
    name ??= textOf(source.name);
    decimals ??= decimalsOf(source.decimals);
  }
  if (ticker === null && name === null && decimals === null) return null;
  return { ticker, name, decimals };
}

/**
 * Look up metadata for one asset unit (policy id + hex asset name). Results,
 * including misses, are cached for the session; concurrent callers share one
 * request. Never throws: an unavailable provider or unknown asset returns null.
 */
export async function lookupAssetMeta(unit: string): Promise<AssetMeta | null> {
  if (SAMPLE_MODE || unit.length < 56) return null;
  if (cache.has(unit)) return cache.get(unit) ?? null;
  const existing = pending.get(unit);
  if (existing !== undefined) return existing;

  const request = (async () => {
    try {
      const { chainProvider } = await import("./chain");
      const raw = await chainProvider().get(`assets/${unit}`);
      const meta = parseAssetMeta(raw);
      cache.set(unit, meta);
      return meta;
    } catch {
      cache.set(unit, null);
      return null;
    } finally {
      pending.delete(unit);
    }
  })();
  pending.set(unit, request);
  return request;
}

/**
 * Metadata for every unit in `units`, keyed by unit. Units that are not known
 * yet are missing from the map (treat them as null). Only runs in live mode.
 */
export function useAssetMetadata(units: string[]): Record<string, AssetMeta | null> {
  const wanted = Array.from(new Set(units)).sort();
  const key = wanted.join("|");
  const [meta, setMeta] = useState<Record<string, AssetMeta | null>>(() => {
    const initial: Record<string, AssetMeta | null> = {};
    for (const unit of wanted) {
      if (cache.has(unit)) initial[unit] = cache.get(unit) ?? null;
    }
    return initial;
  });

  useEffect(() => {
    if (SAMPLE_MODE) return;
    let live = true;
    const list = key === "" ? [] : key.split("|");
    const missing = list.filter((unit) => !cache.has(unit));

    const syncKnown = () => {
      if (!live) return;
      setMeta((current) => {
        const next = { ...current };
        let changed = false;
        for (const unit of list) {
          const value = cache.get(unit) ?? null;
          if (!(unit in next) || next[unit] !== value) {
            next[unit] = value;
            changed = true;
          }
        }
        return changed ? next : current;
      });
    };

    if (missing.length === 0) {
      syncKnown();
      return () => {
        live = false;
      };
    }

    void Promise.all(
      missing.map(async (unit) => [unit, await lookupAssetMeta(unit)] as const),
    ).then((entries) => {
      if (!live) return;
      setMeta((current) => {
        const next = { ...current };
        for (const [unit, value] of entries) next[unit] = value;
        return next;
      });
    });

    return () => {
      live = false;
    };
  }, [key]);

  return meta;
}
