import React, { useCallback, useEffect, useState } from 'react';
import { APriceProposal, getAPriceProposals, recordAPriceManualBet } from '../../utils/aPriceApi';

const SELECTION_LABEL: Record<APriceProposal['selection'], string> = {
  homeWin: '1 · vittoria casa', draw: 'X · pareggio', awayWin: '2 · vittoria ospite',
  over25: 'Over 2,5 gol', under25: 'Under 2,5 gol',
};
/** Italian (ADM) sites for the manual record; "Altro" keeps any other .it site. */
export const A_PRICE_IT_SITES = ['eurobet.it', '888 Italia', 'codere.it', 'williamhill.it', 'betsson.it', 'leovegas.it',
  'marathonbet.it', 'winamax.it', 'bwin.it', 'bet365.it'];
const money = (cents: number) => (cents / 100).toLocaleString('it-IT', { style: 'currency', currency: 'EUR' });
const odds = (value: number) => value.toFixed(2).replace('.', ',');
const percent = (value: number) => `${value >= 0 ? '+' : ''}${(value * 100).toFixed(1).replace('.', ',')}%`;
const clvText = (bet: { clvPinnacle: number | null; clvCsv: number | null }) => [
  bet.clvPinnacle != null ? `CLV Pinnacle ${percent(bet.clvPinnacle)}` : null,
  bet.clvCsv != null ? `CLV media ${percent(bet.clvCsv)}` : null].filter(Boolean).map((text) => ` · ${text}`).join('');
const dateTime = (value: string) => new Date(value).toLocaleString('it-IT', { timeZone: 'Europe/Rome',
  day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

function ManualBetForm({ proposal, onSaved }: { proposal: APriceProposal; onSaved: () => void }) {
  const [site, setSite] = useState(A_PRICE_IT_SITES[0]);
  const [other, setOther] = useState('');
  const [taken, setTaken] = useState('');
  const [stake, setStake] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const itBookmaker = site === 'Altro' ? other.trim() : site;
  const oddsValue = Number(taken.replace(',', '.')), stakeCents = Math.round(Number(stake.replace(',', '.')) * 100);
  const valid = Boolean(itBookmaker) && Number.isFinite(oddsValue) && oddsValue > 1 && Number.isSafeInteger(stakeCents) && stakeCents > 0;
  return <form className="app-wallet-toolbar" aria-label={`Registra la tua giocata su ${proposal.matchLabel}`} onSubmit={async (event) => {
    event.preventDefault();
    if (!valid) return;
    setSaving(true); setError(null);
    try { await recordAPriceManualBet(proposal.id, { itBookmaker, oddsTaken: oddsValue, stakeCents }); onSaved(); }
    catch (err) { setError(err instanceof Error ? err.message : 'Registrazione non riuscita.'); }
    finally { setSaving(false); }
  }}>
    <label className="app-wallet-filter">Sito .it<select aria-label="Sito .it" value={site} onChange={(event) => setSite(event.target.value)}>
      {[...A_PRICE_IT_SITES, 'Altro'].map((value) => <option key={value} value={value}>{value}</option>)}</select></label>
    {site === 'Altro' && <label className="app-wallet-filter">Nome del sito<input aria-label="Nome del sito" value={other} maxLength={80} onChange={(event) => setOther(event.target.value)} /></label>}
    <label className="app-wallet-filter">Quota presa<input aria-label="Quota presa" inputMode="decimal" value={taken} onChange={(event) => setTaken(event.target.value)} /></label>
    <label className="app-wallet-filter">Importo (€)<input aria-label="Importo" inputMode="decimal" value={stake} onChange={(event) => setStake(event.target.value)} /></label>
    <button type="submit" className="fp-btn fp-btn-solid" disabled={!valid || saving}>Registra giocata</button>
    {error && <p role="alert" className="app-wallet-error">{error}</p>}
  </form>;
}

/** Separate section: one proposal per match from Pinnacle without margin, not from the A model. */
export default function APriceProposals() {
  const [rows, setRows] = useState<APriceProposal[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    setError(null);
    try { setRows(await getAPriceProposals()); } catch (err) { setError(err instanceof Error ? err.message : 'Proposte non disponibili.'); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  return <section className="app-wallet-legacy" aria-label="Proposte A-prezzo">
    <h2>A-prezzo</h2>
    <p>Per ogni partita: l’esito più probabile secondo il mercato e la quota minima da trovare sul tuo sito.
      I prezzi dei marchi indicati vengono dai loro siti esteri, non dai siti .it: controlla sempre la quota sul sito dove giochi.
      Il portafoglio A gioca da solo solo quando 888 raggiunge la quota minima.</p>
    {error && <p role="alert" className="app-wallet-error">{error}</p>}
    {rows && !rows.length && <p className="app-wallet-empty">Nessuna proposta A-prezzo registrata.</p>}
    {rows && rows.length > 0 && <div className="app-wallet-bets">{rows.map((p) => {
      const open = Date.parse(p.kickoffAt) > Date.now();
      const auto = p.automaticBet;
      return <article className="app-wallet-bet" key={p.id} aria-label={`A-prezzo · ${p.matchLabel}`}>
        <div className="app-wallet-bet-main"><span className="app-wallet-model app-wallet-model--A">A-prezzo</span>
          <div className="app-wallet-match"><h3>{p.matchLabel}</h3><p>{p.competition}{p.competition ? ' · ' : ''}{dateTime(p.kickoffAt)}</p></div></div>
        <dl>
          <div><dt>Esito</dt><dd>{SELECTION_LABEL[p.selection]}</dd></div>
          <div><dt>Quota minima</dt><dd>{odds(p.minOdds)}</dd></div>
          <div><dt>Marchi che la raggiungono</dt><dd>{p.reachedBy.length
            ? p.reachedBy.map((b) => `${b.bookmaker} ${b.odds ? odds(b.odds) : ''} (${b.origin ?? 'sito estero'})`).join(' · ')
            : `Nessuno fra quelli dell’API${p.best ? ` · migliore ${p.best.bookmaker} ${odds(p.best.odds)} (${p.best.origin})` : ''}`}</dd></div>
          <div><dt>Giocata del portafoglio A (888)</dt><dd>{auto ? `${money(auto.stakeCents)} a ${odds(auto.odds)}${auto.returnCents == null ? ' · aperta'
            : ` · ${auto.returnCents > 0 ? 'vinta' : 'persa'}`}${clvText(auto)}` : 'nessuna: 888 non raggiunge la quota minima'}</dd></div>
          {p.result && <div><dt>Risultato</dt><dd>{p.result.home}–{p.result.away}</dd></div>}
          {p.pinnacleClosing && <div><dt>Chiusura Pinnacle</dt><dd>quota giusta {odds(1 / p.pinnacleClosing.probability)}</dd></div>}
          {p.closing && <div><dt>Chiusura dai CSV</dt><dd>{p.closing.source === 'pinnacle' ? 'Pinnacle' : 'media dei bookmaker'} · quota giusta {odds(1 / p.closing.probability)}</dd></div>}
          {p.manualBets.map((bet) => <div key={bet.id}><dt>La tua giocata</dt><dd>{bet.itBookmaker} · {odds(bet.oddsTaken)} · {money(bet.stakeCents)}{clvText(bet)}</dd></div>)}
        </dl>
        {open && <ManualBetForm proposal={p} onSaved={load} />}
      </article>;
    })}</div>}
  </section>;
}
