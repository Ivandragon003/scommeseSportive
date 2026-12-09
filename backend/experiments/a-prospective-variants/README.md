# Confronto prospettico delle probabilità di A

Il runner legge un export prepartita immutabile e produce una ricevuta locale `technical_only`. Il manifest [della release corrente](release-20261210-cartellini.json) fissa le due build, il codice di applicazione, i parametri e le curve. La ricevuta include il digest del manifest, dell'export e dell'eventuale fit mensile. L'orario di registrazione è quello del calcolo effettivo.

Le note di emendamento [sul blending di mercato](EMENDAMENTO-20261209-mercato.md), [su Platt](EMENDAMENTO-20261209.md) e [dell’8 dicembre](EMENDAMENTO-20261208.md) collegano l’identità corrente alle release conservate e descrivono le condizioni per registrare una futura finestra.

## Esecuzione

Dalla directory `backend`, con Node, Python 3.10+ e NumPy/SciPy installati, preparare le build. `A_SHADOW_PYTHON` può indicare il percorso dell'interprete.

```sh
npm run build
npm run build:model-a
node experiments/a-prospective-variants/compare.cjs --input STAGE.json --features A1_MEANS.json --output COMPARISON.json
node --test experiments/a-prospective-variants/compare.test.cjs
```

`--features` è facoltativo. Il confronto gol può riuscire anche in assenza di prezzi o medie tiri. `COMPARISON.json` si pubblica con un hard link esclusivo nello stesso filesystem. Una ripetizione con le stesse sorgenti e la stessa release verifica e restituisce la prima ricevuta. Un conflitto interrompe l'esecuzione.

## Campioni e confronti

| Uscita | Confronto appaiato sulla stessa partita |
|---|---|
| `goals.probabilities` | `raw` è il vettore sportivo corretto. `isotonic` applica le curve per lega e famiglia del benchmark tramite il codice nativo. `platt` usa i coefficienti per esito stimati sulle cinque leghe aggregate. |
| `goals.operationalIsotonic` | Riproduce il profilo isotonico attivo nella partita quando il produttore ha registrato curve e vettore effettivi. Lo confronta con l'applicazione nativa prima della riconciliazione. |
| `shots.probabilities` | A0 corretto grezzo e A0 con Platt congelata contro la negativa binomiale globale A1 a media invariata sulle linee 15,5, 20,5 e 25,5. `means.raw` e `means.nb` conservano i valori attesi totali, se osservati. La scelta NB è esplorativa, successiva al test di sviluppo. |
| `postBlend` | Una riga per offerta primaria del bookmaker e per percorso di calcolo. Per ogni braccio ripete il blending nativo con peso esatto e prezzo contemporaneo. `nativeSelectionProbabilities` conserva la misura diretta per quel singolo esito. `probabilities` contiene le probabilità riconciliate del mercato completo. |

Per i gol si verificano 1X2, BTTS e soglie totali da 0,5 a 4,5. La riconciliazione originale regolarizza il simplex, i complementi e le soglie. Un controllo di fattibilità successivo cerca masse non negative sui possibili eventi congiunti punteggio–BTTS–totale. Sulla coda da cinque gol in su il controllo include tutte le combinazioni ottenibili di vincitore e BTTS. Un conflitto residuo produce astensione. Doppia chance e DNB si ricavano dai tre esiti 1X2. La DNB usa la probabilità condizionata alla partita senza pareggio. Le distribuzioni di punteggio che verificano i vincoli possono essere molteplici, quindi il runner pubblica solo queste quantità identificate. I tiri in porta restano fuori dai candidati.

Per il post-blend servono un passaggio bookmaker verificato, tutti gli esiti di quel mercato dallo stesso aggiornamento, quota reale pre-match e prova diretta di peso, input e output del motore. La freschezza si misura quando il motore riceve la quota. La scadenza per produrre e pubblicare un nuovo confronto è il kickoff. La ricevuta conserva il percorso del calcolo e la probabilità operativa osservata. Correzioni secondarie di mercato che cambiano la probabilità richiedono un operatore riproducibile, altrimenti il runner si astiene. Ogni confronto riconciliato usa normalizzazione 1X2, media delle coppie complementari e PAVA sulle sole soglie interamente quotate. Il controllo finale richiede la compatibilità con eventi congiunti dello stesso bookmaker e tabellone. Le offerte con sole prove aggregate o senza quota complementare verificata non entrano nel confronto appaiato.

## Origine dei parametri

La calibrazione gol usa 1.427 gare ammesse e un cutoff esclusivo al 1º luglio 2024. Dal bundle di ricerca sono state estratte solo le curve isotoniche per lega, i coefficienti per i controlli tiri e i parametri globali NB. I digest delle sorgenti originali sono conservati nel manifest. Il bundle Platt e il suo applicatore hanno gli stessi byte della ricerca. Le ricevute possono contenere dati osservati a livello di partita e devono seguire lo stesso percorso privato dell'input. Il repository conserva solo parametri, codice e test sintetici.

Il controllo facoltativo sull'archivio privato verifica hash, base di fit e corrispondenza numerica sulle gare di sviluppo già consultate. Emette soltanto totali e scarti numerici.

```sh
node experiments/a-prospective-variants/verify-archive.cjs
```

Le 2.535 partite controllate riproducono l'isotonica nativa originaria e i tre vettori gol riconciliati entro tolleranza 1e-12. Quattro dei cinque casi storici usati per la parità del produttore tiri dispongono delle tre linee grezze A0 richieste. Quattro confronti appaiati riproducono i valori registrati, mentre il quinto riporta l'assenza del controllo. Questa verifica riguarda l'applicazione tecnica delle ricette. La valutazione confermativa richiede osservazioni prepartita con disponibilità indipendente e un collegamento agli esiti secondo il protocollo preregistrato.
