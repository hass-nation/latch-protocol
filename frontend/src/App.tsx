import { useCallback, useEffect, useState } from "react";
import type { BuiltTx, Payer } from "@meshsdk/core";
import {
  LatchError,
  validateTerms,
  type CreateOfferInput,
  type LatchContract,
} from "latch-protocol-off-chain";

import { useAssetMetadata } from "./assetMeta";
import { ChainDetails } from "./components/ChainDetails";
import { CreateOffer } from "./components/CreateOffer";
import { Header } from "./components/Header";
import { HowItWorks } from "./components/HowItWorks";
import { LoansPanel } from "./components/LoansPanel";
import { Notice } from "./components/Notice";
import { OfferList } from "./components/OfferList";
import {
  chainProvider,
  latchFor,
  readPaused,
  READ_ONLY_PAYER,
  signAndSubmit,
} from "./chain";
import {
  CONFIG_PROBLEM,
  explorerTx,
  GRACE_MS,
  NETWORK,
  NETWORK_ID,
  PROTOCOL_FEES,
  SAMPLE_MODE,
  SETTINGS_REF,
} from "./config";
import { sampleRows } from "./demo";
import { lovelaceOf, shortHash } from "./format";
import { rowRef, type LoanRow } from "./types";
import type { Session } from "./wallet";

const OFFER_CAP = 50;
const LOAN_CAP = 50;

type ListingNotes = { offers: string | null; loans: string | null };

function errorText(error: unknown): string {
  if (error instanceof LatchError) return `${error.code}: ${error.message}`;
  const raw = error instanceof Error ? error.message : String(error);
  // Mesh wraps provider responses in an Error whose message is the JSON body.
  // Show the provider's own message, not the whole envelope.
  if (raw.trim().startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(raw);
      const message = (parsed as { data?: { message?: unknown } }).data?.message;
      if (typeof message === "string" && message !== "") return message;
    } catch {
      // Not JSON after all.
    }
  }
  return raw;
}

export default function App() {
  const [session, setSession] = useState<Session | null>(null);
  const [rows, setRows] = useState<LoanRow[]>(() => (SAMPLE_MODE ? sampleRows() : []));
  const [listingNotes, setListingNotes] = useState<ListingNotes>({ offers: null, loans: null });
  const [script, setScript] = useState<{ hash: string; address: string } | null>(null);
  const [paused, setPaused] = useState<boolean | null>(null);
  const [loading, setLoading] = useState(false);
  const [chainProblem, setChainProblem] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [txHash, setTxHash] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);

  // Display metadata (ticker, decimals) for the collateral units on screen.
  // In sample mode the hook does nothing; live misses fall back to raw names.
  const assetMeta = useAssetMetadata(
    rows.map((row) => row.datum.terms.collateralPolicy + row.datum.terms.collateralName),
  );

  const refresh = useCallback(async () => {
    if (SAMPLE_MODE) {
      setRows(sampleRows());
      setScript(null);
      setPaused(null);
      setListingNotes({ offers: null, loans: null });
      return;
    }
    if (CONFIG_PROBLEM !== null) return;

    const payer: Payer = session?.wallet ?? READ_ONLY_PAYER;
    setLoading(true);
    setChainProblem(null);
    try {
      // A dead indexer can answer with an empty list, which would look like an
      // empty market. Probe the chain first; only a live chain may clear rows.
      await chainProvider().get("blocks/latest");
      const latch = latchFor(payer);
      const loans = await latch.listLoans();

      // Open offers with invalid terms can never be accepted; keep them out of
      // the market and say how many were hidden. Offers must hold the principal
      // they promise (the off-chain `listOffers` rule). Active loans stay.
      const validOffers: LoanRow[] = [];
      const activeLoans: LoanRow[] = [];
      let invalidOffers = 0;
      for (const { utxo, datum } of loans) {
        if (datum.state === "offer") {
          try {
            validateTerms(datum.terms);
          } catch {
            invalidOffers += 1;
            continue;
          }
          if (lovelaceOf(utxo) < datum.terms.principal) continue;
          validOffers.push({ id: rowRef(utxo), datum, utxo, sample: false });
        } else {
          activeLoans.push({ id: rowRef(utxo), datum, utxo, sample: false });
        }
      }

      const shownOffers = validOffers.slice(0, OFFER_CAP);
      const shownLoans = activeLoans.slice(0, LOAN_CAP);
      setRows([...shownOffers, ...shownLoans]);

      const offerNotes: string[] = [];
      if (validOffers.length > OFFER_CAP) {
        offerNotes.push(`Showing ${OFFER_CAP} of ${validOffers.length} offers.`);
      }
      if (invalidOffers > 0) {
        offerNotes.push(
          `${invalidOffers} ${invalidOffers === 1 ? "offer has" : "offers have"} invalid terms and ${invalidOffers === 1 ? "is" : "are"} hidden.`,
        );
      }
      const loanNotes: string[] = [];
      if (activeLoans.length > LOAN_CAP) {
        loanNotes.push(`Showing ${LOAN_CAP} of ${activeLoans.length} active loans.`);
      }
      setListingNotes({ offers: offerNotes.join(" ") || null, loans: loanNotes.join(" ") || null });

      setScript({ hash: latch.scriptHash, address: latch.scriptAddress });
      try {
        setPaused(await readPaused());
      } catch {
        // Settings UTxO missing or not indexed: show "unknown", not a false "open".
        setPaused(null);
      }
    } catch (error) {
      setChainProblem(errorText(error));
    } finally {
      setLoading(false);
    }
  }, [session]);

  useEffect(() => {
    void refresh();
  }, [refresh, refreshKey]);

  const run = useCallback(
    async (label: string, build: (latch: LatchContract) => Promise<BuiltTx>) => {
      if (session === null) return;
      setBusy(label);
      setProblem(null);
      setNotice(null);
      setTxHash(null);
      try {
        const built = await build(latchFor(session.wallet));
        setBusy("Confirm in your wallet…");
        const { confirmed } = await signAndSubmit(built, (hash) => {
          setTxHash(hash);
          setBusy("Submitted. Waiting for the chain…");
        });
        setNotice(
          confirmed
            ? "Confirmed on chain."
            : "Submitted. The indexer has not shown it yet; refresh in a moment.",
        );
        setRefreshKey((key) => key + 1);
      } catch (error) {
        setProblem(errorText(error));
      } finally {
        setBusy(null);
      }
    },
    [session],
  );

  const connect = (next: Session) => {
    setSession(next);
    setNotice(`Connected ${next.name}.`);
    setProblem(null);
    setRefreshKey((key) => key + 1);
  };

  const disconnect = () => {
    setSession(null);
    setTxHash(null);
    setNotice(null);
    setRefreshKey((key) => key + 1);
  };

  const accept = (row: LoanRow) => {
    if (row.utxo === null) return;
    const utxo = row.utxo;
    void run("Building the acceptance…", (latch) =>
      latch.acceptOffer(utxo).then((result) => result.built),
    );
  };

  const cancel = (row: LoanRow) => {
    if (row.utxo === null) return;
    const utxo = row.utxo;
    void run("Building the cancellation…", (latch) => latch.cancelOffer(utxo));
  };

  const repay = (row: LoanRow) => {
    if (row.utxo === null) return;
    const utxo = row.utxo;
    void run("Building the repayment…", (latch) => latch.repay(utxo));
  };

  const claim = (row: LoanRow) => {
    if (row.utxo === null) return;
    const utxo = row.utxo;
    void run("Building the default claim…", (latch) => latch.claimDefault(utxo));
  };

  const create = (input: CreateOfferInput) => {
    void run("Building the offer…", (latch) =>
      latch.createOffer(input).then((result) => result.built),
    );
  };

  const walletMismatch = session !== null && session.networkId !== NETWORK_ID;
  // Nothing may claim to know the market before a successful read.
  const marketBlocked = CONFIG_PROBLEM !== null || chainProblem !== null;
  const disabledReason = SAMPLE_MODE
    ? "Sample data: set VITE_BLOCKFROST_PROJECT_ID or VITE_BLOCKFROST_BASE_URL to transact on preprod."
    : (CONFIG_PROBLEM ??
      (walletMismatch
        ? `Your wallet is on ${session?.networkId === 1 ? "mainnet" : "another network"}; switch it to ${NETWORK}.`
        : null));

  return (
    <div className="page">
      <div className="glow glow-a" aria-hidden="true" />
      <div className="glow glow-b" aria-hidden="true" />

      <Header
        session={session}
        paused={paused}
        onConnect={connect}
        onDisconnect={disconnect}
      />

      <main>
        <section className="intro">
          <p className="eyebrow">Cardano DevX Hackathon prototype · unaudited</p>
          <h2>Fixed-term ADA loans, settled by script.</h2>
          <p className="lede">
            A lender escrows ADA against collateral that a borrower accepts. Repay before the due
            time, or within the grace window after it, to recover the collateral; after the grace
            window, the lender can claim. No oracle, no partial repayments, no real funds.
          </p>
        </section>

        <div className="banners">
          {SAMPLE_MODE ? (
            <Notice kind="warn" title="Sample data — nothing here is on chain">
              Set <code>VITE_BLOCKFROST_PROJECT_ID</code> or <code>VITE_BLOCKFROST_BASE_URL</code>,
              and the Settings values in <code>frontend/.env.local</code>, to read and transact on
              preprod. The rows below are examples that use the real arithmetic.
            </Notice>
          ) : null}

          {CONFIG_PROBLEM !== null ? (
            <Notice kind="error" title="Setup needed">
              {CONFIG_PROBLEM}
            </Notice>
          ) : null}

          {paused === true ? (
            <Notice kind="warn" title="Protocol paused">
              New acceptances are blocked by the Contracts Library pause flag. Repayment, default
              claims and cancellation still work.
            </Notice>
          ) : null}

          {walletMismatch ? (
            <Notice kind="warn" title="Wrong wallet network">
              This app builds for {NETWORK}. Switch the wallet to {NETWORK}; nothing is sent until
              it does.
            </Notice>
          ) : null}

          {chainProblem !== null ? (
            <Notice kind="error" title="Could not read the chain">
              {chainProblem}
            </Notice>
          ) : null}

          {problem !== null ? (
            <Notice kind="error" title="Transaction not built">
              {problem}
            </Notice>
          ) : null}

          {txHash !== null ? (
            <Notice kind="ok" title="Transaction submitted">
              <a href={explorerTx(txHash)} target="_blank" rel="noreferrer">
                {shortHash(txHash, 10)} ↗
              </a>
              {notice !== null ? ` · ${notice}` : null}
            </Notice>
          ) : null}

          {notice !== null && txHash === null ? (
            <Notice kind="info" title="Wallet">
              {notice}
            </Notice>
          ) : null}

          {busy !== null ? (
            <p className="status" aria-live="polite">
              {busy}
            </p>
          ) : null}
          {loading ? <p className="status">Reading the chain…</p> : null}
        </div>

        <div className="layout">
          <div className="column">
            {marketBlocked ? (
              <section className="card">
                <header className="card-head">
                  <h3>{CONFIG_PROBLEM !== null ? "Not connected" : "Market unavailable"}</h3>
                </header>
                <p className="empty">
                  {CONFIG_PROBLEM !== null
                    ? "The market cannot be read until the frontend configuration is fixed, so no offer is shown."
                    : "The chain could not be read, so no offer or loan is shown. An outage must not look like an empty market."}
                </p>
              </section>
            ) : (
              <>
                <OfferList
                  rows={rows}
                  assetMeta={assetMeta}
                  note={listingNotes.offers}
                  session={session}
                  busy={busy}
                  disabledReason={disabledReason}
                  onAccept={accept}
                  onCancel={cancel}
                />
                <LoansPanel
                  rows={rows}
                  assetMeta={assetMeta}
                  note={listingNotes.loans}
                  session={session}
                  busy={busy}
                  disabledReason={disabledReason}
                  onRepay={repay}
                  onClaim={claim}
                />
              </>
            )}
          </div>

          <aside className="column">
            <CreateOffer
              session={session}
              busy={busy}
              disabledReason={disabledReason}
              onCreate={create}
            />
            <HowItWorks />
            <ChainDetails
              script={script}
              settingsPolicy={SETTINGS_REF?.policyId ?? null}
              graceMs={GRACE_MS}
              fees={PROTOCOL_FEES}
            />
          </aside>
        </div>
      </main>

      <footer className="footer">
        <span>
          Latch · {SAMPLE_MODE ? "sample mode" : NETWORK} · unaudited prototype
        </span>
        <a
          href="https://github.com/hass-nation/latch-protocol"
          target="_blank"
          rel="noreferrer"
        >
          Source ↗
        </a>
      </footer>
    </div>
  );
}
