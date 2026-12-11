# Confronto di tre strategie di selezione di A: protocollo congelato

Scritto l'11 dicembre 2026, prima di qualsiasi risultato di questo confronto. Lo script `analyze.py` registra nell'output lo SHA-256 di questo file: un risultato con un hash diverso non vale per questo protocollo. Le regole non si cambiano dopo aver visto i numeri; ogni deviazione va scritta come tale nel rapporto.

Analisi in sola lettura. Nessuna patch, nessun flag e nessun dato di produzione vengono modificati.

## Partite

- Replay cronologico di A in `artifacts/a-followup/baseline/strict-corrected-predictions.jsonl` (fit solo su partite precedenti), unito alle quote football-data come nel [benchmark del 9/12](../../../docs/performance/market-benchmark-2026-12-09.md): `artifacts/market-benchmark/dataset.jsonl`.
- Stagioni 2023/24, 2024/25, 2025/26; 5 leghe. Il 2022/23 serve solo alla calibrazione.
- Sono valutate soltanto le partite che hanno, in apertura e in chiusura, i fogli completi 1X2 e Over/Under 2,5 di Bet365 e di Pinnacle e il foglio completo della migliore quota (Max) in apertura. Le stesse partite valgono per tutte le strategie e per entrambi i prezzi.
- Migliore quota: colonne Max dei CSV football-data, collegate alla partita con la stessa regola del benchmark (data ±1 giorno e quote medie di apertura e chiusura identiche). Una partita senza collegamento univoco è esclusa.

## Probabilità del modello

Probabilità A calibrate con la ricetta Platt del benchmark: per il 2023/24 Platt stimato sul 2022/23, dal 2024/25 la ricetta congelata in produzione (`frozen-goals.json`), poi proiezione coerente (1X2 normalizzato, Over/Under monotoni). Esiti usati: 1, X, 2, Over 2,5, Under 2,5. La stessa probabilità calibrata vale per tutte e tre le strategie: la vecchia build usava una calibrazione isotonica per famiglia non ricostruibile as-of, quindi le strategie 1 e 2 differiscono solo per blending e selezione.

## Prezzi e riferimenti

- Prezzo giocato: quota di **apertura** di Bet365; in parallelo, come confronto, la quota di apertura Max (non giocabile su un solo sito). Ogni strategia è valutata separatamente con i due prezzi.
- Probabilità di mercato per il blending (strategie 1 e 2): il foglio completo dello stesso prezzo (Bet365 o Max) senza margine con metodo proporzionale, come `complete_book_inverse_odds` nel motore.
- Pinnacle giusto (strategia 3b): apertura Pinnacle senza margine con metodo di Shin.
- CLV: quota presa × probabilità Pinnacle di **chiusura** senza margine (Shin) − 1. La chiusura è solo un riferimento.

## Strategie

**1 · A precedente.** Per ogni esito: peso del modello `w = clamp(0,50 + 0,35 × q + a, 0,40, 0,84)` con `a = +0,04` per 1, X, 2 e Over, `a = −0,04` per Under. La qualità dati `q` non è ricostruibile per partita: si usa `q = 0,45`, mediana osservata nelle decisioni A di produzione prima del 9/12 (1X2 0,446, Over 0,457). Il peso appreso (±0,18) non è ricostruibile ed è omesso. Probabilità decisionale `w × p_modello + (1 − w) × p_mercato`. Giocabile se EV = probabilità × quota − 1 ≥ soglia base del motore (1, X, 2: 3,0%; Over 2,5: 2,8%; Under 2,5: 4,5%) e quota fra 1,40 e 8,00. Una giocata per partita: quella con l'EV più alto.

**2 · A attuale.** Come la 1, con `w = 0,05` per ogni esito (market-first, peso appreso omesso).

**3 · A proposta.** Fra i cinque esiti con quota offerta ≥ 1,30 si prende quello con la probabilità calibrata del modello più alta, senza blending. Nessuna doppia chance (decisione dell'utente: i CSV non hanno quote reali di doppia chance). Se l'esito scelto non supera il controllo di prezzo la partita non si gioca; non si passa al secondo esito.
- **3a:** quota offerta ≥ 0,93 × quota giusta del modello (1 / probabilità del modello).
- **3b:** quota offerta ≥ quota giusta di Pinnacle in apertura (1 / probabilità Pinnacle Shin).

## Metriche

Puntata fissa di 1 unità. Per strategia e prezzo, in totale, per lega e per stagione:
- numero di giocate e quota media;
- percentuale vinta contro quella attesa secondo la probabilità usata dalla strategia e secondo Pinnacle in chiusura;
- rendimento medio con IC 95%;
- CLV medio con IC 95%;
- massimo calo del capitale in unità, con le giocate in ordine di calcio d'inizio.

Intervalli al 95% con bootstrap a blocchi lega–settimana, 2.000 repliche, seed 20261211. Un intervallo che contiene lo zero è "non dimostrato". Gruppi con meno di 20 giocate: solo il conteggio.
