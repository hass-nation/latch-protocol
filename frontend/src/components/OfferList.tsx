import { protocolFee, totalRepayment } from "latch-protocol-off-chain";

import type { AssetMeta } from "../assetMeta";
import { FEE_BPS } from "../config";
import {
  aprLabel,
  assetMetaLabel,
  collateralLabel,
  collateralUnitLabel,
  formatAda,
  shortHash,
  termLabel,
} from "../format";
import type { LoanRow } from "../types";
import type { Session } from "../wallet";
import { Figure } from "./Figure";

export function OfferList({
  rows,
  assetMeta,
  note = null,
  session,
  busy,
  disabledReason,
  onAccept,
  onCancel,
}: {
  rows: LoanRow[];
  assetMeta: Record<string, AssetMeta | null>;
  note?: string | null;
  session: Session | null;
  busy: string | null;
  disabledReason: string | null;
  onAccept: (row: LoanRow) => void;
  onCancel: (row: LoanRow) => void;
}) {
  const offers = rows.filter((row) => row.datum.state === "offer");

  return (
    <section className="card">
      <header className="card-head">
        <h3>Open offers</h3>
        <span className="count">{offers.length}</span>
      </header>

      {offers.length === 0 ? (
        <p className="empty">No open offers at the script address yet.</p>
      ) : (
        <ul className="loans">
          {offers.map((row) => {
            if (row.datum.state !== "offer") return null;
            const terms = row.datum.terms;
            const unit = terms.collateralPolicy + terms.collateralName;
            const meta = assetMeta[unit] ?? null;
            const metaLabel = assetMetaLabel(meta);
            const fee = protocolFee(terms.repayment, FEE_BPS);
            const total = totalRepayment(terms.repayment, FEE_BPS);
            const isLender = session?.keyHash === terms.lender;
            const acceptBlocked = !session
              ? "Connect a wallet to accept."
              : (disabledReason ?? (busy !== null ? "Another transaction is in progress." : null));
            const acceptTitle =
              acceptBlocked ??
              `Lock ${collateralLabel(terms, meta)} and receive ${formatAda(terms.principal)} ADA; you must repay ${formatAda(total)} ADA${fee > 0n ? " including the protocol fee" : ""}.`;
            const confirmText =
              "Accept this loan?\n\n" +
              `Collateral you lock: ${collateralLabel(terms, meta)}\n` +
              `Asset unit: ${unit}\n` +
              `Principal you receive: ${formatAda(terms.principal)} ADA\n` +
              `You must repay: ${formatAda(total)} ADA` +
              (fee > 0n
                ? ` (${formatAda(terms.repayment)} ADA to the lender + ${formatAda(fee)} ADA protocol fee)`
                : "") +
              "\n\nLatch has no price oracle and cannot check what the collateral is worth. Continue?";

            return (
              <li className="loan" key={row.id}>
                <div className="loan-top">
                  <span className="tag">offer</span>
                  <span className="loan-ref num" title={row.id}>
                    {row.sample ? "sample data" : shortHash(row.id, 12)}
                  </span>
                  {isLender ? <span className="tag tag-you">you lend</span> : null}
                </div>

                <div className="figures">
                  <Figure label="borrow" value={`${formatAda(terms.principal)} ADA`} />
                  <Figure
                    label="repay"
                    value={`${formatAda(total)} ADA`}
                    title={
                      fee > 0n
                        ? `Total the borrower pays: ${formatAda(terms.repayment)} ADA to the lender plus ${formatAda(fee)} ADA protocol fee.`
                        : `Paid to the lender at repayment (${formatAda(terms.repayment)} ADA).`
                    }
                  />
                  {fee > 0n ? (
                    <Figure
                      label="protocol fee"
                      value={`${formatAda(fee)} ADA`}
                      title={`${FEE_BPS} bps of the repayment, paid to the treasury on top of the lender's repayment (at least 1 ADA when the fee is on).`}
                    />
                  ) : null}
                  <Figure label="APR" value={aprLabel(terms)} />
                  <Figure label="term" value={termLabel(terms.durationMs)} />
                  <Figure label="collateral" value={collateralLabel(terms, meta)} />
                  <Figure label="lender" value={shortHash(terms.lender)} />
                </div>

                <p className="unit" title={unit}>
                  collateral unit {collateralUnitLabel(terms)}
                  {metaLabel !== null ? ` · ${metaLabel}` : ""}
                </p>
                {fee > 0n ? (
                  <p className="loan-note">
                    Lender receives {formatAda(terms.repayment)} ADA; the borrower pays{" "}
                    {formatAda(fee)} ADA protocol fee on top.
                  </p>
                ) : null}

                <div className="loan-actions">
                  <button
                    type="button"
                    className="primary"
                    disabled={!session || busy !== null || disabledReason !== null}
                    title={acceptTitle}
                    onClick={() => {
                      if (window.confirm(confirmText)) onAccept(row);
                    }}
                  >
                    Accept
                  </button>
                  <button
                    type="button"
                    className="ghost-btn"
                    disabled={!isLender || busy !== null || disabledReason !== null}
                    title={
                      !isLender
                        ? "Only the lender can cancel this offer."
                        : (disabledReason ?? "Withdraw the offer and recover the principal.")
                    }
                    onClick={() => onCancel(row)}
                  >
                    Cancel
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {note !== null ? <p className="fine">{note}</p> : null}
    </section>
  );
}
