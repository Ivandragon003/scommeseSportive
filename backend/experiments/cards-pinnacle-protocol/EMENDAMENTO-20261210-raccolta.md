# Emendamento tecnico: come si raccolgono i dati del test Pinnacle

Scritto il 10 dicembre 2026, prima dell'attivazione della raccolta e senza aver visto quote o risultati. `protocol.json` non cambia: linee, metriche, numerosità e criterio di successo restano quelli congelati. Qui si fissano solo i dettagli operativi che il protocollo lasciava aperti.

| Punto | Protocollo congelato | Raccolta |
|---|---|---|
| Bookmaker | Pinnacle, regione `eu` | Parametro `bookmakers` con `pinnacle`, `sport888` e otto riserve EU. Le quote Pinnacle sono le stesse; le altre non entrano nel test |
| Prelievo anticipato | Il giorno prima della partita | Giorno di calendario Europe/Rome, dalle 18:00, con un nuovo tentativo ogni ora finché Pinnacle non pubblica i cartellini. Vale il primo riuscito |
| Chiusura | Ultimo prelievo prima del calcio d'inizio, entro 90 minuti | Un prelievo a circa 10 minuti dal calcio d'inizio, con al massimo tre tentativi, solo per le partite con prelievo anticipato |
| Previsione di A | Probabilità calibrata salvata prima del calcio d'inizio, senza blending | Calcolata subito prima di salvare il prelievo anticipato e scritta in `predictions` con `source = cards-pinnacle-v1` (linee 3,5–6,5) |
| Versione del modello | Release del runtime A corretto alla prima partita ammessa | `release-20261210-cartellini.json`; ogni riga porta l'impronta del codice. Se la build corretta non supera il preflight, la raccolta si ferma |

Le quote stanno in `odds_snapshots` con identificativo `cards-pinnacle-v1:<early|base|closing>:<evento>`. Le righe `base` (1X2 e totali) non servono al test.

**Condizione di avvio.** La raccolta parte solo dopo che una Nightly ha importato i CSV senza errori. Prima di allora le medie dei falli subiti contano come zero le partite senza statistiche e abbassano i cartellini attesi di circa il 5%: le previsioni salvate in quel periodo non rappresenterebbero il modello.
