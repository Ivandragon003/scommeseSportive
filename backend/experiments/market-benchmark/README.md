# Modello A contro mercato

Confronto in sola lettura fra le probabilità cronologiche di A e le quote football-data (media, Bet365, Pinnacle; apertura e chiusura), con encompassing test e peso ottimo del blending. Rapporto: [market-benchmark-2026-12-09](../../../docs/performance/market-benchmark-2026-12-09.md).

```powershell
node backend/experiments/market-benchmark/run.cjs
```

Requisiti: `.env` con `TURSO_DATABASE_URL` e `TURSO_WATCHDOG_READONLY_TOKEN`, Python con NumPy e SciPy, e il replay cronologico di A in `artifacts/a-followup/baseline/strict-corrected-predictions.jsonl`.

- `extract.cjs` legge partite, quote `fd_odds_json` e CSV football-data salvati, solo con `SELECT`. Collega ogni partita alla riga CSV con data e quote medie identiche e scrive il dataset per partita in `artifacts/market-benchmark/`, cartella esclusa da git.
- `analyze.py` calcola log loss, Brier, encompassing, calibrazione, divergenze, peso ottimo e simulazione delle giocate. Ogni parametro valutato su una stagione è stimato sulle stagioni precedenti. Scrive soltanto aggregati e il grafico di calibrazione.
- `run.cjs` esegue i due passi. Accetta una data opzionale per il nome dei file in `docs/performance/`.
