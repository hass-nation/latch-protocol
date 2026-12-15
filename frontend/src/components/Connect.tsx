import { useEffect, useState } from "react";

import { connectWallet, installedWallets, type InstalledWallet, type Session } from "../wallet";

export function Connect({ onConnect }: { onConnect: (session: Session) => void }) {
  const [wallets, setWallets] = useState<InstalledWallet[]>([]);
  const [selected, setSelected] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    installedWallets()
      .then((list) => {
        if (!live) return;
        setWallets(list);
        setSelected(list[0]?.name ?? "");
      })
      .catch((problem: unknown) => {
        if (live) setError(problem instanceof Error ? problem.message : String(problem));
      })
      .finally(() => {
        if (live) setLoaded(true);
      });
    return () => {
      live = false;
    };
  }, []);

  async function connect() {
    setBusy(true);
    setError(null);
    try {
      onConnect(await connectWallet(selected));
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : String(problem));
    } finally {
      setBusy(false);
    }
  }

  if (!loaded) return <span className="pill">looking for wallets…</span>;

  if (wallets.length === 0) {
    return (
      <a className="ghost-btn" href="https://www.lace.io" target="_blank" rel="noreferrer">
        Get a CIP-30 wallet ↗
      </a>
    );
  }

  return (
    <div className="connect">
      <select
        aria-label="Wallet"
        value={selected}
        onChange={(event) => setSelected(event.target.value)}
        disabled={busy}
      >
        {wallets.map((wallet) => (
          <option key={wallet.name} value={wallet.name}>
            {wallet.name}
          </option>
        ))}
      </select>
      <button type="button" className="primary" onClick={() => void connect()} disabled={busy}>
        {busy ? "Connecting…" : "Connect wallet"}
      </button>
      {error ? (
        <span className="connect-error" title={error}>
          {error}
        </span>
      ) : null}
    </div>
  );
}
