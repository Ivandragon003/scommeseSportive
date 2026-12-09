# Segnale sul prezzo senza modello

Verifica in sola lettura del 9 dicembre 2026 (Fase 2, Punto 3). Domanda: un bookmaker "soft" paga più della probabilità giusta di Pinnacle abbastanza spesso da dare un vantaggio vero? Numeri completi: [price-edge-2026-12-09.json](price-edge-2026-12-09.json) · Script: [backend/experiments/price-edge](../../backend/experiments/price-edge/) · Riproduzione: `node backend/experiments/price-edge/run.cjs`

## Esito

**Nessun segnale robusto.** Con il margine tolto in modo proporzionale, Bet365 sembra battere la chiusura (CLV +2/+5% con soglie 1–5%). Con i metodi di Shin e della potenza, che tolgono più margine alle quote alte, il vantaggio quasi sparisce:
- sull'1X2 il CLV è zero o negativo;
- nelle stagioni 2024/25 e 2025/26 il CLV è nullo;
- restano gruppi di poche decine di giocate.

Il rendimento reale non è dimostrato in nessun caso. Per questo il Punto 4 (strategia sul prezzo) non è stato costruito: la decisione spetta all'utente. Se lo si vuole provare comunque, la soglia minima ragionevole è **m = 3%** con metodo di Shin, da considerare sperimentale.

## Metodo

- Dati: tutte le 7.082 partite delle 5 leghe nei CSV football-data salvati nel database (2022/23–2025/26), senza bisogno del modello. Letti con il token di sola lettura; le righe restano in `artifacts/`.
- Probabilità giusta: Pinnacle all'apertura senza margine. Giocata se la quota di apertura del bookmaker × probabilità giusta − 1 ≥ m.
- CLV: quota presa × probabilità Pinnacle di chiusura senza margine − 1. La chiusura è solo un riferimento.
- Quote anomale escluse: 4.793 prezzi su 130.652, con probabilità implicita a più di 3 deviazioni standard dagli altri bookmaker oppure quota fuori da 1,01–50.
- Intervalli al 95% con bootstrap a blocchi lega–settimana. Un intervallo che include lo zero è "non dimostrato".

## Bet365 (1X2 e Over/Under 2,5)

| Soglia m | Proporzionale: giocate · CLV [IC 95%] | Shin: giocate · CLV [IC 95%] | Potenza: giocate · CLV [IC 95%] |
|---|---|---|---|
| 0% | 739 · +0,5% [−0,4, +1,4] | 373 · +0,3% [−0,7, +1,3] | 339 · +0,6% [−0,3, +1,4] |
| 1% | 470 · +2,0% [+0,8, +3,2] | 190 · +1,5% [+0,0, +3,1] | 155 · +0,8% [−0,8, +2,4] |
| 2% | 321 · +2,7% [+1,1, +4,4] | 116 · +1,9% [−0,3, +4,2] | 77 · +1,2% [−1,4, +3,6] |
| 3% | 232 · +3,1% [+1,1, +5,2] | 74 · +2,1% [−0,9, +5,0] | 52 · +3,8% [+0,7, +6,7] |
| 5% | 137 · +5,2% [+2,3, +8,2] | 39 · +3,8% [−0,3, +8,0] | 21 · +9,6% [+4,5, +13,7] |

Rendimento a stake fisso: intervalli da circa ±20 a ±100 punti, mai dimostrato.

**Controlli anti-artefatto** (Bet365, m = 2%):

| Controllo | Proporzionale | Shin |
|---|---|---|
| Per stagione, CLV | 2022/23 +4,6%, 2023/24 +0,8%, 2024/25 +2,9%, 2025/26 +2,3% | +5,7%, +1,5%, −0,5%, −0,9% |
| Per mercato | 1X2 +1,6% (275); O/U 2,5 +8,9% (46) | 1X2 −0,3% (93); O/U 2,5 +11,0% (23) |
| Per fascia di quota | 3–5: +4,7%; ≥ 5: +1,9% | 3–5: +5,1%; ≥ 5: −0,6% |
| Quota delle 10 giocate migliori sul CLV totale | 49% | — |
| Togliendo una lega alla volta, CLV | da +2,1% a +3,1% | da +1,4% a +3,2% |

Il segnale apparente dipende dal metodo usato per togliere il margine e si concentra sulle quote alte. Con Shin non regge nelle ultime due stagioni.

## Altri bookmaker

| Gruppo (proporzionale → Shin), m = 2% | Giocate | CLV [IC 95%] | Rendimento [IC 95%] |
|---|---|---|---|
| Bwin, solo 1X2 | 91 → 36 | +0,3% → −2,6%, non dimostrato | non dimostrato |
| Altri soft, solo 1X2 | 1.282 → 543 | +2,8% → +1,6% [−0,1, +3,4] | −17,5% → −11,8%, non dimostrato |
| Migliore quota fra tutti (non giocabile) | 2.467 → 1.320 | +4,5% → +3,4% [+2,7, +4,1] | −6,7% → −4,6%, non dimostrato |

Scegliere ogni volta la quota migliore fra molti bookmaker batte la chiusura in modo stabile, ma non è una strategia disponibile su un solo sito. Il CLV positivo con rendimento negativo, sulle quote alte, è compatibile con la distorsione favorito–sfavorito del riferimento.

## Limiti

- Le quote di apertura dei CSV non indicano a che ora fossero disponibili, né se fossero giocabili a quel prezzo e per quale importo.
- Eurobet non è nei CSV né in The Odds API: questi risultati riguardano Bet365 e gli altri bookmaker presenti, non Eurobet. Eurobet ha margini più alti, quindi le occasioni sopra la quota minima sarebbero ancora meno.
- I bookmaker tendono a limitare i conti che battono la chiusura con costanza.
