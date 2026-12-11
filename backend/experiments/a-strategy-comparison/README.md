# Strategie di selezione di A

Analisi in sola lettura dell'11 dicembre 2026; riepilogo in [docs/performance](../../../docs/performance/a-strategy-comparison-2026-12-11.md). Ogni script registra lo SHA-256 del proprio protocollo: un risultato con hash diverso non vale per quel protocollo.

| Protocollo | Script |
|---|---|
| [PROTOCOLLO.md](PROTOCOLLO.md): A precedente, A attuale, 3a, 3b | `analyze.py` |
| [PROTOCOLLO-3B-ITALIA.md](PROTOCOLLO-3B-ITALIA.md): A contro Pinnacle, bookmaker ADM | `analyze_italia.py`, `check3_nightly.cjs` |
| [PROTOCOLLO-CLV-FREQUENZA.md](PROTOCOLLO-CLV-FREQUENZA.md): giocate registrate, curva tolleranza | `extract_real_bets.cjs`, `analyze_clv_freq.py` |
| [PROTOCOLLO-PUNTATA-DINAMICA.md](PROTOCOLLO-PUNTATA-DINAMICA.md): Kelly del motore precedente | `analyze_dynamic_stake.py` |

Requisiti: `.env` con `TURSO_DATABASE_URL` e `TURSO_WATCHDOG_READONLY_TOKEN` (solo `SELECT`), Python con NumPy e SciPy, `artifacts/market-benchmark/dataset.jsonl` e `artifacts/price-edge/rows.jsonl` dagli script `extract.cjs` dei rispettivi esperimenti. Gli output vanno in `artifacts/a-strategy-comparison/`, esclusa da git.

```powershell
python -B backend/experiments/a-strategy-comparison/analyze.py
```
