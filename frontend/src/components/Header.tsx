import { NETWORK, SAMPLE_MODE } from "../config";
import { shortHash } from "../format";
import type { Session } from "../wallet";
import { Connect } from "./Connect";

export function Header({
  session,
  paused,
  onConnect,
  onDisconnect,
}: {
  session: Session | null;
  paused: boolean | null;
  onConnect: (session: Session) => void;
  onDisconnect: () => void;
}) {
  return (
    <header className="topbar">
      <div className="brand">
        <span className="brand-mark" aria-hidden="true" />
        <div>
          <h1>Latch</h1>
          <p className="brand-sub">fixed-term ADA loans · Cardano</p>
        </div>
      </div>

      <div className="topbar-actions">
        <span className="pill" title="Every transaction is built for this network">
          <span className="dot" aria-hidden="true" />
          {NETWORK}
          {SAMPLE_MODE ? " · sample" : ""}
        </span>
        <span
          className={`pill ${paused === true ? "pill-warn" : paused === false ? "pill-ok" : "pill-muted"}`}
          title="Contracts Library emergency pause. It blocks new acceptances only."
        >
          {paused === null ? "pause: unknown" : paused ? "paused" : "accepting loans"}
        </span>
        {session ? (
          <span
            className={`pill ${session.networkId === 1 ? "pill-warn" : "pill-ok"}`}
            title="The network your wallet is on"
          >
            wallet: {session.networkId === 1 ? "mainnet" : "testnet"}
          </span>
        ) : null}
        {session ? (
          <button
            type="button"
            className="ghost-btn"
            onClick={onDisconnect}
            title={`${session.name} · ${session.address}`}
          >
            {shortHash(session.keyHash)} · disconnect
          </button>
        ) : (
          <Connect onConnect={onConnect} />
        )}
      </div>
    </header>
  );
}
