export function HowItWorks() {
  return (
    <section className="card">
      <header className="card-head">
        <h3>How a loan moves</h3>
      </header>
      <ol className="steps">
        <li>
          <span>01</span>
          <div>
            <strong>Offer</strong>
            <p>A lender escrows ADA with the terms in an inline datum.</p>
          </div>
        </li>
        <li>
          <span>02</span>
          <div>
            <strong>Accept</strong>
            <p>
              A borrower locks the collateral, receives the ADA, and the loan is recorded with a
              due time.
            </p>
          </div>
        </li>
        <li>
          <span>03</span>
          <div>
            <strong>Repay</strong>
            <p>Before the due time, the borrower pays the lender and recovers the collateral.</p>
          </div>
        </li>
        <li>
          <span>04</span>
          <div>
            <strong>Default</strong>
            <p>After the due time, the lender claims the collateral. Repayment is closed.</p>
          </div>
        </li>
      </ol>
      <p className="fine">
        The emergency pause blocks new acceptances only. Repayment and default claims stay open,
        so a pause cannot trap a borrower's collateral.
      </p>
    </section>
  );
}
