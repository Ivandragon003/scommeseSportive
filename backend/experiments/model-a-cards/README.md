# Modello A cartellini: tre ipotesi pre-registrate

Esperimento di ricerca isolato. Non modifica runtime, codice condiviso, Modello C o database.
Report: [docs/performance/model-a-cards-hypotheses-2026-12-09.md](../../../docs/performance/model-a-cards-hypotheses-2026-12-09.md).

```
node backend/experiments/model-a-cards/run.cjs
```

- Legge `matches` con `TURSO_WATCHDOG_READONLY_TOKEN` + `TURSO_DATABASE_URL` da `.env`, solo `SELECT`.
- Scrive righe per partita e aggregati in `artifacts/model-a-cards/` (ignorata da git).

| File | Ruolo |
|---|---|
| `db.cjs` | Client in sola lettura (rifiuta tutto ciò che non è `SELECT`/`WITH`) |
| `baseline.cjs` | Baseline: carica via ts-node, senza modificarli, `BacktestingEngine.buildAsOfPredictionContext` e `DixonColesModel.computeFullProbabilities` e legge `cardsTotalOver35..65` |
| `features.cjs` | Feature as-of: arbitro, casa/trasferta per squadra, quote 1X2 di apertura, lista derby e posta in classifica, fissate prima della valutazione |
| `evaluate.cjs` | Ipotesi H1/H2/H3, scelta di k e del GLM solo sulle stagioni precedenti, bootstrap a blocchi lega–stagione, Holm |
| `run.cjs` | Punto di ingresso unico |

Target: booking points = gialli + 2 × rossi (`bookingPoints`). Linee Over 3,5/4,5/5,5/6,5.
