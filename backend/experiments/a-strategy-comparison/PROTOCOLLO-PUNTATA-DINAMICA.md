# Confronto delle strategie con la puntata dinamica: protocollo congelato

Scritto l'11 dicembre 2026, prima di qualsiasi risultato con puntata dinamica. Le giocate di ogni strategia e prezzo sono esattamente quelle di [PROTOCOLLO.md](PROTOCOLLO.md) (SHA-256 `ddb6339e…178b`), sulle stesse 3.523 partite: cambia solo l'importo. Lo script registra lo SHA-256 di questo file. Sola lettura, nessuna patch.

## Regola d'importo (motore A precedente)

Ricostruita da `ValueBettingEngine` (`kellyFraction`, `computeSuggestedStakeWithUncertainty`, `computeRiskPenalty`, ramo delle opportunità), con `kellyMode = 'quarter'` di default:

1. `p` = probabilità usata dalla strategia per decidere (1 e 2: probabilità dopo blending; 3a e 3b: probabilità calibrata di A). `EV = p × quota − 1`.
2. Kelly pieno `f = ((quota − 1) × p − (1 − p)) / (quota − 1)`; `kelly% = min(25% × f, 4%)`, 0 se `f ≤ 0`.
3. Confidenza: HIGH se EV ≥ 8% e kelly% ≥ 1,5; MEDIUM se EV ≥ 5% e kelly% ≥ 0,8; altrimenti LOW. Moltiplicatore 1,20 / 1,00 / 0,70.
4. `base% = max(0,25; min(4; kelly% × moltiplicatore) × (1 − u × 0,55))`.
5. Penalità di rischio `r = min(0,65; u × 0,35 + 0,10 se quota ≥ 5 + 0,22 se quota > 8 + 0,05 per Under − max(0; c − 0,7) × 0,12)`.
6. `importo% = max(0,25; min(4; kelly%; base% × (1 − 0,7 × r)))`, arrotondato a due decimali.

L'incertezza `u` e la forza del contesto `c` non sono ricostruibili per partita: si usano le mediane osservate nelle opportunità goal di A in produzione prima del 9/12 (218 opportunità): `u = 0,697`, `c = 0,228`. Il peso appreso, i ritocchi adattivi e le guardie per selezione sono omessi (moltiplicatore 1). Come nella Nightly reale, anche le giocate LOW sono registrate (19 su 123 nel portafoglio A dinamico).

## Capitale

- Capitale iniziale 1.000 €. Le giocate si raggruppano per giorno di calcio d'inizio (ora italiana). L'importo è `importo%` del patrimonio a inizio giornata, arrotondato per difetto al centesimo.
- Nella giornata le giocate si finanziano in ordine HIGH, MEDIUM, LOW, poi EV decrescente; una giocata il cui importo supera il saldo ancora disponibile non viene fatta e si conta a parte. Le giocate si liquidano a fine giornata.
- Puntata fissa di confronto: 10 € per giocata (1% del capitale iniziale), stessi giorni e stesso ordine, senza vincolo di saldo.

## Metriche

Per strategia, prezzo e tipo di puntata: giocate fatte e saltate per saldo, capitale finale, variazione del capitale, massimo calo dal picco (euro e percentuale, sul patrimonio di fine giornata), totale puntato, utile e rendimento sul puntato. Anche per stagione: capitale a fine stagione partendo dal capitale reale di inizio stagione.
