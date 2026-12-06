# Feature mensili A1 per lo shadow Nightly

Il produttore calcola le medie A1 per tiri e tiri in porta dei due team associati allo snapshot pre-match. Il fit usa lo storico ammesso disponibile strettamente prima del primo giorno UTC del mese del calcio d'inizio. La ricevuta collega ogni riga allo snapshot immutabile, alla configurazione del fit, al cutoff e ai digest del prefisso di training. Il produttore controlla che la partita sia ancora futura prima di emettere la ricevuta.

## Checkpoint e storico recente

`frozen-checkpoint.json` contiene pesi e somme aggregate ancorate a un istante preciso, per lega, famiglia e squadra, oltre ai conteggi dei campioni. A ogni cutoff mensile i pesi del checkpoint decadono con emivita di 180 giorni. Il produttore aggiunge le osservazioni recenti e applica lo stesso shrinkage e la stessa ripartizione per campo del fit sullo storico completo. La distribuzione con il checkpoint include digest delle identità per riconciliazione e guardie di ammissione. L'archivio di partite usato per costruirlo resta privato.

Per lo storico recente il produttore legge da Turso le osservazioni finali Understat e le osservazioni immutabili dei conteggi da football-data.co.uk. Le prove devono concordare su identità, risultato, date e conteggi. La loro registrazione deve precedere il cutoff. Le esclusioni storiche, la quarantena e la partizione protetta valgono anche per il prefisso recente. I valori sconosciuti rimangono mancanti.

Il produttore si astiene quando il prefisso recente contiene partite idonee prive di prove sufficienti (`immutable_recent_prefix_incomplete`), quando manca un'estensione ammessa oltre il checkpoint o quando il campione della lega o delle squadre è insufficiente. La ricevuta riporta i conteggi e le ragioni anche con zero feature. Tutte le ricevute sono `technical_only`. L'attestazione indipendente della prima pubblicazione resta un requisito distinto per l'analisi prospettica rigorosa.

## Uso

Dalla radice del repository, con le dipendenze Node del backend installate e Python 3.12 disponibile:

```sh
python -m pip install -r backend/experiments/a-count-inputs/requirements.txt
node backend/experiments/a-count-inputs/produce.cjs --stage-input <stage.json> --out <nuova-ricevuta.json>
```

Le variabili `TURSO_DATABASE_URL` e `TURSO_WATCHDOG_READONLY_TOKEN` devono essere già nell'ambiente. Il produttore esegue soltanto SELECT, non chiama i fornitori esterni e crea la ricevuta senza sovrascrivere file esistenti. `A_SHADOW_PYTHON` permette di indicare l'interprete. Con `--archive-dir <cartella-privata>` si può usare l'archivio verificato al posto del checkpoint per un confronto locale sullo stesso stage.

## Verifica e ricostruzione

```sh
node --test backend/experiments/a-count-inputs/producer.test.cjs
node backend/experiments/a-count-inputs/build-checkpoint.cjs <cartella-privata> <nuovo-checkpoint.json>
```

La suite verifica il percorso con checkpoint e il rifiuto dei prefissi incompleti con sorgenti di test. Se l'archivio privato e i riferimenti storici locali sono disponibili, verifica anche la parità numerica con il fit sullo storico completo. La ricostruzione produce un nuovo file per il confronto con il digest congelato prima di qualsiasi sostituzione del checkpoint.
