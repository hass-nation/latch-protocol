import { explorerAddress, NETWORK } from "../config";

export function ChainDetails({
  script,
  settingsPolicy,
}: {
  script: { hash: string; address: string } | null;
  settingsPolicy: string | null;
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
        <dd className="num">{settingsPolicy ?? "not configured"}</dd>
      </dl>

      <p className="fine">
        The validator is parameterised by the Settings policy and token name, so a different
        Settings instance gives a different script address.
      </p>
    </section>
  );
}
