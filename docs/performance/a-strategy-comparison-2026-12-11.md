# Modello A: strategie di selezione, prezzi italiani e puntata

Analisi in sola lettura dell'11 dicembre 2026. Ogni analisi ha regole congelate prima dei risultati, con lo SHA-256 del protocollo registrato nell'output. Protocolli e script: [a-strategy-comparison](../../backend/experiments/a-strategy-comparison/) e [probable-favorites](../../backend/experiments/probable-favorites/). Numeri completi, solo aggregati: [evidence](evidence/a-strategy-comparison-2026-12-11/). Le righe per partita restano in `artifacts/` (esclusa da git).

## Dati

Replay cronologico di A del [benchmark del 9/12](market-benchmark-2026-12-09.md), calibrazione Platt, 3.523 partite delle 5 leghe 2023/24–2025/26 con fogli completi di apertura e chiusura Bet365 e Pinnacle e migliore quota (Max) dei CSV football-data. Prezzi di apertura; CLV contro la chiusura Pinnacle senza margine (Shin); intervalli al 95% con bootstrap a blocchi lega–settimana. La migliore quota non si gioca su un solo sito.

## Risultati principali

| Analisi | Esito |
|---|---|
| Favoriti di mercato (p ≥ 70%, quota ≥ 1,30), senza modello | Bet365: CLV −3,2%, rendimento −0,3% non dimostrato; con quota ≥ giusta Pinnacle solo 4 giocate in 4 stagioni |
| A precedente / A attuale / 3a / 3b, puntata fissa | Vedi [catalogo delle scelte scartate](../FORMULARIO-scelte-scartate.md#modello-a-selezione-e-puntata-nel-replay-202324202526); solo 3b con migliore quota ha CLV positivo (+1,4% [+0,8; +2,0]) |
| Esito scelto da A o da Pinnacle (3b) | Differenza appaiata non dimostrata, a sfavore di A: il modello non aggiunge informazione alla scelta del prezzo |
| 3b con i bookmaker ADM dei CSV (Bet365, bwin, William Hill) | ~20 giocate/anno, CLV +2,4% [+0,2; +5,0], rendimento non leggibile |
| Curva tolleranza, esito Pinnacle | Migliore fra Bet365, bwin, WH: 0% → 25 giocate/anno, CLV +3,4% [+1,6; +5,2]; −1% → 102/anno, CLV +0,4% [−0,3; +1,3]; da −2% CLV negativo |
| Puntata dinamica del motore precedente da 1.000 € | A precedente su Bet365 finisce a 44 €; solo 3b con migliore quota cresce (1.509 €, calo massimo 271 €) |
| Nightly, risposte salvate 8/5–11/12/2026 | Unico sito `.it` nell'API: Codere, che supera la quota giusta Pinnacle 2 volte sull'esito scelto; 888 mai |

## Limiti

Qualità dati, incertezza e peso appreso del motore precedente sono fissati a valori di produzione, non ricostruiti per partita. I prezzi dei marchi italiani nell'API vengono dai loro siti esteri. Nessun rendimento è dimostrato; la decisione operativa è la prova prospettica [A-prezzo](../../backend/experiments/a-price/PROTOCOLLO.md).
