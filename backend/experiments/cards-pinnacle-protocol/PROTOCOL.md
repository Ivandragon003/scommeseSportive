# Protocollo del test cartellini contro Pinnacle

Congelato il 10 dicembre 2026, **prima di vedere qualsiasi dato**: nessuna quota cartellini di Pinnacle è stata confrontata con un risultato o con una previsione del modello. L'audit di copertura del 9 dicembre ha contato solo la disponibilità delle quote. La versione vincolante è [`protocol.json`](protocol.json), sha256 `ca94541af39c5f74f7e384383f48ef3775e86b22cafa7dc27f96ac35512dd5e6`, verificato dal test `backend/test/cards-pinnacle-protocol.test.js`. Una modifica richiede una nuova versione datata del protocollo, scritta prima di guardare le partite che valuterà.

## Domanda

Il modello A dei cartellini aggiunge informazione al prezzo di Pinnacle sul totale dei booking points (gialli + 2 × rossi)?

## Dati

- **Partite:** cinque leghe, dalla prima partita successiva all'attivazione del passo separato di raccolta quote cartellini e al commit di questo protocollo.
- **Quote:** `alternate_totals_cards` di Pinnacle (regione `eu`), con due prelievi:
  - *anticipato*: il giorno prima della partita; è il prezzo della decisione;
  - *chiusura*: l'ultimo prelievo prima del calcio d'inizio, valido solo se preso entro 90 minuti dal calcio d'inizio.
- **Margine:** tolto con il metodo di Shin. Proporzionale e potenza servono solo come sensibilità, perché il segnale sul prezzo della Fase 2 dipendeva dal metodo.
- **Linee:**
  - primaria, una per partita: fra 3,5, 4,5, 5,5 e 6,5, quella con probabilità Over senza margine più vicina a 0,5 al prelievo anticipato;
  - secondarie: tutte le linee da 3,5 a 6,5 quotate su entrambi i lati, solo descrittive.
- **Modello:** il runtime A corretto in vigore alla prima partita ammessa. Si usa la probabilità calibrata salvata prima del calcio d'inizio, senza blending col mercato, e l'hash del manifest della release va nell'output. Un cambio del runtime apre una nuova versione del protocollo.
- **Controllo di significato prima delle metriche:** sulle prime 100 partite ammesse si confronta la media della linea principale di Pinnacle con i booking points e con il semplice conteggio dei cartellini. Se il conteggio descrive meglio il mercato di oltre 0,3 punti, ci si ferma e lo si riporta all'utente invece di valutare.

Sono escluse le quote sintetiche, completate dal modello o con etichetta sbagliata, le partite rinviate e quelle senza previsione salvata prima del calcio d'inizio.

## Metriche

| Metrica | Definizione |
|---|---|
| Log loss contro mercato | Differenza appaiata per partita LL(modello) − LL(Pinnacle senza margine), linea primaria, prelievo anticipato; IC 95% con bootstrap a blocchi lega × settimana ISO (10.000 repliche, seed 20261210) |
| Encompassing test | Regressione logistica dell'esito Over su logit(p mercato) e logit(p modello), errori raggruppati per lega × settimana; si verifica β modello > 0, a una coda |
| Peso ottimo w* | Miscela (1−w)·logit(p mercato) + w·logit(p modello), griglia 0–1 a passo 0,01, IC 95% con bootstrap a blocchi |
| CLV | Si gioca il lato con p modello × quota anticipata − 1 ≥ 3%, al massimo un lato per partita; CLV = quota anticipata × probabilità di chiusura (Shin) − 1; media con IC 95%, anche per lega |
| Brier | Secondaria, sulle stesse coppie |

## Numerosità e momento dell'analisi

- Almeno **1.000 partite ammesse**, di cui 600 con quota di chiusura.
- Almeno 4 leghe con 120 partite ciascuna.
- Almeno 150 giocate selezionate per il CLV.
- **Nessuna analisi intermedia** sulle metriche: prima si possono guardare solo i conteggi di ammissibilità. L'analisi è unica, alla prima Nightly dopo aver raggiunto tutti i minimi, e non si ripete sulle stesse partite.

## Criterio di successo

Servono **tutte** le condizioni:
1. encompassing: β modello > 0 con p < 0,05 a una coda;
2. l'IC 95% di w* esclude 0;
3. la miscela con peso w* migliora la log loss rispetto al solo mercato: estremo superiore dell'IC 95% < 0;
4. il miglioramento c'è in almeno 3 delle leghe che raggiungono il minimo;
5. CLV medio > 0 con IC 95% sopra zero, su almeno 150 giocate.

Se anche una sola manca, il modello non aggiunge informazione sfruttabile rispetto a Pinnacle. Il risultato va nel catalogo delle scelte scartate e il modello non si usa contro le quote dei cartellini. In caso di successo si riporta all'utente: nessuna puntata reale, nessun nuovo provider e nessun cambio di runtime partono da soli.

## Sensibilità (non decisive)

- Margine tolto con i metodi proporzionale e della potenza.
- Prezzo di chiusura al posto di quello anticipato per la log loss.
- Esito contato come gialli + rossi, se il controllo di significato è incerto.
- Partite senza i derby.
