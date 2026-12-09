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
