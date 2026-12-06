# Contratto dei file di valutazione

I file operativi arrivano dal registro indipendente. Ogni data è un timestamp
ISO 8601 UTC. Gli hash sono SHA-256 dei byte esatti, in esadecimale. I campi
`Ref` contengono riferimenti verificati dall'attestatore esterno. Digest
forniti dalla stessa directory non costituiscono un'attestazione indipendente.

## Finestra registrata

File con `schema: "model-a-prospective-window-v1"`.

| Campi | Contenuto |
|---|---|
| `protocolSha256`, `powerSha256` | Digest di `protocol.json` e `power.json` |
| `releaseManifestSha256` | Digest del manifest del producer dei vettori |
| `methodSourcesSha256` | Dizionario nome → digest per `admission.py`, `blend_diagnostics.py`, `design.py`, `evaluate.py` e `paired_scores.py` |
| `authorizationRef`, `registrationRef`, `cohortIsolationRef` | Prove di autorizzazione, pubblicazione indipendente della registrazione e isolamento dai campioni riservati |
| `frozenAt`, `witnessedAt` | Momenti del congelamento e della sua attestazione |
| `startsAt`, `endsBefore` | Intervallo fisso UTC, estremo destro escluso |
| `cohorts` | Array di oggetti `{competition, season}`, per ciascuna lega e per ogni stagione attraversata. La stagione cambia il 1° luglio UTC e ha forma `YYYY/YYYY` |
| `partition`, `resultSource` | `prospective-residual-v1`, `understat` |
| `requiredInputs` | Oggetto con array di identificativi di tutti i tipi di input probatorio per `goals` e `shots`, concordati con l'attestatore e fissati prima dell'apertura. Comprendono almeno `minimumInputEvidence` dal protocollo. Ogni gruppo copre l'intero insieme dei payload del tipo indicato, con manifesto e digest |

## Chiusura attestata

File con `schema: "model-a-prospective-closure-v1"`, `windowSha256`,
`witnessedAt`, `censusAuditRef` e `independentAuditRef`. Riferimenti
`census`, `outcomes` e ciascuna voce di `receipts` nel formato
`{path, sha256}`, con percorso relativo alla directory della chiusura.
L'audit certifica la copertura del censimento e verifica le evidenze
prepartita, inclusa la completezza del registro della prima cattura.
Il digest di chiusura deve arrivare all'evaluator tramite canale indipendente.

Il file del censimento è un array. Ogni riga ha `matchId`, `competition`,
`season`, `kickoffAt`, `status`. Gli stati ammessi sono `attested`,
`missing_forecast`, `missing_availability`, `quarantined`,
`kickoff_changed` e `cancelled`. Una sola riga per fixture. La partizione
viene ricalcolata. La riga `attested` aggiunge `inputId`, `inputHash`,
`packetHash` uguali all'artefatto firmato e l'oggetto `evidence` seguente.

| Campi | Contenuto |
|---|---|
| `receiptSha256`, `firstEligibleReceiptSha256` | Digest coincidenti della ricevuta rilevata e della prima ricevuta ammissibile secondo il registro |
| `prematchWitnessedAt`, `prematchWitnessRef`, `captureJournalRef` | Orario e prova dell'ancoraggio prima del kickoff, riferimento al registro della prima cattura |
| `inputCutoffAt`, `snapshotCapturedAt` | Cutoff e cattura del contenuto consumato dal forecast, precedenti alla previsione. La cattura del pacchetto di output dell'app, che può avvenire dopo l'inferenza, è una fase distinta |
| `publishedInputs` | Una riga per tipo di input probatorio, con `input`, `publicationRef`, `payloadSha256`, `firstPublishedAt`, `firstSeenAt` |
| `monthlyFitHash`, `monthlyFitCutoffAt`, `monthlyHistoryLatestAvailabilityAt`, `monthlyFitReference`, `monthlyFitExclusionsRef` | Solo per tiri disponibili. Identità e prove del fit mensile, compresa l'esclusione degli ID protetti e della coorte futura |
| `postBlendAuditRef`, `postBlendBoardIds` | Opzionali. Verifica indipendente delle board bookmaker e, per ciascuna, della catena di prezzo, cattura e blend della stessa fixture |

Le ricevute sono gli output `a-prospective-variant-comparison-v1` della
release indicata, con `releaseManifestSha256`, `recordedAt` e `fixtures`.
Per ogni riga attestata si cercano l'identità della fixture e l'identità del
pacchetto. Il vettore `goals.probabilities` espone `raw`, `isotonic` e
`platt`. `shots.probabilities` espone `raw`, `platt` e `nb`;
`shots.means` espone i punti attesi `raw` e `nb` se disponibili.
Le prove esterne conservano il significato tecnico della ricevuta originaria e
forniscono l'evidenza scientifica separata. Il solo valore `technical_only`
non costituisce prova di disponibilità.

Il file `outcomes` è un array indicizzato tramite `matchId` univoco. Ammessi
soltanto ID del censimento valutabile `FUTURE_TEST`. Ogni riga contiene
`status` fra `confirmed`, `missing`, `ambiguous` e `quarantined`.
Per `confirmed` sono obbligatori `kickoffAt`, `source: "understat"`,
`publishedAt`, `publicationRef`, `revisionCheckRef`, `homeGoals` e
`awayGoals`. `homeShots` e `awayShots` sono opzionali. Esiti o conteggi
mancanti riducono la copertura e rimangono riconoscibili nel rapporto.
