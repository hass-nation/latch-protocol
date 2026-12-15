import { useMemo, useState, type FormEvent } from "react";
import {
  impliedApr,
  LatchError,
  validateTerms,
  type CreateOfferInput,
} from "latch-protocol-off-chain";

import { formatAda, parseAda } from "../format";
import type { Session } from "../wallet";

const DAY_MS = 86_400_000;

export function CreateOffer({
  session,
  busy,
  disabledReason,
  onCreate,
}: {
  session: Session | null;
  busy: string | null;
  disabledReason: string | null;
  onCreate: (input: CreateOfferInput) => void;
}) {
  const [form, setForm] = useState({
    principal: "500",
    repayment: "520",
    days: "14",
    policy: "",
    name: "",
    quantity: "1000",
  });
  const [error, setError] = useState<string | null>(null);

  const set = (field: keyof typeof form) => (value: string) =>
    setForm((current) => ({ ...current, [field]: value }));

  const preview = useMemo(() => {
    try {
      const principal = parseAda(form.principal, "principal");
      const repayment = parseAda(form.repayment, "repayment");
      const days = Number(form.days);
      if (!Number.isFinite(days) || days <= 0) return null;
      const durationMs = BigInt(Math.round(days * DAY_MS));
      const apr = impliedApr({ principal, repayment, durationMs });
      return {
        principal,
        repayment,
        durationMs,
        apr: Number.isFinite(apr) ? apr : null,
      };
    } catch {
      return null;
    }
  }, [form.principal, form.repayment, form.days]);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    try {
      if (session === null) throw new Error("Connect a wallet first.");

      const principal = parseAda(form.principal, "principal");
      const repayment = parseAda(form.repayment, "repayment");

      const days = Number(form.days);
      if (!Number.isFinite(days) || days <= 0) {
        throw new Error("Enter the term in days, greater than 0.");
      }
      const durationMs = BigInt(Math.round(days * DAY_MS));

      const policy = form.policy.trim().toLowerCase();
      if (!/^[0-9a-f]{56}$/.test(policy)) {
        throw new Error("The collateral policy id is 56 hex characters. ADA cannot be collateral.");
      }
      const name = form.name.trim().toLowerCase();
      if (!/^([0-9a-f]{2})*$/.test(name) || name.length > 64) {
        throw new Error("The asset name must be hex, at most 32 bytes (or empty).");
      }
      let quantity: bigint;
      try {
        quantity = BigInt(form.quantity.trim());
      } catch {
        throw new Error("The collateral quantity must be a whole number.");
      }
      if (quantity <= 0n) throw new Error("The collateral quantity must be greater than 0.");

      // The same bounds the validator enforces, checked before a build.
      validateTerms({
        offerId: "00",
        lender: session.keyHash,
        principal,
        repayment,
        durationMs,
        collateralPolicy: policy,
        collateralName: name,
        collateralQuantity: quantity,
      });

      onCreate({
        principal,
        repayment,
        durationMs,
        collateralUnit: policy + name,
        collateralQuantity: quantity,
      });
    } catch (problem) {
      setError(
        problem instanceof LatchError
          ? problem.message
          : problem instanceof Error
            ? problem.message
            : String(problem),
      );
    }
  }

  return (
    <form className="card" onSubmit={submit}>
      <header className="card-head">
        <h3>Post an offer</h3>
        <span className="tag tag-you">lender</span>
      </header>
      <p className="card-note">
        You escrow the principal at the script. A borrower locks the collateral you name, and
        repays you by the due time or forfeits it.
      </p>

      <div className="fields">
        <label className="field">
          <span>Principal (ADA)</span>
          <input
            value={form.principal}
            onChange={(event) => set("principal")(event.target.value)}
            inputMode="decimal"
            autoComplete="off"
          />
        </label>
        <label className="field">
          <span>Repayment (ADA)</span>
          <input
            value={form.repayment}
            onChange={(event) => set("repayment")(event.target.value)}
            inputMode="decimal"
            autoComplete="off"
          />
        </label>
        <label className="field">
          <span>Term (days)</span>
          <input
            value={form.days}
            onChange={(event) => set("days")(event.target.value)}
            inputMode="decimal"
            autoComplete="off"
          />
        </label>
        <label className="field">
          <span>Collateral quantity</span>
          <input
            value={form.quantity}
            onChange={(event) => set("quantity")(event.target.value)}
            inputMode="numeric"
            autoComplete="off"
          />
        </label>
      </div>

      <label className="field">
        <span>Collateral policy id</span>
        <input
          value={form.policy}
          onChange={(event) => set("policy")(event.target.value)}
          placeholder="56 hex characters"
          spellCheck={false}
          autoComplete="off"
        />
      </label>
      <label className="field">
        <span>Collateral asset name (hex, optional)</span>
        <input
          value={form.name}
          onChange={(event) => set("name")(event.target.value)}
          placeholder="544f4b454e = TOKEN"
          spellCheck={false}
          autoComplete="off"
        />
      </label>

      {preview ? (
        <p className="preview">
          Borrower repays <strong>{formatAda(preview.repayment)} ADA</strong> for{" "}
          <strong>{formatAda(preview.principal)} ADA</strong> after{" "}
          <strong>{form.days} days</strong>
          {preview.apr !== null ? (
            <>
              {" "}
              · <strong>{preview.apr.toFixed(1)}% APR</strong> (annualised)
            </>
          ) : null}
        </p>
      ) : null}

      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}

      <button
        type="submit"
        className="primary wide"
        disabled={!session || busy !== null || disabledReason !== null}
      >
        {busy ?? "Post offer"}
      </button>
      {!session ? <p className="fine">Connect a wallet to lend from it.</p> : null}
      {disabledReason ? <p className="fine">{disabledReason}</p> : null}
      <p className="fine">
        No oracle: the borrower judges whether the collateral is worth the loan. ADA cannot be
        collateral.
      </p>
    </form>
  );
}
