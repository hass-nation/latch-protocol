import { explorerTx } from "../config";
import type { ActivityEntry } from "../history";
import { shortHash } from "../format";

/** Receipts for transactions submitted from this browser (localStorage only). */
export function ActivityPanel({
  entries,
  onClear,
}: {
  entries: ActivityEntry[];
  onClear: () => void;
}) {
  return (
    <section className="card">
      <header className="card-head">
        <h3>Your activity</h3>
        <span className="count">{entries.length}</span>
      </header>
      <p className="card-note">
        Receipts for transactions submitted from this browser. They are stored only on this device;
        open the explorer link to verify a transaction on chain.
      </p>

      {entries.length === 0 ? (
        <p className="empty">No local transactions yet. Submitted transactions will appear here.</p>
      ) : (
        <ul className="activity">
          {entries.map((entry) => (
            <li className="activity-item" key={entry.id}>
              <div className="loan-top">
                <span className="tag tag-ok">{entry.action}</span>
                <span className="activity-summary">{entry.summary}</span>
                <span className="activity-time">
                  {new Date(entry.at).toLocaleString(undefined, {
                    dateStyle: "medium",
                    timeStyle: "short",
                  })}
                </span>
              </div>
              <p className="activity-detail">{entry.detail}</p>
              <div className="loan-actions">
                <a
                  className="ghost-btn activity-link"
                  href={explorerTx(entry.txHash)}
                  target="_blank"
                  rel="noreferrer"
                  title={entry.txHash}
                >
                  {shortHash(entry.txHash, 10)} ↗
                </a>
                <span className="activity-network">{entry.network}</span>
              </div>
            </li>
          ))}
        </ul>
      )}

      {entries.length > 0 ? (
        <button
          type="button"
          className="ghost-btn"
          title="Remove every receipt from this browser. On-chain transactions are not affected."
          onClick={() => {
            if (window.confirm("Clear the local activity history in this browser?")) onClear();
          }}
        >
          Clear history
        </button>
      ) : null}
    </section>
  );
}
