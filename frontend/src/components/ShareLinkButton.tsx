import { useEffect, useState } from "react";

import { copyToClipboard, shareUrl, type SharedRef } from "../share";

/** Copy a direct link to one offer or active loan. */
export function ShareLinkButton({
  kind,
  id,
  className = "ghost-btn",
}: {
  kind: SharedRef["kind"];
  id: string;
  className?: string;
}) {
  const [status, setStatus] = useState<"idle" | "copied" | "failed">("idle");

  useEffect(() => {
    if (status === "idle") return;
    const timer = window.setTimeout(() => setStatus("idle"), 1_800);
    return () => window.clearTimeout(timer);
  }, [status]);

  const label = status === "copied" ? "Link copied" : status === "failed" ? "Copy failed" : "Copy link";
  const title =
    status === "copied"
      ? "The direct link is on your clipboard."
      : status === "failed"
        ? "The browser blocked the clipboard. Copy the address from the address bar instead."
        : `Copy a direct link to this ${kind}.`;

  return (
    <button
      type="button"
      className={className}
      title={title}
      aria-live="polite"
      onClick={() => {
        void copyToClipboard(shareUrl(kind, id)).then((ok) => setStatus(ok ? "copied" : "failed"));
      }}
    >
      {label}
    </button>
  );
}
