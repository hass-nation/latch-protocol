import { useEffect, useState } from "react";
import { protocolFee, totalRepayment } from "latch-protocol-off-chain/math";

import type { AssetMeta } from "../assetMeta";
import { FEE_BPS } from "../config";
import {
  aprLabel,
  assetMetaLabel,
  collateralLabel,
  collateralUnitLabel,
  formatAda,
  parseAda,
  shortHash,
  termLabel,
} from "../format";
import { collateralRisk, loadValuation, saveValuation } from "../risk";
import { rowElementId } from "../share";
import type { LoanRow } from "../types";
import type { Session } from "../wallet";
import { Figure } from "./Figure";
import { ShareLinkButton } from "./ShareLinkButton";

export function OfferList({
  rows,
  assetMeta,
  note = null,
  highlightId = null,
  session,
  busy,
  disabledReason,
  onAccept,
  onCancel,
}: {
  rows: LoanRow[];
  assetMeta: Record<string, AssetMeta | null>;
  note?: string | null;
  highlightId?: string | null;
  session: Session | null;
  busy: string | null;
  disabledReason: string | null;
  onAccept: (row: LoanRow) => void;
  onCancel: (row: LoanRow) => void;
}) {
  const offers = rows.filter((row) => row.datum.state === "offer");
  const [valuations, setValuations] = useState<Record<string, string>>({});

  // Restore remembered valuations for the asset units on screen. A valuation is
  // keyed by unit, so every offer for that asset shares it.
  useEffect(() => {
    setValuations((current) => {
      let next = current;
      for (const row of rows) {
        if (row.datum.state !== "offer") continue;
        const unit = row.datum.terms.collateralPolicy + row.datum.terms.collateralName;
        if (unit in next) continue;
        const stored = loadValuation(unit);
        if (stored !== "") {
          if (next === current) next = { ...current };
          next[unit] = stored;
        }
      }
      return next;
    });
  }, [rows]);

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

            const valuationText = valuations[unit] ?? "";
            let valuationAda: bigint | null = null;
            let valuationError: string | null = null;
            if (valuationText.trim() !== "") {
              try {
                const parsed = parseAda(valuationText, "collateral value");
                if (parsed <= 0n) valuationError = "Enter an amount greater than 0 ADA.";
                else valuationAda = parsed;
              } catch (error) {
                valuationError =
                  error instanceof Error ? error.message : "Enter a value in ADA.";
              }
            }
            const risk = valuationAda !== null ? collateralRisk(valuationAda, total) : null;
            const confirmLines = [
              "Accept this loan?",
              "",
              `Collateral you lock: ${collateralLabel(terms, meta)}`,
              `Asset unit: ${unit}`,
              `Principal you receive: ${formatAda(terms.principal)} ADA`,
              `You must repay: ${formatAda(total)} ADA` +
                (fee > 0n
                  ? ` (${formatAda(terms.repayment)} ADA to the lender + ${formatAda(fee)} ADA protocol fee)`
                  : ""),
            ];
            if (risk !== null && valuationAda !== null) {
              confirmLines.push(
                "",
                `Your collateral valuation: ${formatAda(valuationAda)} ADA (your own estimate; the app does not check prices)`,
                `Coverage vs total repayment: ${risk.multipleLabel} (${risk.coverageLabel})`,
                risk.belowRepayment
                  ? "Your valuation is below the total repayment."
                  : `A fall of about ${risk.dropLabel} makes your collateral worth less than the total repayment.`,
              );
            }
            confirmLines.push(
              "",
              "Latch has no price oracle and cannot check what the collateral is worth. Continue?",
            );
            const confirmText = confirmLines.join("\n");

            return (
              <li
                className={`loan${highlightId === row.id ? " loan-highlight" : ""}`}
                id={rowElementId(row.id)}
                key={row.id}
              >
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

                <div className="risk-check">
                  <label className="risk-label" htmlFor={`risk-value-${row.id}`}>
                    Your value of this collateral (ADA, optional)
                  </label>
                  <div className="risk-input-row">
                    <input
                      id={`risk-value-${row.id}`}
                      value={valuationText}
                      onChange={(event) => {
                        const value = event.target.value;
                        setValuations((current) => ({ ...current, [unit]: value }));
                        saveValuation(unit, value);
                      }}
                      inputMode="decimal"
                      autoComplete="off"
                      placeholder="e.g. 750"
                    />
                  </div>
                  {valuationError !== null ? (
                    <p className="risk-error" role="alert">
                      {valuationError}
                    </p>
                  ) : null}
                  {risk !== null && valuationAda !== null ? (
                    <p className={`risk-result${risk.belowRepayment ? " risk-warn" : ""}`}>
                      Valuation {formatAda(valuationAda)} ADA · coverage {risk.multipleLabel} (
                      {risk.coverageLabel}) of the {formatAda(total)} ADA total repayment.{" "}
                      {risk.belowRepayment
                        ? "Your value is below the total repayment."
                        : `It can fall about ${risk.dropLabel} before it is worth less than the total repayment.`}
                    </p>
                  ) : null}
                  <p className="risk-note">
                    You enter this estimate. Latch has no price oracle and cannot verify it.
                  </p>
                </div>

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
                  <ShareLinkButton kind="offer" id={row.id} />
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
