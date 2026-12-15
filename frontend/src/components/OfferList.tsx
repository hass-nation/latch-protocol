import {
  aprLabel,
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
  session,
  busy,
  disabledReason,
  onAccept,
  onCancel,
}: {
  rows: LoanRow[];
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
            const isLender = session?.keyHash === terms.lender;
            const acceptBlocked = !session
              ? "Connect a wallet to accept."
              : (disabledReason ?? (busy !== null ? "Another transaction is in progress." : null));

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
                  <Figure label="repay" value={`${formatAda(terms.repayment)} ADA`} />
                  <Figure label="APR" value={aprLabel(terms)} />
                  <Figure label="term" value={termLabel(terms.durationMs)} />
                  <Figure label="collateral" value={collateralLabel(terms)} />
                  <Figure label="lender" value={shortHash(terms.lender)} />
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
                    disabled={!session || busy !== null || disabledReason !== null}
                    title={acceptBlocked ?? "Lock the collateral and receive the principal."}
                    onClick={() => onAccept(row)}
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
    </section>
  );
}
