import {
  collateralLabel,
  collateralUnitLabel,
  dueLabel,
  dueTimeLabel,
  formatAda,
  remainingLabel,
  shortHash,
} from "../format";
import type { LoanRow } from "../types";
import type { Session } from "../wallet";
import { Figure } from "./Figure";

export function LoansPanel({
  rows,
  session,
  busy,
  disabledReason,
  onRepay,
  onClaim,
}: {
  rows: LoanRow[];
  session: Session | null;
  busy: string | null;
  disabledReason: string | null;
  onRepay: (row: LoanRow) => void;
  onClaim: (row: LoanRow) => void;
}) {
  const active = rows.filter((row) => row.datum.state === "active");
  const now = Date.now();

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
            const due = now >= Number(row.datum.dueAt);
            const isBorrower = session?.keyHash === row.datum.borrower;
            const isLender = session?.keyHash === terms.lender;
            const repayBlocked = !session
              ? "Connect the borrower's wallet to repay."
              : !isBorrower
                ? "Only the borrower can repay this loan."
                : due
                  ? "The loan is due; repayment is closed."
                  : (disabledReason ?? (busy !== null ? "Another transaction is in progress." : null));
            const claimBlocked = !session
              ? "Connect the lender's wallet to claim."
              : !isLender
                ? "Only the lender can claim collateral."
                : !due
                  ? `Not due until ${dueTimeLabel(row.datum.dueAt)}.`
                  : (disabledReason ?? (busy !== null ? "Another transaction is in progress." : null));

            return (
              <li className={`loan ${due ? "loan-due" : ""}`} key={row.id}>
                <div className="loan-top">
                  <span className={`tag ${due ? "tag-warn" : "tag-ok"}`}>
                    {due ? "due · claimable" : "in term"}
                  </span>
                  <span className="loan-ref num" title={row.id}>
                    {row.sample ? "sample data" : shortHash(row.id, 12)}
                  </span>
                  {isBorrower ? <span className="tag tag-you">you borrow</span> : null}
                  {isLender ? <span className="tag tag-you">you lend</span> : null}
                </div>

                <div className="figures">
                  <Figure label="principal" value={`${formatAda(terms.principal)} ADA`} />
                  <Figure label="repay" value={`${formatAda(terms.repayment)} ADA`} />
                  <Figure label="collateral" value={collateralLabel(terms)} />
                  <Figure
                    label="due"
                    value={dueLabel(row.datum.dueAt)}
                    title={dueTimeLabel(row.datum.dueAt)}
                  />
                  <Figure label="status" value={remainingLabel(row.datum.dueAt, now)} />
                  <Figure label="borrower" value={shortHash(row.datum.borrower)} />
                </div>

                <p
                  className="unit"
                  title={`${terms.collateralPolicy}.${terms.collateralName}`}
                >
                  collateral unit {collateralUnitLabel(terms)}
                </p>

                <div className="loan-actions">
                  <button
                    type="button"
                    className="primary"
                    disabled={!isBorrower || due || busy !== null || disabledReason !== null}
                    title={repayBlocked ?? "Pay the lender and recover the collateral."}
                    onClick={() => onRepay(row)}
                  >
                    Repay
                  </button>
                  <button
                    type="button"
                    className="ghost-btn"
                    disabled={!isLender || !due || busy !== null || disabledReason !== null}
                    title={claimBlocked ?? "Take the collateral after the due time."}
                    onClick={() => onClaim(row)}
                  >
                    Claim collateral
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
