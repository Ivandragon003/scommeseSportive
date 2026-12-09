# Modello A cartellini: arbitro, casa per squadra, intensità

Verifica in sola lettura del 9 dicembre 2026. Domanda: quale delle tre ipotesi fissate in anticipo migliora le probabilità Over/Under dei **booking points** (gialli + 2 × rossi) del Modello A, misurate sugli esiti reali e senza quote? Script: [backend/experiments/model-a-cards](../../backend/experiments/model-a-cards/) · Riproduzione: `node backend/experiments/model-a-cards/run.cjs` · Righe per partita e aggregati in `artifacts/model-a-cards/` (non versionata).

## Esito

- **H3, intensità della partita: promossa per la ricerca.** Log loss −1,00%, IC favorevole, p Holm 0,006, migliora 5/5 leghe e 4/4 stagioni. Contano il divario di forza dalle quote 1X2 di apertura e i derby. La posta in classifica non aggiunge nulla.
- **H1, arbitro con shrinkage: NO-GO.** Ha IC favorevole e Holm < 0,05, ma migliora solo 3/5 leghe. In ogni stagione la stima ha scelto k = ∞, cioè nessun effetto arbitro.
- **H2, casa per squadra con shrinkage: NO-GO.** Effetto nullo.
- Una sola ipotesi passa, quindi la combinazione prevista non è stata eseguita.

Nessuna ipotesi entra nel runtime. H3 è la candidata per il test futuro contro le quote Pinnacle.

## Baseline

È il modello cartellini attuale di A, letto dal codice senza modificarlo:
- input as-of da `BacktestingEngine.buildAsOfPredictionContext`: medie squadra con decadimento, arbitro, `fouls_drawn`, `competitiveness` e `yellowCardMultiplier`;
- probabilità da `DixonColesModel.computeFullProbabilities`, cioè `SpecializedModels.computeCardsDistribution` seguito dai blocchi `yellowCardMultiplier` e D1;
- uscita `cardsTotalOver35..65`.

Le probabilità ricalcolate da media e dispersione della baseline coincidono con quelle pubblicate dal modello entro 1,1×10⁻⁵, per effetto degli arrotondamenti.

Nel percorso storico `competitiveness` vale sempre 0,30, perché `isDerby` e `isHighStakes` non sono valorizzati. In produzione si attivano solo se passati a mano nella richiesta. Il termine sul divario di forza (`strengthDiff`) che `DixonColesModel` calcola resta quindi inutilizzato. Il runner del retest di ottobre non è conservato: si riusano protocollo e criterio, non il codice.

Sulle 5.501 partite valutate la baseline ha **LL 0,589535 e Brier 0,201323**, medie sulle quattro linee.

## Protocollo

- **Dati.** Tabella `matches`, 5 leghe, partite fino al 2026-11-05. Nel database ci sono solo le stagioni 2022/23–2026/27.
- **Walk-forward per stagione.** Il 2022/23 serve solo a stimare. Si valutano 2023/24, 2024/25, 2025/26 e 2026/27 parziale. Parametri e k sono stimati solo sulle stagioni precedenti, con griglia k ∈ {1, 3, 10, 30, 100, 300, ∞}.
- **Campione.** Partite con i cartellini completi e almeno 6 partite precedenti con gialli per ciascuna squadra. Stesse partite e stesse linee per tutti i bracci.
- **Metriche e inferenza.**
  - Log loss e Brier binari, mediati sulle linee 3,5/4,5/5,5/6,5 dentro ogni partita.
  - Bootstrap appaiato con 2.000 ricampionamenti di blocchi lega–stagione dentro ogni lega (20 blocchi).
  - p bilaterale e correzione di Holm sulle tre ipotesi.
- **Criterio di promozione** (lo stesso di ottobre):
  - IC95% di Δ LL tutto sotto zero;
  - p Holm < 0,05;
  - miglioramento in ≥ 4/5 leghe;
  - miglioramento in ≥ 80% delle stagioni. Con 4 stagioni valutabili la soglia è **4/4**, al posto di 4/5.
- **Come agiscono le ipotesi.** Ognuna riscala solo la media dei booking points della baseline e ne conserva la dispersione. Sono costruite per non spostare il livello medio, così da non premiare una semplice ricalibrazione.

## Copertura

| Lega | Partite 2022/23–2026/27 | Con cartellini | Con arbitro | Con quote 1X2 di apertura | Valutate | Valutate con arbitro già visto |
|---|---:|---:|---:|---:|---:|---:|
| Serie A | 1.620 | 1.620 | 128 (solo 25/26 e 26/27) | 1.619 | 1.198 | 85 |
| Premier League | 1.610 | 1.610 | 1.610 | 1.609 | 1.189 | 1.161 |
| La Liga | 1.629 | 1.629 | 115 (solo 25/26 e 26/27) | 1.628 | 1.197 | 72 |
| Bundesliga | 1.296 | 1.296 | 77 (quasi solo 26/27) | 1.296 | 948 | 43 |
| Ligue 1 | 1.379 | 1.379 | 89 (solo 25/26 e 26/27) | 1.378 | 969 | 56 |

L'arbitro è completo solo in Premier League. Nelle altre leghe compare dal 2026/27 (fra 86% e 100% delle partite) e in poche partite del 2025/26.

## H1 — Arbitro con shrinkage

Il fattore arbitro è il rapporto fra la media dei booking points dell'arbitro, ristretta verso la media di lega con peso n/(n+k), e la media di lega. Sostituisce il fattore arbitro della baseline. Se l'arbitro è ignoto o non ha partite precedenti, si usa la baseline. Cambiano 1.417 partite.

| Δ LL [IC 95%] | Δ Brier [IC 95%] | p Holm (LL / Brier) | Leghe migliorate | Stagioni migliorate | k scelto | Decisione |
|---|---|---|---|---|---|---|
| −0,001837 (−0,31%) [−0,003542; −0,000400] | −0,000606 [−0,001145; −0,000113] | 0,024 / 0,030 | **3/5** | 4/4 | ∞ in tutte e 4 le stagioni | **NO-GO** |

- **Per lega.** Premier −1,39%, Serie A −0,15%, Bundesliga −0,02%, Liga +0,16%, Ligue 1 +0,02%.
- **Per stagione.** −0,57%, −0,26%, −0,15%, −0,03%.
- **Perché k = ∞.** La stima ha sempre preferito ignorare la storia dell'arbitro. Il guadagno misurato è quindi quello di **togliere** il fattore arbitro attuale: in Premier quel fattore peggiora le previsioni dell'1,39%. È un'indicazione per un test dedicato, non un risultato di H1.
- Senza arbitri fuori dalla Premier, la soglia di 4/5 leghe era di fatto irraggiungibile.

## H2 — Effetto casa per squadra con shrinkage

La forza cartellini della squadra resta quella della baseline, stimata su tutte le partite. Si aggiunge un rapporto casa/trasferta per squadra, ristretto verso il rapporto di lega con peso n/(n+k). È diverso da B1, che usava medie separate.

| Δ LL [IC 95%] | Δ Brier [IC 95%] | p Holm (LL / Brier) | Leghe migliorate | Stagioni migliorate | k scelto | Decisione |
|---|---|---|---|---|---|---|
| −0,000038 (−0,01%) [−0,000309; +0,000181] | −0,000009 [−0,000108; +0,000074] | 0,698 / 0,838 | 3/5 | 1/4 | ∞, ∞, ∞, 100 | **NO-GO** |

Per tre stagioni su quattro la stima ha scelto il solo effetto casa di lega, senza differenze fra squadre. Nessun beneficio.

## H3 — Intensità della partita

Moltiplicatore exp(β·(x − x̄)) sulla media della baseline. I coefficienti β vengono da un GLM di Poisson con offset log(μ baseline), stimato sulle stagioni precedenti. Le feature sono centrate e l'intercetta è esclusa. Variabili, tutte prepartita:
- divario |p₁ − p₂| dalle quote 1X2 di **apertura** senza margine;
- derby, da una lista fissa scritta nel codice prima della valutazione;
- numero di squadre con posta in classifica (titolo o salvezza entro 6 punti, nelle ultime 8 giornate), calcolato dalla classifica prima della partita.

Le coppe non sono nel database, quindi non sono rappresentate.

| Δ LL [IC 95%] | Δ Brier [IC 95%] | p Holm (LL / Brier) | Leghe migliorate | Stagioni migliorate | Decisione |
|---|---|---|---|---|---|
| −0,005883 (−1,00%) [−0,008534; −0,002579] | −0,002455 [−0,003360; −0,001362] | 0,006 / < 0,0015 | **5/5** | **4/4** | **Promossa (solo ricerca)** |

- **Per lega.** Serie A −1,64%, Premier −0,61%, Liga −1,52%, Bundesliga −0,13%, Ligue 1 −0,93%.
- **Per stagione.** −0,37%, −0,98%, −1,68%, −1,02%.
- **Coefficienti, stabili fra le quattro stime:**
  - divario da −0,36 a −0,29: le partite squilibrate hanno meno cartellini;
  - derby da +0,13 a +0,16, cioè circa +13–18%;
  - posta in classifica da −0,04 a +0,03.
- **Moltiplicatore sulle partite valutate.** Media 1,002, mediana 1,007, 5°–95° percentile 0,88–1,10.

**Controlli a posteriori.** Sono solo descrittivi e non cambiano la decisione.

| Variante | Δ LL [IC 95%] | Leghe | Stagioni |
|---|---|---|---|
| Livello neutro (media del moltiplicatore = 1 nella stima) | −0,94% [−0,008245; −0,002098] | 5/5 | 4/4 |
| Solo divario dalle quote | −0,67% [−0,006229; −0,001367] | 4/5 | 4/4 |
| Solo derby | −0,37% [−0,003472; −0,000908] | 4/5 | 3/4 |
| Solo posta in classifica | +0,05% [−0,000155; +0,000686] | 1/5 | 2/4 |

Il guadagno non viene da uno spostamento di livello. La posta in classifica, così definita, è inutile: la variante pulita da provare è divario + derby.

## Osservazione sulla baseline (non testata)

La baseline **sottostima il livello**:
- media prevista 4,01 contro 4,29 osservata (−6,4%);
- P(Over 3,5) prevista 0,542 contro 0,609 osservata;
- in Premier 3,59 contro 4,27; in Bundesliga 3,72 contro 4,08.

Una calibrazione del livello o della dispersione non era fra le ipotesi e non è stata provata. Va pre-registrata a parte prima del test con Pinnacle. Nel runtime, la calibrazione isotonica per famiglia `yellow_cards` e il blending col mercato possono assorbire una parte del livello, non la capacità di distinguere le partite.

## Limiti

- **Arbitro.** La colonna `referee` viene da dati post-partita. È trattata come nota prima della partita solo perché corrisponde alla designazione ufficiale, di norma pubblicata alcuni giorni prima; non esiste una data di acquisizione che lo dimostri.
- **Stagioni.** Solo quattro stagioni valutabili, una delle quali parziale (406 partite). Le stagioni possono dipendere fra loro e l'inferenza resta esplorativa.
- **Quote di apertura.** Quelle dei CSV football-data non hanno orario. Per il test con Pinnacle il divario va calcolato da quote disponibili prima della partita, non dalla chiusura.
- **Lista derby.** È scritta a mano e include squadre del 2026/27. Una lista diversa potrebbe dare un effetto diverso.
- **Probabilità valutate.** Si misurano le probabilità del modello senza calibrazione e senza blending. Nessuna quota, nessun ROI e nessun CLV.

## Testo proposto per il catalogo

Testo da aggiungere a `docs/FORMULARIO-scelte-scartate.md`, sezione "Cartellini e tiri" (**non applicato**):

| Variante | Test A del 2026-12-09, Δ LL OOS | Decisione e limiti |
|---|---:|---|
| H1, media booking points dell'arbitro ristretta verso la lega, peso n/(n+k) | −0,31%, IC95% [−0,003542; −0,000400], p Holm 0,024, **3/5 leghe**, 4/4 stagioni | NO-GO per il criterio sulle leghe. Il k stimato sulle stagioni precedenti è sempre ∞: la storia dell'arbitro non aggiunge segnale. Il guadagno viene dal togliere il fattore arbitro attuale in Premier (−1,39%), che richiede un test dedicato. L'arbitro è completo solo in Premier; altrove compare dal 2026/27. Il dato è post-partita e vale come designazione ufficiale. |
| H2, rapporto casa/trasferta per squadra ristretto verso la lega (diverso da B1) | −0,01%, IC95% [−0,000309; +0,000181], p Holm 0,698, 3/5 leghe, 1/4 stagioni | NO-GO. Nessun beneficio; k scelto ∞ in 3 stagioni su 4, cioè solo l'effetto casa di lega. Insieme a B1, chiude la pista casa/trasferta sui cartellini di A. |
| H3, componente posta in classifica (titolo o salvezza entro 6 punti nelle ultime 8 giornate) | Controllo a posteriori +0,05%, IC [−0,000155; +0,000686], 1/5 leghe | Non utile così definita. Il resto di H3 (divario da quote di apertura + derby) è stato promosso per la sola ricerca e non è uno scarto. |

Fonte: [model-a-cards-hypotheses-2026-12-09](performance/model-a-cards-hypotheses-2026-12-09.md). Le stagioni 2023/24–2026/27 sono ora già consultate per queste ipotesi.

## Porting nel runtime (P1–P3)

Studio successivo, pre-registrato il 9 dicembre 2026 prima di vedere i risultati. Stesso protocollo walk-forward, stesse 5.501 partite e stesse linee; Holm sui tre bracci. Riproduzione: `node backend/experiments/model-a-cards/run.cjs porting`. I parametri congelati al 2026-11-05 sono in `artifacts/model-a-cards/frozen-runtime-params.json` (non versionato), con sha256.

I tre bracci:
- **P1.** H3 ridotta a divario di forza + derby. Il divario `gapA` = |p₁ − p₂| viene dall'1X2 dello stesso `DixonColesModel` del replay, non dalle quote.
- **P2.** Correzione di livello L = Σ booking points osservati / Σ μ baseline, calcolata sulle ultime 380 partite concluse della lega. Se ce ne sono meno di 190, L = 1.
- **P3.** Prima L, poi P1 ristimata sull'offset corretto.

| Braccio | Δ LL [IC 95%] | Δ Brier [IC 95%] | p Holm | Leghe non peggiori | Stagioni migliorate | Esito |
|---|---|---|---|---|---|---|
| P1 | −0,003556 (−0,60%) [−0,005067; −0,001911] | −0,001456 [−0,001992; −0,000872] | < 0,0015 | 5/5 (tutte migliori) | 4/4 | **Passa** |
| P2 | −0,007330 (−1,24%) [−0,012284; −0,003734] | −0,002405 [−0,004017; −0,001142] | < 0,0015 | **2/5** | 4/4 | **Non passa** |
| P3 | −0,010499 (−1,78%) [−0,015281; −0,006629] | −0,003700 [−0,005261; −0,002268] | < 0,0015 | 4/5 | 4/4 | **Passa** |

- **P2 per lega.** Premier −4,98%, Bundesliga −1,51%. Peggiora Serie A (+0,08%), Liga (+0,20%) e Ligue 1 (+0,59%).
- **P3 per lega.** Premier −5,36%, Bundesliga −1,69%, Liga −0,92%, Serie A −0,48%. Peggiora solo Ligue 1 (+0,28%).
- **P3 rispetto a P2.** Δ LL −0,003169 (−0,54%), IC [−0,004625; −0,001629]: il termine di intensità aggiunge un guadagno anche dopo la correzione di livello.

**Medie dei booking points, prevista contro osservata:**

| | Totale | Serie A | Premier | Liga | Bundesliga | Ligue 1 |
|---|---|---|---|---|---|---|
| Osservata | 4,288 | 4,077 | 4,272 | 4,821 | 4,078 | 4,115 |
| Baseline | 4,012 (−6,4%) | 4,016 (−1,5%) | 3,586 (−16,1%) | 4,765 (−1,2%) | 3,721 (−8,8%) | 3,887 (−5,5%) |
| P1 | 4,022 (−6,2%) | 4,036 (−1,0%) | 3,608 (−15,5%) | 4,764 (−1,2%) | 3,715 (−8,9%) | 3,897 (−5,3%) |
| P2 | 4,283 (−0,1%) | 4,132 (+1,4%) | 4,275 (+0,1%) | 4,791 (−0,6%) | 4,106 (+0,7%) | 4,026 (−2,1%) |
| P3 | 4,294 (+0,1%) | 4,154 (+1,9%) | 4,301 (+0,7%) | 4,789 (−0,7%) | 4,099 (+0,5%) | 4,037 (−1,9%) |

P2 e P3 rientrano nei limiti di livello: ±2% sul totale e ±5% in ogni lega.

**Varianti descrittive, non usate per la decisione:**
- divario dalle quote di apertura + derby: −1,05% [−0,008719; −0,003022];
- divario dall'1X2 del **Modello A corretto e stimato**, con le previsioni cronologiche già archiviate: −0,82% [−0,006535; −0,002986], su 3.839 partite del 2023/24–2025/26, 5/5 leghe e 3/3 stagioni. Sullo stesso sottoinsieme P1 fa −0,64%.

**Avvertenza per il porting.** Il `gapA` del replay è un indicatore debole:
- viene da un `DixonColesModel` non stimato, con λ = 0,6 × default + 0,4 × xG medio as-of;
- ha media 0,12 e massimo 0,48;
- è correlato 0,56 con il divario del Modello A stimato, che ha media 0,25 e massimo 0,96.

Le pendenze di P1/P3 non vanno applicate al divario del Modello A stimato: sposterebbero il livello di circa −5%. Per il runtime vanno usate le pendenze stimate sul divario del Modello A corretto (`alternativeStrictA.withLevel` nel file congelato). In quella forma la combinazione con L non è stata valutata in walk-forward.

## P3* (test finale per il runtime)

Ultimo braccio, pre-registrato il 9 dicembre 2026. È P3 con il divario `gapFitA` = |p₁ − p₂| preso dall'1X2 **grezzo dell'ensemble del Modello A corretto e stimato**: Dixon-Coles mescolato con Poisson-xG, prima di forma, calibrazione, Platt e blending col mercato. È lo stesso 1X2 che `finishSharedForecast` ottiene da `blendGoalProbabilities`.

Fonte e confronto:
- **Campo usato.** `goalComponents.ensemble.probabilities` del replay cronologico archiviato. Su tutte le 5.407 righe coincide esattamente con w·DC + (1 − w)·Poisson.
- **Campo escluso.** `probabilities.flatProbabilities`: in 4.335 righe il suo 1X2 è già stato sostituito dalla correzione di forma (`applyModelAOneXTwoForm`).
- **Partite.** 3.839 nel 2023/24–2025/26. Le partite senza riga nel replay (1.986 fra quelle idonee, compreso tutto il 2026/27) sono escluse da entrambi i bracci.
- **Inferenza.** Bootstrap a blocchi lega–stagione con 2.000 ricampionamenti; nessuna correzione di Holm, perché il braccio è uno solo.

| Δ LL [IC 95%] | Δ Brier [IC 95%] | p | Leghe non peggiori | Stagioni migliorate | Livello medio | Esito |
|---|---|---|---|---|---|---|
| −0,012849 (−2,17%) [−0,018752; −0,007817] | −0,004640 [−0,006777; −0,002881] | < 0,0005 | 5/5 | 3/3 | +1,1% sul totale, leghe da −2,4% a +2,7% | **Passa** |

- **Per lega.** Serie A −0,70%, Premier −6,38%, Liga −1,14%, Bundesliga −1,58%, Ligue 1 −0,17%.
- **Per stagione.** −2,97%, −1,32%, −2,15%.

**Medie dei booking points, prevista contro osservata:**

| | Totale | Serie A | Premier | Liga | Bundesliga | Ligue 1 |
|---|---|---|---|---|---|---|
| Osservata | 4,299 | 4,135 | 4,274 | 4,772 | 4,082 | 4,171 |
| Baseline | 4,036 (−6,1%) | 4,076 (−1,4%) | 3,604 (−15,7%) | 4,774 (0,0%) | 3,755 (−8,0%) | 3,902 (−6,5%) |
| P3* | 4,345 (+1,1%) | 4,247 (+2,7%) | 4,336 (+1,5%) | 4,821 (+1,0%) | 4,166 (+2,1%) | 4,073 (−2,4%) |

**Coefficienti.** Nelle tre stime walk-forward la pendenza del divario va da −0,36 a −0,32 e quella del derby da +0,10 a +0,16. Stimati su tutto il replay (2022/23–2025/26, 5.047 partite), con L applicato:

| Variabile | Pendenza | Centratura |
|---|---|---|
| `gapFitA` | −0,3559 | 0,2300 |
| `derby` | +0,1587 | 0,0612 |

**Correzione di livello L per lega** al 2026-11-05, sulle ultime 380 partite:

| Serie A | Premier | Liga | Bundesliga | Ligue 1 |
|---|---|---|---|---|
| 0,976 | 1,215 | 1,049 | 1,102 | 1,040 |

I parametri congelati sono in `artifacts/model-a-cards/frozen-p3star.json` (non versionato), con sha256.

**Limiti:**
- tre sole stagioni valutate, senza il 2026/27;
- L è calcolato sul μ della baseline ricostruita: nel runtime va verificato contro il μ prodotto in tempo reale.
