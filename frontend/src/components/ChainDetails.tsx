import type { ProtocolFees } from "latch-protocol-off-chain/math";

import { explorerAddress, NETWORK, SAMPLE_MODE } from "../config";
import { shortHash, termLabel } from "../format";

export function ChainDetails({
  script,
  settingsPolicy,
  graceMs,
  fees,
}: {
  script: { hash: string; address: string } | null;
  settingsPolicy: string | null;
  graceMs: number;
  fees: ProtocolFees;
}) {
  return (
    <section className="card">
      <header className="card-head">
        <h3>Chain details</h3>
        <span className="tag">{NETWORK}</span>
      </header>

      {script === null ? (
        <p className="empty">
          No script address yet. It is derived from the bundled blueprint and the Settings
          instance, so it appears once the app connects and the blueprint is built.
        </p>
      ) : (
        <dl className="details">
          <dt>Script address</dt>
          <dd>
            <a
              className="mono-link"
              href={explorerAddress(script.address)}
              target="_blank"
              rel="noreferrer"
              title={script.address}
            >
              {script.address}
            </a>
          </dd>
          <dt>Script hash</dt>
          <dd className="num">{script.hash}</dd>
        </dl>
      )}

      <dl className="details">
        <dt>Settings policy</dt>
        <dd className="num">
          {settingsPolicy ?? (SAMPLE_MODE ? "sample mode" : "not configured")}
        </dd>
        <dt>Grace period</dt>
        <dd>{termLabel(BigInt(graceMs))} after the due time</dd>
        <dt>Protocol fee</dt>
        <dd title={fees.treasuryKeyHash}>
          {fees.feeBps === 0
            ? "none (0 bps)"
            : `${fees.feeBps} bps, treasury ${shortHash(fees.treasuryKeyHash)}`}
        </dd>
      </dl>

      <p className="fine">
        The validator is parameterised by the Settings policy and token name, the treasury key
        hash, the fee in basis points, the grace period and the offer-token policy ID (derived from
        the bundled blueprint). Changing any of them gives a different script address. When the fee
        is on, the borrower pays at least 1 ADA as a separate treasury output.
      </p>
    </section>
  );
}
