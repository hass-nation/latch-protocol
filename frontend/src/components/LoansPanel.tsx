import { useEffect, useState } from "react";
import { protocolFee, totalRepayment } from "latch-protocol-off-chain/math";

import type { AssetMeta } from "../assetMeta";
import { FEE_BPS, GRACE_MS } from "../config";
import {
  assetMetaLabel,
  collateralLabel,
  collateralUnitLabel,
  dueLabel,
  dueTimeLabel,
  formatAda,
  loanClock,
  shortDateTimeLabel,
  shortHash,
  termLabel,
} from "../format";
import { downloadLoanReminder } from "../reminders";
import { rowElementId } from "../share";
import type { LoanRow } from "../types";
import type { Session } from "../wallet";
import { Figure } from "./Figure";
import { ShareLinkButton } from "./ShareLinkButton";

export function LoansPanel({
  rows,
  assetMeta,
  note = null,
  highlightId = null,
  session,
  busy,
  disabledReason,
  onRepay,
  onClaim,
}: {
  rows: LoanRow[];
  assetMeta: Record<string, AssetMeta | null>;
  note?: string | null;
  highlightId?: string | null;
  session: Session | null;
  busy: string | null;
  disabledReason: string | null;
  onRepay: (row: LoanRow) => void;
  onClaim: (row: LoanRow) => void;
}) {
  const active = rows.filter((row) => row.datum.state === "active");
  // Tick so a loan crosses its due time and grace boundary without a refresh.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, []);
  const graceText = termLabel(BigInt(GRACE_MS));

  return (
    <section className="card">
      <header className="card-head">
        <h3>Active loans</h3>
        <span className="count">{active.length}</span>
      </header>

      {active.length === 0 ? (
        <p className="empty">No accepted loan is live at the script.</p>
      ) : (
        <ul className="loans">
          {active.map((row) => {
            if (row.datum.state !== "active") return null;
            const terms = row.datum.terms;
            const unit = terms.collateralPolicy + terms.collateralName;
            const meta = assetMeta[unit] ?? null;
            const metaLabel = assetMetaLabel(meta);
            const fee = protocolFee(terms.repayment, FEE_BPS);
            const total = totalRepayment(terms.repayment, FEE_BPS);
            const dueAt = row.datum.dueAt;
            const graceEnd = dueAt + BigInt(GRACE_MS);
            const clock = loanClock(dueAt, GRACE_MS, now);
            const claimable = clock.phase === "claimable";
            const isBorrower = session?.keyHash === row.datum.borrower;
            const isLender = session?.keyHash === terms.lender;
            const repayBlocked = !session
              ? "Connect the borrower's wallet to repay."
              : !isBorrower
                ? "Only the borrower can repay this loan."
                : claimable
                  ? `The grace window ended at ${dueTimeLabel(graceEnd)}; repayment is closed.`
                  : (disabledReason ?? (busy !== null ? "Another transaction is in progress." : null));
            const claimBlocked = !session
              ? "Connect the lender's wallet to claim."
              : !isLender
                ? "Only the lender can claim collateral."
                : claimable
                  ? (disabledReason ?? (busy !== null ? "Another transaction is in progress." : null))
                  : clock.phase === "grace"
                    ? `The borrower can still repay until the grace window ends at ${dueTimeLabel(graceEnd)}.`
                    : `The due time is ${dueTimeLabel(dueAt)}. The lender can claim only after the ${graceText} grace window ends (${dueTimeLabel(graceEnd)}).`;
            const tag =
              clock.phase === "term"
                ? "in term"
                : clock.phase === "grace"
                  ? "grace · repay open"
                  : "due · claimable";
            const tagClass = clock.phase === "term" ? "tag-ok" : "tag-warn";
            const rowClass =
              clock.phase === "claimable"
                ? "loan loan-due"
                : clock.phase === "grace"
                  ? "loan loan-grace"
                  : "loan";
            const notes: string[] = [];
            if (fee > 0n) {
              notes.push(
                `Lender receives ${formatAda(terms.repayment)} ADA; the borrower pays ${formatAda(fee)} ADA protocol fee on top.`,
              );
            }
            if (clock.phase === "grace") {
              notes.push(
                `Due ${dueTimeLabel(dueAt)} has passed. Repay before the grace window ends at ${dueTimeLabel(graceEnd)}; the lender can claim after that.`,
              );
            }

            return (
              <li
                className={`${rowClass}${highlightId === row.id ? " loan-highlight" : ""}`}
                id={rowElementId(row.id)}
                key={row.id}
              >
                <div className="loan-top">
                  <span className={`tag ${tagClass}`}>{tag}</span>
                  <span className="loan-ref num" title={row.id}>
                    {row.sample ? "sample data" : shortHash(row.id, 12)}
                  </span>
                  {isBorrower ? <span className="tag tag-you">you borrow</span> : null}
                  {isLender ? <span className="tag tag-you">you lend</span> : null}
                </div>

                <div className="figures">
                  <Figure label="principal" value={`${formatAda(terms.principal)} ADA`} />
                  <Figure
                    label="repay"
                    value={`${formatAda(total)} ADA`}
                    title={
                      fee > 0n
                        ? `Borrower pays ${formatAda(total)} ADA in total: ${formatAda(terms.repayment)} ADA to the lender plus ${formatAda(fee)} ADA protocol fee.`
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
                  <Figure label="collateral" value={collateralLabel(terms, meta)} />
                  <Figure label="due" value={dueLabel(dueAt)} title={dueTimeLabel(dueAt)} />
                  <Figure
                    label="grace ends"
                    value={shortDateTimeLabel(graceEnd)}
                    title={`Repayment stays open until ${dueTimeLabel(graceEnd)}; the lender can claim after that.`}
                  />
                  <Figure
                    label="status"
                    value={clock.status}
                    title={
                      claimable
                        ? `The grace window ended ${dueTimeLabel(graceEnd)}.`
                        : clock.phase === "grace"
                          ? `Due ${dueTimeLabel(dueAt)}; grace ends ${dueTimeLabel(graceEnd)}.`
                          : `Due ${dueTimeLabel(dueAt)}; grace ends ${dueTimeLabel(graceEnd)}.`
                    }
                  />
                  <Figure label="borrower" value={shortHash(row.datum.borrower)} />
                </div>

                <p className="unit" title={unit}>
                  collateral unit {collateralUnitLabel(terms)}
                  {metaLabel !== null ? ` · ${metaLabel}` : ""}
                </p>
                {notes.length > 0 ? <p className="loan-note">{notes.join(" ")}</p> : null}

                <div className="loan-actions">
                  <button
                    type="button"
                    className="primary"
                    disabled={!isBorrower || claimable || busy !== null || disabledReason !== null}
                    title={
                      repayBlocked ??
                      `Pay ${formatAda(total)} ADA${fee > 0n ? " including the protocol fee" : ""} and recover the collateral${clock.phase === "grace" ? " before the grace window ends" : ""}.`
                    }
                    onClick={() => onRepay(row)}
                  >
                    Repay
                  </button>
                  <button
                    type="button"
                    className="ghost-btn"
                    disabled={!isLender || !claimable || busy !== null || disabledReason !== null}
                    title={
                      claimBlocked ?? "Take the collateral after the due time and grace window."
                    }
                    onClick={() => onClaim(row)}
                  >
                    Claim collateral
                  </button>
                  <button
                    type="button"
                    className="ghost-btn"
                    title="Download a calendar file with the due time and the end of the grace window."
                    onClick={() =>
                      downloadLoanReminder({
                        id: row.id,
                        sample: row.sample,
                        dueAt,
                        graceMs: GRACE_MS,
                        principalLabel: `${formatAda(terms.principal)} ADA`,
                        lenderRepaymentLabel: `${formatAda(terms.repayment)} ADA`,
                        feeLabel: fee > 0n ? `${formatAda(fee)} ADA` : null,
                        totalRepaymentLabel: `${formatAda(total)} ADA`,
                        collateralLabel: collateralLabel(terms, meta),
                        unitLabel: unit,
                      })
                    }
                  >
                    Add to calendar
                  </button>
                  <ShareLinkButton kind="loan" id={row.id} />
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
