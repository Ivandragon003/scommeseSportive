# Copertura delle quote reali (cartellini, tiri, giocatori)

Audit in sola lettura: per ogni mercato conta le partite con una quota reale presa prima del calcio d'inizio, quante hanno anche una previsione salvata prima del calcio d'inizio e il risultato del mercato, quando è stata presa l'ultima quota e quanti crediti The Odds API sono stati addebitati.

```powershell
node backend/experiments/odds-coverage/run.cjs
```

- Usa solo `TURSO_WATCHDOG_READONLY_TOKEN` (da ambiente o `.env`) e solo istruzioni `SELECT`; non chiama il provider.
- Fonti: `odds_snapshots` (escluse quote sintetiche, completate dal modello o con etichetta Eurobet sbagliata), `smart_odds_cache` per i prelievi della Nightly, `predictions` e `research_inputs` per le previsioni, `matches` per i risultati (tabellini Understat per i giocatori).
- Scrive le righe per partita e il riepilogo in `artifacts/odds-coverage/` (fuori da git).

Rapporto: [docs/performance/odds-coverage-2026-12-09.md](../../../docs/performance/odds-coverage-2026-12-09.md).
