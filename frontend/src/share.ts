// Share links for a single offer or active loan, and a small clipboard helper.

export type SharedRef = { kind: "offer" | "loan"; id: string };

/** Read ?offer=<id> or ?loan=<id> from the page URL. */
export function readSharedRef(search = window.location.search): SharedRef | null {
  const params = new URLSearchParams(search);
  for (const kind of ["offer", "loan"] as const) {
    const id = params.get(kind)?.trim();
    if (id !== undefined && id !== "") return { kind, id };
  }
  return null;
}

/** The absolute URL that opens this page with the given row selected. */
export function shareUrl(kind: SharedRef["kind"], id: string): string {
  const url = new URL(window.location.href);
  url.search = "";
  url.hash = "";
  url.searchParams.set(kind, id);
  return url.toString();
}

/** A DOM-safe id for a row: txHash#index contains characters that need encoding. */
export function rowElementId(id: string): string {
  return `latch-row-${encodeURIComponent(id)}`;
}

/** Copy text to the clipboard, with a textarea fallback for older browsers. */
export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to the legacy path (for example, denied permission).
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.top = "-1000px";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    return ok;
  } catch {
    return false;
  }
}
