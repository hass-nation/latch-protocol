// Local activity log: a receipt for transactions this browser submitted. It is
// a convenience only; the chain and the explorer link are the source of truth.

export type ActivityAction = "offer" | "accept" | "repay" | "claim" | "cancel";

export type ActivityEntry = {
  id: string;
  action: ActivityAction;
  /** Short action label, e.g. "Posted an offer". */
  summary: string;
  /** Terms context snapshot at the time of the action. */
  detail: string;
  txHash: string;
  /** POSIX milliseconds when the app recorded the entry. */
  at: number;
  network: string;
};

export const ACTIVITY_KEY = "latch.activity.v1";
export const MAX_ACTIVITY = 50;

const ACTIONS: readonly ActivityAction[] = ["offer", "accept", "repay", "claim", "cancel"];

// In-memory copy so a blocked or full localStorage never drops receipts added
// during this session.
let memoryActivity: ActivityEntry[] = [];
let storageUnavailable = false;

function isEntry(value: unknown): value is ActivityEntry {
  if (value === null || typeof value !== "object") return false;
  const entry = value as Partial<Record<keyof ActivityEntry, unknown>>;
  return (
    typeof entry.id === "string" &&
    typeof entry.action === "string" &&
    (ACTIONS as readonly string[]).includes(entry.action) &&
    typeof entry.summary === "string" &&
    typeof entry.detail === "string" &&
    typeof entry.txHash === "string" &&
    typeof entry.at === "number" &&
    Number.isFinite(entry.at) &&
    typeof entry.network === "string"
  );
}

/** Read and validate the locally stored history. Never throws. */
export function loadActivity(): ActivityEntry[] {
  if (storageUnavailable) return [...memoryActivity];
  try {
    const raw = window.localStorage.getItem(ACTIVITY_KEY);
    const parsed: unknown = raw === null ? [] : JSON.parse(raw);
    const entries = Array.isArray(parsed) ? parsed.filter(isEntry).slice(0, MAX_ACTIVITY) : [];
    memoryActivity = entries;
    return [...entries];
  } catch {
    storageUnavailable = true;
    return [...memoryActivity];
  }
}

/** Build a new entry with a stable id and the current time. */
export function makeActivityEntry(input: {
  action: ActivityAction;
  summary: string;
  detail: string;
  txHash: string;
  network: string;
}): ActivityEntry {
  const at = Date.now();
  return {
    id: `${at.toString(36)}-${input.txHash.slice(0, 12)}-${input.action}`,
    action: input.action,
    summary: input.summary.slice(0, 80),
    detail: input.detail.slice(0, 240),
    txHash: input.txHash,
    at,
    network: input.network,
  };
}

/** Prepend an entry, cap the list and persist it. Returns the new list. */
export function appendActivity(entry: ActivityEntry): ActivityEntry[] {
  const next = [entry, ...loadActivity().filter((item) => item.id !== entry.id)].slice(
    0,
    MAX_ACTIVITY,
  );
  memoryActivity = next;
  if (!storageUnavailable) {
    try {
      window.localStorage.setItem(ACTIVITY_KEY, JSON.stringify(next));
    } catch {
      // Storage may be blocked or full; keep the in-memory list for this session.
      storageUnavailable = true;
    }
  }
  return [...next];
}

/** Remove the locally stored history. Never throws. */
export function clearActivity(): void {
  memoryActivity = [];
  if (storageUnavailable) return;
  try {
    window.localStorage.removeItem(ACTIVITY_KEY);
  } catch {
    storageUnavailable = true;
  }
}
