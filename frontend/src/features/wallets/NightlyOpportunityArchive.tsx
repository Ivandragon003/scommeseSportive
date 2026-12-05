import { useEffect, useState } from 'react';
import { getNightlyOpportunities, NightlyOpportunityPage } from '../../utils/nightlyOpportunityApi';
import { fmtSelection } from '../../components/predictions/predictionFormatting';
import ModelBadge from './ModelBadge';

export default function NightlyOpportunityArchive({ model, from, to, revision = 0 }: {
  model: string; from: string; to: string; revision?: number;
}) {
  const [offset, setOffset] = useState(0);
  const [retry, setRetry] = useState(0);
  const [data, setData] = useState<NightlyOpportunityPage | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  useEffect(() => {
    const controller = new AbortController(); let active = true;
    setLoading(true); setError(false);
    getNightlyOpportunities({ ...(model === 'A' || model === 'C' ? { family: model } : {}),
      ...(from ? { from } : {}), ...(to ? { to } : {}), offset, limit: 50 }, controller.signal)
      .then(result => { if (active) setData(result); })
      .catch(() => { if (active) setError(true); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; controller.abort(); };
  }, [model, from, to, offset, retry, revision]);
  const date = (value: string) => new Date(value).toLocaleString('it-IT', { timeZone: 'Europe/Rome' });
  return <section className="wallet-archive__quality" aria-label="Opportunità LOW della Nightly" aria-busy={loading}>
    <h2>Opportunità LOW della Nightly</h2>
    <p>Selezioni a bassa confidenza conservate con la quota rilevata, anche senza puntata. I filtri modello e data della partita si applicano anche qui; l’esito riguarda le giocate.</p>
    {error ? <p role="alert">Archivio LOW non disponibile. <button type="button" className="fp-btn fp-btn-ghost" onClick={() => setRetry(value => value + 1)}>Riprova opportunità LOW</button></p>
      : loading ? <p role="status">Caricamento opportunità LOW…</p>
      : data && <>
        <p>{data.total} opportunità archiviate. Le quote conservate documentano la valutazione e non sono quote aggiornate per giocare.</p>
        {!data.rows.length ? <p>Nessuna opportunità LOW nei filtri scelti.</p> : data.rows.map(row => <article key={row.id} className="app-wallet-bet" aria-label={`${row.family} · ${row.snapshot.matchLabel || row.matchId} · LOW`}>
          <ModelBadge model={row.family} /><h3>{row.snapshot.matchLabel || row.matchId}</h3>
          <strong>{fmtSelection(row.selection)}</strong><p>LOW · Bassa confidenza · Valutata il {date(row.createdAt)}</p>
          {row.snapshot.kickoffAt && <p>Partita: {date(row.snapshot.kickoffAt)}</p>}
          <p>Quota conservata: {row.snapshot.quote.odds.toFixed(2)} · {row.snapshot.quote.bookmaker}</p>
          <p>Quota rilevata il {date(row.snapshot.quote.updatedAt || row.snapshot.quote.capturedAt)}</p>
        </article>)}
        {data.total > data.limit && <nav className="app-wallet-toolbar" aria-label="Pagine opportunità LOW">
          <button type="button" className="fp-btn fp-btn-ghost" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - 50))}>LOW precedenti</button>
          <span>{data.offset + 1}–{data.offset + data.rows.length} di {data.total}</span>
          <button type="button" className="fp-btn fp-btn-ghost" disabled={data.offset + data.rows.length >= data.total} onClick={() => setOffset(offset + 50)}>LOW successive</button>
        </nav>}
      </>}
  </section>;
}
