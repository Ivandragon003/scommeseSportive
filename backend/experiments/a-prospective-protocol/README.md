# Validazione prospettica del Model A

Il protocollo statistico è congelato per due confronti separati. La finestra è
ancora da autorizzare e registrare. Variabilità, numerosità e script sono stati
verificati su materiale di sviluppo già consultato e con fixture sintetiche.
La disponibilità prepartita dei dati dovrà essere dimostrata nella futura
raccolta.

| Confronto | Differenza primaria, candidato meno controllo | Margine utile |
|---|---|---:|
| Calibrazione goal Platt pooled per esito contro isotonica nativa congelata sulla stessa baseline A0 corretta | Media appaiata per partita di sei log loss equiponderate. Una categoriale 1X2, quattro O/U da 1,5 a 4,5 e una BTTS | −0,003 |
| Tiri totali A1 negativa binomiale globale con identità contro A0 corretto con Platt congelata | Media appaiata per partita delle tre log loss binarie alle linee 15,5, 20,5 e 25,5 | −0,006 |

Il confronto tiri rimane un'ipotesi scelta dopo il test interno. Le probabilità
grezze di A0 sono un riferimento descrittivo per entrambi i confronti. L'isotonica
goal usa la stessa ricetta e curve di controllo della verifica storica. Un
eventuale profilo isotonico in esecuzione è una misura separata. Il disegno
mantiene la correzione di scala HA sullo stesso input per entrambi i bracci.
La log loss usa probabilità limitate a una distanza di almeno 10⁻⁸ dagli estremi
per evitare infiniti numerici. Il Brier conserva le probabilità originali.
Ognuna delle linee O/U e BTTS è contata una volta. Per il Brier 1X2 si sommano
le tre componenti della distribuzione.

## Numerosità e utilità pratica

I margini assoluti sono assunzioni esplicite del disegno. Una riduzione di 0,003
o 0,006 nats per termine medio equivale a circa 0,3% o 0,6% di aumento nella
media geometrica della probabilità attribuita all'esito osservato, rispettando
i pesi del punteggio. Il margine più alto sui tiri richiede un beneficio più
ampio per il candidato esplorativo con un secondo produttore mensile. I margini
sono indipendenti dalle differenze osservate nel replay.

| Ipotesi | Sviluppo appaiato | Deviazione standard per match dopo clustering | Minimo prima di valutare | Coppie stimate per dimostrare il margine |
|---|---:|---:|---:|---:|
| Goal | 2.535 | 0,0574 contro isotonica e 0,0587 contro grezzo | 1.500 | 5.700 |
| Tiri | 2.379 | 0,1407 | 2.100 | 8.200 |

La proiezione usa solo i file di sviluppo congelati in `protocol.json` e
l'equivalente deviazione standard per match calcolata sui residui appaiati
aggregati in blocchi di 14 giorni UTC che iniziano il lunedì. Tutte le leghe e
tutti i mercati della partita restano nello stesso blocco. Si usa il massimo fra
varianza individuale e varianza a blocchi, con una maggiorazione del 25% sulla
deviazione standard. Goal include come sensibilità la varianza contro il grezzo.
Le stime assumono varianza stazionaria e approssimazione normale. Con l'effetto
vero ipotizzato pari al doppio del margine e potenza obiettivo 80%, si ricavano
due stime distinte. La prima riguarda il rilevamento di un beneficio sopra zero.
La seconda riguarda la dimostrazione di un beneficio superiore al margine.
`power.json` espone entrambe e varia l'effetto ipotizzato da uno a tre margini.

La partizione del progetto ammette in media un quinto delle nuove fixture. In
uno scenario di 1.752 partite per stagione a cinque leghe e copertura appaiata
dell'80%, si attendono circa 280 coppie per stagione. Il minimo di valutazione
corrisponde a circa 6 stagioni intere per goal e 8 per tiri. Alle stesse condizioni
servirebbero circa 21 e 30 stagioni per l'obiettivo di potenza oltre il margine,
se l'effetto vero fosse due volte il margine. Un orizzonte breve comporta una
decisione probabilmente inconclusiva per effetti così piccoli. Disponibilità
delle feature, ricevute verificabili, classi rare e stabilità del sistema possono
allungare il calendario. L'ampiezza dell'intervallo osservato decide la
conclusione scientifica quando esiste un campione ammissibile.

## Ammissione, segregazione e chiusura

1. Il proprietario autorizza una singola finestra con inizio/fine e stagioni
   fissati prima di qualsivoglia osservazione, con un registro esterno che
   attesti i digest e il momento della registrazione. Il registro deve
   distinguere la nuova coorte da ogni campione già consultato, protetto o
   riservato ad altri pilot. L'assegnazione deterministica
   `prospective-residual-v1` usa il match ID e ammette solo nuove fixture
   `FUTURE_TEST` con kickoff nella finestra. Si escludono gli ID dell'holdout
   originario, della quarantena storica e delle altre esclusioni di qualità
   già congelate. Il nuovo hash di partizione da solo non dà accesso a un
   holdout preesistente. I file sviluppo di questo protocollo non alimentano
   l'evaluator finale.
2. Il registro indipendente conserva il primo output ammesso emesso nelle
   24 ore prima del kickoff. Blocca match ID, kickoff, input ID, hash input e
   hash pacchetto, identità della release e momento della cattura. Attesta i
   payload e la prima pubblicazione osservata di tutti gli input usati.
   Prima pubblicazione ≤ prima osservazione ≤ cutoff ≤ cattura ≤ emissione
   ≤ completamento ricevuta ≤ attestazione pre-match < kickoff. Le ricevute
   v1 sono tecniche e possono trasportare i vettori che un registro
   indipendente ha attestato. Una data locale, un valore dichiarato di
   `inputAvailableThrough` e una coppia di hash autocertificata lasciano la
   ricevuta senza evidenza indipendente.
3. I tiri richiedono anche l'hash del fit A1 mensile, il cutoff al primo
   giorno UTC del mese target e evidenza che storici utilizzati e relativi
   esiti fossero disponibili prima del cutoff. Il fit non può consumare ID
   protetti o fixture della nuova coorte `FUTURE_TEST`. L'attestazione
   esterna copre l'appartenenza e l'integrità dei dati del fit. La probabilità
   di una linea non viene invertita per ricostruire una media.
4. Il censimento include tutte le fixture ammissibili alla partizione, con
   mancanze, indisponibilità, rinvii, cancellazioni e quarantene correnti nel
   denominatore di copertura. Si conserva la fixture canonica con nuovo
   kickoff già noto quando la previsione è emessa. Un cambio scoperto dopo
   cattura invalida la coppia e resta visibile. La data di chiusura non si
   modifica secondo il rendimento o la copertura osservata. Si attestano i
   digest di registro e ricevute prima del join con il file Understat di
   liquidazione. Gli esiti devono riferirsi alla stessa fixture e kickoff,
   con esito conclusivo pubblicato dopo il kickoff, entro 14 giorni
   dall'estremo finale. Una rettifica verificata prima della chiusura può
   entrare con la relativa evidenza, una rettifica ambigua rende la fixture
   non valutabile. Eventuali correzioni successive si registrano a parte.
5. Si richiede la copertura minima di `protocol.json`, prima con le coppie
   previste e poi con quelle liquidate. Servono almeno 80% del censimento in
   coppia, 65% per ogni lega-stagione, 100 coppie per lega, 35 per ciascuna
   lega-stagione, tutte le cinque leghe, almeno due stagioni e 45 blocchi
   distinti. Nessun blocco può superare l'8% delle coppie. Per ogni esito
   primario servono almeno 30 positivi e negativi globali, almeno 5 per lega
   e 8 per stagione. Alla chiusura sotto soglia si restituisce la copertura
   e l'esito inconclusivo, senza leggere lo score primario.

## Decisione una tantum

Le 19.999 repliche bootstrap ricampionano blocchi appaiati interi e il rapporto
somma delle perdite/numero di partite mantiene il peso per fixture. Intervalli
primari bilaterali al 97,5% per ciascuno dei due confronti, con Bonferroni al
95% familiare. La superiorità statistica richiede estremo superiore sotto zero.
La soglia scientifica per discutere un cambio richiede estremo superiore
strettamente sotto il margine negativo e tutti i controlli di stabilità. Il
segno deve essere favorevole in almeno quattro leghe e in tutte le stagioni.
Peggioramenti massimi in log loss di 0,010 in una lega e 0,015 su un mercato,
aumento massimo del Brier macro di 0,001, bias assoluto entro 0,04 e
deterioramento assoluto massimo di 0,015. I riepiloghi per lega, stagione e
mercato, i decili di calibrazione e i controlli contro il grezzo sono descrittivi.
MAE e RMSE tiri usano soltanto le medie predittive dei due modelli sulla stessa
partita, con copertura esplicita e intervalli appaiati.

La valutazione dopo il blending usa esclusivamente le board autentiche
attestate in modo indipendente. Catena della stessa quota, bookmaker, aggiornamento
provider e contesto nativo di blend verificati dal producer. Il diagnostico
seleziona prima l'aggiornamento più recente, poi la cattura più recente e infine
gli ID della quota in ordine stabile, per fixture ed esito. Su questo stesso
supporto calcola le log loss binarie, Brier e bias prima e dopo il blending,
con i vettori post-blend riconciliati e le probabilità native per selezione
riportati separatamente.
Anche i tre esiti 1X2 sono valutati singolarmente in questo diagnostico. La
decisione primaria usa tutte le previsioni sportive ammesse, incluse quelle
senza quota. Nessuna decisione sul ranking, ROI, CLV, stake o attivazione
discende automaticamente dalla valutazione.

## Esecuzione offline

```powershell
python -B backend/experiments/a-prospective-protocol/evaluate.py
python -B backend/experiments/a-prospective-protocol/design.py
python -B -m unittest discover -v -s backend/experiments/a-prospective-protocol
node --test backend/experiments/a-prospective-protocol/blend-integration.test.cjs
```

Il primo comando restituisce lo stato del disegno senza aprire alcun esito.
Il secondo riproduce le sole proiezioni di numerosità già congelate. Richiede
NumPy e SciPy per gli stessi artefatti retrospettivi. L'evaluator richiede NumPy.
Nei checkout pubblici il test di riproduzione della potenza richiede i file
privati. I test delle esclusioni usano le policy pubbliche e una policy qualità
sintetica, con verifica dei digest. L'ammissione effettiva richiede la policy
qualità privata congelata. I digest dei sorgenti e delle policy sotto
`backend/src/research/` usano fine riga LF. Gli artefatti privati mantengono
i digest dei byte originali.
Il test Node usa il producer effettivo con quote, snapshot e registri sintetici
e richiede la build del backend. Verifica sia la verifica del blend nativo sia
la lettura del vettore riconciliato.
L'eventuale run una tantum dopo la chiusura richiede gli hash verificati dal
registro esterno, acquisiti da un canale indipendente dai file valutati.

```powershell
python -B backend/experiments/a-prospective-protocol/evaluate.py `
  --window WINDOW.json --window-sha256 WITNESSED_WINDOW_SHA256 `
  --release backend/experiments/a-prospective-variants/release-20261210-cartellini.json `
  --closure CLOSURE.json --closure-sha256 WITNESSED_CLOSURE_SHA256
```

Il contratto JSON è documentato in [FORMATO.md](FORMATO.md). I digest attestano
i byte. L'evaluator confronta i digest e controlla la semantica dei campi, mentre
la verifica della fonte, dei riferimenti e della completezza del registro
compete all'attestazione indipendente. In questo checkout nessuna coorte futura,
nessun esito e nessuna autenticità di prima disponibilità sono già certificati.
