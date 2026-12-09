# Modello A contro mercato, peso del blending e quote Eurobet

Analisi in sola lettura del 9 dicembre 2026. Nessun limite, peso o flag di produzione è stato modificato. Numeri completi: [market-benchmark-2026-12-09.json](market-benchmark-2026-12-09.json) · Script: [backend/experiments/market-benchmark](../../backend/experiments/market-benchmark/) · Riproduzione: `node backend/experiments/market-benchmark/run.cjs`

## Raccomandazione

1. **Il modello A non aggiunge informazione alle quote.** Il peso ottimo del modello è 0 per 1X2 e Over/Under 2,5, con quote sia di apertura sia di chiusura; il test di encompassing non trova contributo (βs ≈ −0,1/−0,3, intervallo che include lo zero).
2. **Togliere il limite minimo di 0,40 e ridurre fortemente il peso del modello**: con w ≥ 0,40 passano 2.700–5.300 giocate con EV stimato dell'11–18% ma CLV medio −4% e rendimento −14/−17%. Con w = 0,20 restano circa 1.100 giocate, sempre in perdita; con w = 0 ne restano 107 con CLV +4,4%.
3. Finché non c'è un modello che batte il mercato, l'EV mostrato va considerato non affidabile. Il mercato deve guidare la probabilità; il valore realistico viene da differenze di prezzo fra bookmaker, non dal modello.

## Dati e garanzie temporali

| | Partite |
|---|---:|
| Partite delle 5 leghe 2022/23–2025/26 con risultato e CSV football-data collegato | 7.078 |
| escluse: riga CSV non trovata / risultato Understat diverso dal CSV | 3 / 1 |
| con previsione cronologica di A (replay corretto, fit solo su partite precedenti) | 5.407 |
| escluse: 2022/23, nessuna stagione precedente per calibrare | 1.445 |
| escluse: senza previsione di A (holdout protetti, quarantena, dopo il 4/4/2026) | 1.671 |
| **valutate, stesse partite per modello e mercato** | **3.962** (2023/24–2025/26) |

- Probabilità del modello: replay cronologico di A con vantaggio casa corretto, prima del blending. Calibrazione Platt degli esiti goal stimata solo sulla stagione precedente: per il 2023/24 fit sul 2022/23, dal 2024/25 la ricetta congelata oggi in produzione (fit 2023/24).
- Mercato: quote football-data (media bookmaker, Bet365, Pinnacle) senza margine con metodo proporzionale; Shin e potenza cambiano la log loss di meno di 0,001.
- Ogni peso e ogni regressione valutati su una stagione sono stimati sulle stagioni precedenti. Intervalli al 95% con bootstrap a blocchi lega–settimana (499 blocchi, 2.000 repliche). Le quote di chiusura sono un riferimento, non un prezzo giocabile.
- Database letto con il token di sola lettura e soltanto `SELECT`. Dataset e previsioni per partita restano in `artifacts/` (esclusa da git); qui ci sono solo aggregati.

## Analisi 1 · Modello contro mercato

Differenza di log loss modello − mercato: un valore positivo significa che il mercato prevede meglio.

| Riferimento | 1X2 modello | 1X2 mercato | Δ [IC 95%] | Over 2,5 modello | Over 2,5 mercato | Δ [IC 95%] |
|---|---:|---:|---|---:|---:|---|
| Media chiusura | 0,9904 | 0,9578 | +0,0327 [+0,0258, +0,0394] | 0,6794 | 0,6677 | +0,0117 [+0,0068, +0,0162] |
| Bet365 chiusura | 0,9904 | 0,9584 | +0,0321 [+0,0252, +0,0390] | 0,6794 | 0,6676 | +0,0118 [+0,0068, +0,0163] |
| Pinnacle chiusura¹ | 0,9912 | 0,9556 | +0,0357 [+0,0282, +0,0428] | 0,6805 | 0,6675 | +0,0129 [+0,0079, +0,0179] |
| Media apertura | 0,9904 | 0,9601 | +0,0303 [+0,0238, +0,0369] | 0,6794 | 0,6707 | +0,0087 [+0,0044, +0,0130] |
| Bet365 apertura | 0,9904 | 0,9603 | +0,0301 [+0,0234, +0,0367] | 0,6794 | 0,6708 | +0,0086 [+0,0042, +0,0128] |

¹ 3.567 partite 1X2 e 3.529 Over/Under con quote Pinnacle. Brier, media chiusura: 1X2 +0,0213 [+0,0166, +0,0258], Over 2,5 +0,0057 [+0,0034, +0,0078].

| Media chiusura | Δ 1X2 [IC 95%] | Δ Over 2,5 [IC 95%] |
|---|---|---|
| Bundesliga | +0,034 [+0,021, +0,047] | +0,011 [−0,000, +0,021] non dimostrato |
| La Liga | +0,038 [+0,025, +0,052] | +0,015 [+0,003, +0,025] |
| Ligue 1 | +0,030 [+0,017, +0,042] | +0,016 [+0,005, +0,027] |
| Premier League | +0,023 [+0,005, +0,039] | +0,014 [+0,005, +0,023] |
| Serie A | +0,038 [+0,022, +0,053] | +0,004 [−0,007, +0,015] non dimostrato |
| 2023/24 | +0,036 [+0,025, +0,046] | +0,013 [+0,005, +0,020] |
| 2024/25 | +0,032 [+0,020, +0,044] | +0,012 [+0,004, +0,020] |
| 2025/26 | +0,030 [+0,017, +0,043] | +0,010 [+0,001, +0,019] |

Il mercato è migliore in ogni lega e stagione sull'1X2; sull'Over 2,5 la differenza non è dimostrata solo in Bundesliga e Serie A.

**Encompassing** (media chiusura, `logit P(y) = α + βm·logit(p_mercato) + βs·logit(p_modello)`, stima su 2023/24–2025/26; fuori campione: fit sulle stagioni precedenti, valutazione su 2024/25 e 2025/26, 2.535 partite).

| Esito | βm [IC 95%] | βs [IC 95%] | Combinato − solo mercato, log loss fuori campione |
|---|---|---|---|
| 1 | 1,36 [1,17, 1,55] | −0,19 [−0,41, +0,02] non dimostrato | −0,0016 [−0,0047, +0,0016] non dimostrato |
| X | 1,23 [0,84, 1,66] | −0,33 [−0,85, +0,13] non dimostrato | +0,0005 [−0,0007, +0,0017] non dimostrato |
| 2 | 1,35 [1,16, 1,55] | −0,15 [−0,38, +0,04] non dimostrato | +0,0003 [−0,0033, +0,0039] non dimostrato |
| Over 2,5 | 1,10 [0,91, 1,34] | −0,06 [−0,32, +0,15] non dimostrato | +0,0015 [−0,0004, +0,0035] non dimostrato |

Con quote di apertura o Bet365 il risultato è lo stesso. βm > 1 indica che le probabilità del mercato senza margine proporzionale sono leggermente troppo prudenti (effetto favorito–sfavorito); non è stata provata nessuna variante su questo.

**Calibrazione per decili** ([grafico](market-benchmark-2026-12-09-calibrazione.svg)): il modello calibrato è ben tarato in media, ma discrimina meno. Le sue probabilità restano più vicine alla media, mentre il mercato separa meglio favoriti e sfavoriti.

**Dove modello e mercato divergono di oltre 5 punti** (quote di apertura): il mercato ha ragione quasi sempre.

| Esito · caso | Partite | Media modello | Media mercato | Frequenza reale | Log loss modello − mercato |
|---|---:|---:|---:|---:|---|
| 1 · modello sopra | 898 | 44,8% | 35,1% | 30,6% | +0,047 [+0,034, +0,060] |
| 1 · modello sotto | 1.105 | 43,8% | 54,3% | 55,4% | +0,039 [+0,026, +0,053] |
| X · modello sopra | 465 | 26,4% | 19,1% | 16,8% | +0,026 [+0,012, +0,041] |
| 2 · modello sopra | 878 | 37,4% | 27,8% | 26,8% | +0,035 [+0,020, +0,049] |
| 2 · modello sotto | 886 | 32,1% | 41,8% | 44,1% | +0,045 [+0,027, +0,062] |
| Over 2,5 · modello sopra | 936 | 56,0% | 47,4% | 47,9% | +0,012 [−0,001, +0,025] non dimostrato |
| Under 2,5 · modello sopra | 666 | 49,5% | 40,5% | 39,8% | +0,022 [+0,006, +0,038] |

Sono esattamente i casi in cui il sistema trova "value": la frequenza reale sta dalla parte del mercato.

**Non valutati:** il modello C (manca un replay cronologico di C sulle stesse partite) e i mercati diversi da 1X2 e Over/Under 2,5. Gli snapshot con quote reali coprono il 2026, mentre il replay di A finisce il 4/4/2026: la sovrapposizione è troppo piccola per una stima.

## Analisi 2 · Peso del modello nel blending

Log loss di `w·p_modello + (1−w)·p_mercato` per w da 0 a 1 con passo 0,02; anche in spazio logit (log-pooling) con risultati identici.

| Mercato · riferimento | w ottimo | IC 95% (bootstrap a blocchi) | w scelto sulle stagioni precedenti (2024/25, 2025/26) |
|---|---:|---|---|
| 1X2 · media apertura | 0 | [0, 0] | 0, 0 |
| 1X2 · Bet365 apertura | 0 | [0, 0] | 0, 0 |
| 1X2 · media chiusura | 0 | [0, 0] | 0, 0 |
| Over/Under 2,5 · media apertura | 0 | [0, 0,24] | 0, 0 |
| Over/Under 2,5 · Bet365 apertura | 0 | [0, 0,26] | 0, 0 |
| Over/Under 2,5 · media chiusura | 0 | [0, 0,16] | 0, 0 |

Per lega il w ottimo è 0 ovunque tranne Premier League sull'1X2 (0,12 in apertura) e Serie A sull'Over/Under (circa 0,4); sono stime su una sola lega, non correzioni da adottare.

Fuori campione (media apertura, 2024/25): log loss 1X2 0,9591 con il solo mercato, 0,9650 con w = 0,40, 0,9880 con il solo modello. Over/Under 2,5: 0,6706, 0,6718 e 0,6788. Nel 2025/26 l'ordine è lo stesso.

**Effetto sulle decisioni.** Probabilità decisionale = miscela con il consenso di apertura; prezzo = Bet365 di apertura (una quota reale); soglie EV di base del motore (1X2 3%, Over 2,8%, Under 4,5%); CLV rispetto alla media di chiusura senza margine.

| Peso del modello | Giocate | EV stimato medio | CLV medio | Rendimento a stake fisso |
|---|---:|---:|---:|---:|
| 0,85 (massimo pratico) | 5.302 | +18,0% | −4,7% | −13,8% |
| 0,65 (tipico) | 4.379 | +14,9% | −4,4% | −14,3% |
| 0,40 (minimo attuale) | 2.744 | +11,1% | −3,9% | −17,1% |
| 0,20 | 1.113 | +8,1% | −2,1% | −20,0% |
| 0 (solo mercato) | 107 | +5,1% | +4,4% | −20,4%² |

² 107 giocate: il rendimento è dominato dal caso; il CLV positivo nasce da differenze fra Bet365 e il consenso, non dal modello. Il peso effettivo in produzione dipende anche da qualità dei dati e pesi appresi (0,50 + 0,35 × qualità, ±0,18, griglia 0,40–0,84): le righe 0,40–0,85 coprono l'intervallo realistico.

Con il peso attuale il sistema sovrastima l'EV di circa 15 punti: un EV stimato del 15% corrisponde a un CLV del −4%.

## Quote Eurobet

| Fonte | Snapshot | Periodo | Mercati | Esito della verifica |
|---|---:|---|---|---|
| `eurobet_scraper`, `eurobet_scraper_bulk`, `eurobet` | 97 | 28/3–22/5/2026 | Over/Under goal, tiri, tiri in porta, corner, cartellini, falli | Scraper Eurobet, ora inattivo |
| `the_odds_api_bulk_eurobet` | 2.150 | 19/3–15/4/2026 | 1X2, Over/Under, handicap asiatico | **Non sono quote Eurobet**: i prezzi 1X2 coincidono con quelli di un altro bookmaker dello stesso snapshot (Pinnacle 730, Winamax 383, 1xBet 265, …) |
| `odds_api` | 8.602 (4 con colonna Eurobet) | 5/5–5/12/2026 | — | Eurobet assente |

- The Odds API non elenca Eurobet in nessuna regione e non ha una regione italiana. L'unico bookmaker italiano è Codere (`codere_it`, regione `eu`), presente negli snapshot da marzo a dicembre 2026. [Elenco ufficiale](https://the-odds-api.com/sports-odds-data/bookmaker-apis.html) consultato il 9/12/2026; negli snapshot salvati Eurobet non compare mai.
- Oggi non esiste una fonte automatica di quote Eurobet. I 2.150 snapshot etichettati Eurobet violano la regola di attribuzione di AGENTS.md: andrebbero esclusi o rietichettati da ogni uso come quote Eurobet. Non sono stati toccati.
- La quota minima da cercare su Eurobet, `q_min = (1 + EV_soglia) / p_decisione`, non richiede dati Eurobet. Va calcolata con la probabilità decisionale: con un modello che non batte il mercato, quella probabilità deve essere quasi tutta di mercato, altrimenti la quota minima risulta troppo bassa.

## Prossimi passi da decidere

- Limiti del blending: abbassare o togliere il minimo di 0,40 e la griglia 0,40–0,84. Le conseguenze sulle giocate sono nella tabella dell'Analisi 2.
- Rietichettare o escludere gli snapshot `the_odds_api_bulk_eurobet`.
- Mostrare la quota minima Eurobet e salvare nelle giocate sia la quota usata sia quella Eurobet, quando nota.
- Un replay cronologico di C sulle stesse partite, per ripetere l'Analisi 1 anche su C.
