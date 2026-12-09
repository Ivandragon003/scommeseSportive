# Copertura delle quote reali per cartellini, tiri e giocatori

Verifica in sola lettura del 9 dicembre 2026 (Fase 3, Compito 3). Domanda: le quote reali dei mercati meno efficienti si stanno accumulando abbastanza da ripetere più avanti il confronto modello–mercato della Fase 1? Script: [backend/experiments/odds-coverage](../../backend/experiments/odds-coverage/) · Riproduzione: `node backend/experiments/odds-coverage/run.cjs` (righe per partita in `artifacts/odds-coverage/`, fuori da git). Nessuna chiamata al provider, nessun credito consumato.

## Esito

- **Cartellini totali:** l'unico mercato che si accumula. 261 partite con una quota reale presa prima del calcio d'inizio, ma solo **145 utili** (quota, previsione e risultato insieme). Al ritmo di agosto–ottobre servono **13–19 mesi di campionato** per arrivare a 1.000; oggi il ritmo utile è zero perché mancano i risultati.
- **Tiri e tiri in porta del giocatore, marcatore:** raccolta ferma da inizio ottobre. 32–34 partite utili per mercato; al ritmo attuale non si arriva mai a 1.000.
- **Tiri e tiri in porta di squadra:** quasi nulla (39 e 3 partite, da vecchi snapshot). Il provider non offre un mercato tiri di squadra.
- **Quota di chiusura:** non c'è per nessuno di questi mercati. Senza un secondo prelievo vicino al calcio d'inizio il CLV non si può misurare.
- **Quasi tutte le quote cartellini sono di Pinnacle**, cioè del mercato più efficiente. Nessun bookmaker italiano offre questi mercati nei dati raccolti.

## Da dove vengono le quote

| Periodo | Dove sono salvate | Mercati |
|---|---|---|
| marzo–ottobre 2026 | `odds_snapshots`, dalle richieste dell'app | goal, cartellini, tiri e giocatori, quando qualcuno apriva la partita |
| da fine ottobre 2026 | `smart_odds_cache`, solo l'ultimo prelievo per evento | richieste `nightly_extra` del processo A/C: goal, cartellini, corner. Nessun mercato giocatore |

Dal 29 ottobre le quote reali vengono raccolte **solo dentro il processo A/C della Nightly** (`RUN_ODDS_SYNC` è fisso a `false` nel workflow). Spegnere `RESEARCH_NIGHTLY_ENABLED` fermerebbe quindi anche questa raccolta. Dal 14 novembre inoltre falliscono tutti i download del CSV football-data (`nightly_csv_attempts`: 8 tentativi su 8; l'unico riuscito è del 5 novembre), e con le fonti alternative Understat non viene più importato: da novembre mancano cartellini e tiri delle partite concluse (24 su 225) e i tabellini dei giocatori.

## Copertura per mercato

"Utili" = quota reale presa prima del calcio d'inizio + previsione del modello salvata prima del calcio d'inizio + risultato del mercato. Le quote sintetiche, completate dal modello o con etichetta Eurobet sbagliata sono escluse.

| Mercato | Partite con quota | Con previsione | Con risultato | Utili | Bookmaker principali |
|---|---:|---:|---:|---:|---|
| Cartellini totali (booking points) | 261 | 234 | 168 | **145** | Pinnacle 261, MyBookie 37 |
| Tiri giocatore | 115 | 32 | 114 | **32** | 1xBet 115 |
| Tiri in porta giocatore | 117 | 33 | 116 | **33** | 1xBet 114, William Hill 49 |
| Marcatore anytime | 64 | 34 | 64 | **34** | 1xBet 60, William Hill 56 |
| Tiri totali di squadra | 39 | 24 | 39 | **24** | 1xBet 37 |
| Tiri in porta di squadra | 3 | 0 | 3 | **0** | — |

### Cartellini totali per lega e mese (partite con quota)

| Mese | Serie A | Premier League | La Liga | Bundesliga | Ligue 1 | Totale | Utili |
|---|---:|---:|---:|---:|---:|---:|---:|
| 2026-08 | 17 | 13 | 15 | 2 | 4 | 51 | 43 |
| 2026-09 | 5 | 7 | 5 | 5 | 3 | 25 | 21 |
| 2026-10 | 18 | 20 | 17 | 18 | 8 | 81 | 67 |
| 2026-11 | 18 | 7 | 13 | 10 | 12 | 60 | 14 |
| 2026-12 (fino all'8) | 8 | 12 | 9 | 6 | 9 | 44 | 0 |

A novembre i crediti di più account sono finiti prima di fine mese, da qui il calo.

### Giocatori e squadre per mese (partite con quota · utili)

| Mercato | 2026-04 | 2026-05 | 2026-08 | 2026-09 | 2026-10 | da 2026-11 |
|---|---|---|---|---|---|---|
| Tiri giocatore | — | 35 · 0 | 53 · 28 | 27 · 4 | — | — |
| Tiri in porta giocatore | — | 35 · 0 | 53 · 28 | 27 · 4 | 2 · 1 | — |
| Marcatore anytime | — | — | 32 · 20 | 28 · 10 | 4 · 4 | — |
| Tiri di squadra | 1 · 0 | 9 · 0 | 7 · 6 | 7 · 6 | 15 · 12 | — |

A maggio esistevano quote ma non previsioni archiviate (l'archivio `predictions` parte il 21 agosto).

## Quote di chiusura

L'ultima quota presa prima del calcio d'inizio arriva in mediana circa 7 ore prima (cartellini 414 minuti, giocatori 356–406). Entro un'ora dal calcio d'inizio: 22 partite su 261 per i cartellini, 24 su 117 per i giocatori; entro 15 minuti: 5 e 13. La Nightly fa un solo prelievo per evento, e la cache tiene solo l'ultimo: **una quota di chiusura per il CLV manca**. Servirebbe un secondo prelievo programmato vicino al calcio d'inizio, oggi inesistente (il worker T−15 è dismesso).

## Tempi per arrivare a 1.000 partite utili

Riferimento: in media 175 partite al mese nelle cinque leghe (stagione 2025/26), circa 10 mesi di campionato all'anno.

| Mercato | Ritmo utile osservato | Mesi di campionato per 1.000 | Condizioni |
|---|---|---|---|
| Cartellini totali | 44/mese (agosto–ottobre), massimo 67 | **13–19** dopo le 145 attuali | risultati di nuovo importati; oggi 0/mese |
| Cartellini, copertura piena | fino a ~175/mese | **circa 5** | quota per ogni partita e risultati completi |
| Giocatori (tre mercati) | 0/mese dal ottobre; 28/mese ad agosto | mai al ritmo attuale; circa 35 al ritmo di agosto | raccolta da riaccendere e tabellini Understat da reimportare |
| Tiri di squadra | ~0 | mai | il provider non ha il mercato |

## Crediti di The Odds API

| Mese | `nightly` (1X2, handicap, totali) | `nightly_extra` (15 mercati evento) | Altro | Account usati |
|---|---:|---:|---:|---:|
| 2026-10 | 78 | 407 (33 eventi) | 24 | 1 |
| 2026-11 | 369 | 1.015 (90 eventi) | 114 | 3 |
| 2026-12 (fino all'8) | 195 | 780 (63 eventi) | 6 | 2 |

Oggi la Nightly spende circa **3 crediti per l'evento base e 11–12 per i mercati extra**, cioè 14–15 a partita: con 500 crediti al mese copre circa 35 partite. Il ritmo di novembre (circa 1.500 crediti) ha richiesto tre account da 500.

Il provider addebita ogni mercato restituito per regione. Stime per **una sola regione (eu)**, un prelievo per partita, ~175 partite al mese:

| Raccolta | Crediti/partita | Tutte e 5 le leghe | Con secondo prelievo per la chiusura | Entra in 500/mese? |
|---|---:|---:|---:|---|
| Solo `alternate_totals_cards` | ≤ 1 | ≤ 175 | ≤ 350 | **sì** |
| Tre mercati giocatore (`player_shots`, `player_shots_on_target`, `player_goal_scorer_anytime`) | ≤ 3 | ≤ 525 | ≤ 1.050 | no; con 2 leghe (~70 partite) ≤ 210, o ≤ 420 con la chiusura |
| Cartellini su 5 leghe con chiusura + giocatori su 1 lega senza chiusura | — | — | ≤ ~465 | al limite |

Le stime sono un massimo: un mercato non restituito non si paga. La lista degli eventi è gratuita.

## Cosa servirebbe (decisione dell'utente)

Nessuna di queste cose è stata accesa. In ordine di utilità:

1. **Risultati:** sistemare il download del CSV football-data (fallisce dal 14 novembre) e, per i giocatori, tornare a importare i tabellini Understat. Senza risultati nessuna quota diventa utile.
2. **Raccolta separata dalle giocate:** un passo della Nightly che chiede solo `alternate_totals_cards` (ed eventualmente i mercati giocatore per una o due leghe), indipendente da `RESEARCH_NIGHTLY_ENABLED`. Servirebbe anche a poter spegnere le giocate senza perdere le quote.
3. **Chiusura:** un secondo prelievo vicino al calcio d'inizio, solo se si vuole misurare il CLV.
