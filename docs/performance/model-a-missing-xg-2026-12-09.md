# Modello A senza xG

Verifica in sola lettura del 9 dicembre 2026. Understat, l'unica fonte di xG, è in manutenzione dal 5 novembre circa. Da allora la Nightly gira in `NIGHTLY_SOURCE_MODE=verified-alternatives` e le nuove partite hanno `home_xg`/`away_xg` NULL. Domanda: come si comporta A senza xG, e quanto perde? Script: [backend/experiments/model-a-missing-xg](../../backend/experiments/model-a-missing-xg/) · Le righe per partita restano in `artifacts/model-a-missing-xg/`.

## Esito

**Nessun bug "xG mancante = 0" nel percorso del modello.** Ogni componente salta la partita senza xG oppure ricade sui soli goal. Nei due runtime (incumbent e corretto) il comportamento è identico, perché le patch di A non toccano questo codice.

**Oggi A non viene riaddestrato.** In `verified-alternatives` la Nightly non fa refit. L'ultimo fit salvato è dell'1/11/2026 per tutte e cinque le leghe, quindi nessuna partita senza xG entra nel fit operativo. A usa parametri fermi a 5 settimane fa, con medie xG di contesto altrettanto vecchie.

**Perdita stimata, oggi trascurabile.** Nel replay, tenere fermi i parametri per 4–8 settimane non costa nulla di misurabile. Riaddestrare con i soli goal sulle ultime 8 settimane costa circa +0,0075 di log loss 1X2 (+0,7%). Senza alcun xG la perdita sale a +0,027 (+2,7%). Nessuna patch proposta: vedi la sezione Proposta.

## Comportamento del codice con xG NULL

| Punto | Cosa succede | Riferimento |
|---|---|---|
| Pseudo-goal del fit DC (`xgWeight` 0,80) | La partita resta nel fit con i soli goal reali; non viene esclusa | `DixonColesModel.ts:1123-1145` (NULL → NaN → ramo goal) |
| Partner Poisson-xG, fit | La partita viene saltata. Tassi, `leagueXG`, `homeAdv` e `levelScale` usano solo le partite con xG. Il fit non ha peso temporale | `PoissonXgModel.ts:100-103`, `114-131` |
| Partner, peso nell'ensemble | Fisso a 0,5 per ogni famiglia; non dipende dalla copertura xG | `ProbabilityEnsembleService.ts:57-76`, `PredictionEngineConfig.ts:331-334`, `SharedForecastCalculator.ts:24-26` |
| Contesto live (40% xG nella λ) | `avg_home_xg`/`avg_away_xg` sono medie con decadimento che escludono i NULL. Senza nuovi xG la media resta quella vecchia; senza alcun xG il blend si spegne | `DatabaseService.ts:3550-3551`, `3597-3598`, `3884/3887`, `3913/3916`; `PredictionContextBuilder.ts:434-440`; `PredictionService.ts:180-184`; `DixonColesModel.ts:366-369` |
| Contesto as-of (replay di calibrazione) | Media pesata solo sugli xG osservati | `BacktestingEngine.ts:1310-1313`, `1337`, `1348`, `1377`, `1515-1533` |
| Refit | Solo nell'import Understat. Il ricalcolo nel ramo alternativo dichiara "never model fitting" | `routes.ts:2623`, `3062-3095`; `nightly-source-context.js:96-101` |
| Finestra del fit notturno | Con più di 15 partite giocate usa solo la stagione corrente | `routes.ts:3018-3047` |
| Ammissione Nightly | A richiede la media xG di entrambe le squadre, almeno una partita Understat con xG per squadra e i tassi del partner | `NightlyFixtureReadiness.ts:85-89`, `94`, `116`, `126` |

**Conversioni NULL → 0, nessuna nel percorso di A:**
- `SUM(COALESCE(home_xg, 0))` in `DatabaseService.ts:3582-3583` e `3629-3630`. Finisce in `teams.xg/xga` e in `team_stats_json.computed.rates.xgPerMatch` (`3790-3791`, `3826-3827`), che sono sottostimati.
- `Number(row.xg ?? 0)` in `DatabaseService.ts:3731` e `3756`. La media `computed.recent.last5/last10.avgXg` va verso 0.
- Nessuno di questi campi è letto dal backend o dal frontend.
- `Number(null)` passa il filtro `Number.isFinite` in `DixonColesModel.ts:1450-1466` (`detectStructuralBreaks`). La funzione però non è chiamata e la rilevazione è spenta in configurazione (`PredictionEngineConfig.ts:242`).

**Caso limite futuro: finestra di training senza alcun xG.** Succederebbe con un refit nella stagione 2027/28 a guasto ancora in corso.
- Il fit in memoria del partner produce parametri con tassi vuoti. `hasParams()` è vero, quindi il partner diventa un modello costante di lega con peso 0,5. Vale per il replay di calibrazione (`PredictionService.ts:1082-1083`), per `fitModelForCompetition` (`2173-2174`) e per il backtest.
- Ricaricato dal DB, lo stesso blob dà partner `null` (`PredictionService.ts:2132`), e l'ammissione Nightly blocca la fixture (`NightlyFixtureReadiness.ts:86-89`).
- Lo stesso blocco scatta per una neopromossa senza xG Understat (`:126`).

## Effetto oggi (database, sola lettura)

| Lega | Concluse dal 1/8 | di cui senza xG | Concluse dal 1/11 | di cui senza xG | Partite recenti senza xG per squadra | Ultimo fit salvato (partite) |
|---|---|---|---|---|---|---|
| Serie A | 140 | 46 | 47 | 46 | 4–5 | 1/11 (93) |
| Premier League | 140 | 52 | 52 | 52 | 5–6 | 1/11 (88) |
| La Liga | 151 | 46 | 47 | 46 | 4–6 | 1/11 (104) |
| Bundesliga | 108 | 38 | 38 | 38 | 4–5 | 1/11 (70) |
| Ligue 1 | 117 | 41 | 41 | 41 | 4–5 | 1/11 (76) |
| **Totale** | **656** | **223 (34%)** | **225** | **223** | | |

- Nessun xG è salvato come 0: zero righe con xG 0–0 dal 1/8.
- **Fit operativo:** non contiene partite senza xG, perché non è stato rifatto. Un refit oggi (import Understat o `POST /api/model/fit`) userebbe la stagione corrente: circa un terzo delle partite andrebbe nel fit con i soli goal.
- **Partner Poisson-xG:** resta nell'ensemble con peso 0,5. I parametri salvati l'1/11 hanno i tassi di tutte le squadre (20/20/20/18/18). Con un refit userebbe solo le partite di agosto–ottobre, sempre con peso 0,5. Uscirebbe dall'ensemble solo con una finestra di training priva di qualsiasi xG.
- **Contesto:** le medie xG di squadra vengono ricalcolate dopo l'import, escludono i NULL e restano ferme alle partite fino all'1/11.

## Replay cronologico

Come è stato fatto il replay:
- **Campione:** 2.204 partite delle 5 leghe, stagione 2025/26 (1.752) e 2026/27 fino al 4/11 (452), tutte con xG noto.
- **Refit e disponibilità:** refit settimanale per lega, dati disponibili 2 ore dopo il calcio d'inizio.
- **Probabilità valutate:** quelle grezze dell'ensemble DC + Poisson-xG con contesto as-of. Non includono calibrazione, Platt e blend col mercato.
- **Varianti:** gli xG nascosti sono passati come NULL, come arrivano dal DB. Ogni variante è confrontata in coppia con quella con tutti gli xG.
- **Intervalli:** IC 95% con bootstrap a blocchi lega–settimana (2.000 repliche).
- **Finestra di training:** quella del fit notturno (stagione corrente dopo 15 partite, in media 169 partite). Il riferimento con tutti gli xG ha log loss 1X2 1,0058 e Over 2,5 0,6829.

| Variante (Δ rispetto a tutti gli xG) | Log loss 1X2 [IC 95%] | Brier 1X2 | Log loss Over 2,5 [IC 95%] | Brier Over 2,5 |
|---|---|---|---|---|
| Parametri fermi da 4 settimane (come oggi) | −0,0012 [−0,0069, +0,0043] | −0,0007 | −0,0012 [−0,0060, +0,0036] | −0,0007 |
| Parametri fermi da 8 settimane | −0,0029 [−0,0098, +0,0040] | −0,0018 | +0,0009 [−0,0057, +0,0073] | +0,0004 |
| Parametri fermi da 16 settimane | +0,0055 [−0,0027, +0,0139] | +0,0041 | −0,0033 [−0,0102, +0,0034] | −0,0015 |
| Refit, xG assenti nelle ultime 4 settimane | +0,0041 [−0,0014, +0,0099] | +0,0031 | +0,0059 [−0,0007, +0,0129] | +0,0027 |
| Refit, xG assenti nelle ultime 8 settimane | +0,0075 [+0,0015, +0,0134] | +0,0059 | +0,0093 [+0,0030, +0,0160] | +0,0045 |
| Refit, xG assenti nelle ultime 16 settimane | +0,0130 [+0,0067, +0,0196] | +0,0097 | +0,0059 [−0,0012, +0,0133] | +0,0028 |
| Nessun xG (partner costante, codice in memoria) | +0,0267 [+0,0185, +0,0351] | +0,0194 | +0,0187 [+0,0074, +0,0304] | +0,0089 |
| Nessun xG, partner assente (blob ricaricato) | +0,0928 [+0,0593, +0,1331] | +0,0387 | +0,1130 [+0,0798, +0,1505] | +0,0318 |

Per lega, log loss 1X2 con lo stesso confronto:

| Lega | Fermi 8 settimane | Refit, ultime 8 settimane senza xG | Refit, ultime 16 settimane senza xG | Nessun xG |
|---|---|---|---|---|
| Serie A | +0,0030 [−0,0093, +0,0180] | +0,0056 [−0,0050, +0,0157] | +0,0143 [+0,0041, +0,0240] | +0,0254 [+0,0107, +0,0414] |
| Premier League | −0,0103 [−0,0262, +0,0042] | +0,0019 [−0,0131, +0,0170] | +0,0028 [−0,0134, +0,0180] | +0,0180 [−0,0006, +0,0368] |
| La Liga | −0,0019 [−0,0149, +0,0116] | −0,0009 [−0,0091, +0,0068] | +0,0100 [+0,0001, +0,0202] | +0,0213 [+0,0062, +0,0361] |
| Bundesliga | −0,0047 [−0,0189, +0,0097] | +0,0280 [+0,0098, +0,0479] | +0,0293 [+0,0118, +0,0496] | +0,0415 [+0,0160, +0,0693] |
| Ligue 1 | −0,0005 [−0,0218, +0,0202] | +0,0071 [−0,0054, +0,0191] | +0,0119 [−0,0027, +0,0271] | +0,0309 [+0,0109, +0,0480] |

Con il training su tutta la storia dal 2022 (circa 1.500 partite), le varianti di refit restano entro ±0,002 e non sono dimostrate. Senza alcun xG la perdita è +0,029 [+0,023, +0,036] sull'1X2.

Lettura:
- Finché il guasto dura meno di circa 8 settimane, tenere fermi i parametri non costa nulla di misurabile. Un refit con i soli goal sulle settimane recenti costa invece poco ma in modo dimostrato, soprattutto in Bundesliga.
- Oltre le 16 settimane peggiorano entrambe le strade: la Serie A già a parametri fermi.
- Un'intera finestra senza xG costa circa il 2,7% di log loss 1X2. Togliere il partner costante peggiorerebbe molto di più.

## Proposta

Nessuna patch. Il comportamento è corretto: fallback sui goal, partite escluse dal partner, medie che saltano i NULL. Le conversioni a 0 trovate non entrano in A.

L'unico candidato era far uscire dall'ensemble il partner a tassi vuoti. Il replay mostra però che sarebbe peggio: +0,093 contro +0,027. Il problema operativo reale è un altro, e riguarda una decisione dell'utente, non una correzione del codice: oggi A gira con parametri dell'1/11 e medie xG ferme.

Fino a circa 8 settimane di guasto (inizio gennaio 2027) questa è la scelta migliore misurata. Oltre, conviene decidere esplicitamente fra:
- refit con i soli goal;
- ritorno degli xG;
- una fonte xG alternativa, che richiede la decisione dell'utente.

## Limiti

- **Probabilità grezze:** il replay non include calibrazione isotonica, Platt e blend col mercato. Nel runtime corretto il modello pesa 0,05 nel blend quando c'è la quota reale, quindi l'effetto sulle probabilità finali è molto più piccolo.
- **Parametri fermi:** la variante "fermi" congela all'inizio del guasto. In produzione il fit è dell'1/11, 4 giorni prima.
- **Guasto in settimane intere:** il guasto è contato dal refit settimanale, quindi una partita può cadere fino a 6 giorni oltre N settimane.
- **xG storici:** gli xG sono quelli attuali di Understat; eventuali revisioni storiche non sono note.
- **Pochi dati per i guasti lunghi:** le varianti a 16 settimane hanno meno partite con contesto xG (2.041 su 2.204).
