# Modello A senza xG

Misura come si comporta A quando gli xG delle partite mancano (Understat in manutenzione dal 5 novembre 2026). Solo analisi: non cambia il runtime.

```powershell
node backend/experiments/model-a-missing-xg/extract.cjs
node backend/experiments/model-a-missing-xg/replay.js artifacts/model-a-missing-xg/input.json artifacts/model-a-missing-xg
node backend/experiments/model-a-missing-xg/summarize.js artifacts/model-a-missing-xg/predictions.jsonl artifacts/model-a-missing-xg/summary.json
# finestra del fit notturno (tabelle principali del rapporto)
node backend/experiments/model-a-missing-xg/replay.js artifacts/model-a-missing-xg/input.json artifacts/model-a-missing-xg/production-window --window production
node backend/experiments/model-a-missing-xg/summarize.js artifacts/model-a-missing-xg/production-window/predictions.jsonl artifacts/model-a-missing-xg/production-window/summary.json
```

- `extract.cjs`: usa solo `TURSO_WATCHDOG_READONLY_TOKEN` (da ambiente o `.env`) e solo `SELECT`. Conta per lega le partite concluse con e senza xG e legge l'ultimo fit salvato in `model_params`.
- `replay.js`: replay cronologico per lega, refit settimanale (come `ChronologicalForecastService`), almeno 300 partite precedenti, dati disponibili 2 ore dopo il calcio d'inizio. Usa il core compilato in `backend/dist` (Dixon-Coles, Poisson-xG, contesto as-of, ensemble), identico nei due runtime di A. Gli xG nascosti diventano `null`, cioè esattamente quello che il codice riceve dal database. Varianti: `full`, `goals_only`, `maskNw` (xG assenti nelle ultime N settimane, refit con i soli goal), `frozenNw` (parametri fermi all'inizio del guasto, come oggi in `verified-alternatives`). `--window production` riproduce la finestra di `trainingWindowFor` (`routes.ts`); senza, il training usa tutta la storia precedente.
- `summarize.js`: log loss e Brier per 1X2 e Over 2,5, differenze appaiate contro `full`, bootstrap a blocchi lega–settimana (2.000 repliche).
- Le righe per partita restano in `artifacts/model-a-missing-xg/` (fuori da git). Richiede `npm run build` nel backend.

Rapporto: [docs/performance/model-a-missing-xg-2026-12-09.md](../../../docs/performance/model-a-missing-xg-2026-12-09.md).
