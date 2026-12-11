# Modello A operativo

Questa guida descrive il percorso di `PredictionService`. I valori predefiniti sono distinti da variabili d'ambiente, parametri salvati e dati effettivamente caricati. Non attesta disponibilità o prestazioni di un deploy.

## Identità e confini

A produce l'analisi dell'app, le opportunità squadra, un consiglio principale e la percentuale di puntata. Il pacchetto canonico è identificato come `APP-A-…`, con hash distinti di codice, configurazione e stato.

Il [nucleo research](../../backend/src/research/ForecastCore.ts) usa import statici dei componenti matematici correnti di A e il protocollo cronologico `current-a-statistical-asof-v2`. La baseline C `A-9227e65a047783bd` ricostruisce il fit e il contesto disponibili nel passato: non rappresenta ogni configurazione, dato, stato o calibrazione di `PredictionService`. Le sue metriche non devono essere attribuite all’intero percorso operativo.

La Nightly considera le opportunità A senza restringerne il catalogo a quello di C. Le procedure candidate di C non sostituiscono matematica o ranking A. La policy `funded-dynamic-stake-v1` usa la percentuale dinamica suggerita da A per assegnare importi in euro dal suo portafoglio; non cambia parametri o probabilità del modello.

Fonti: [PredictionService](../../backend/src/services/PredictionService.ts), [pacchetto canonico](../../backend/src/services/CanonicalBetRecommendation.ts), [esecuzione A/C](../../backend/src/research/ResearchRecommendationRuntime.ts).

## Dati, fit e contesto

Understat è la fonte primaria. `football-data.co.uk` integra campi mancanti senza sostituire quelli Understat già presenti. Copertura statistica e disponibilità arbitrale non sono uniformi fra campionati e stagioni.

L'import rifiuta risposte Understat malformate, comprese pagine HTML di manutenzione con HTTP 200: non equivalgono a una stagione vuota. Il controllo pubblico delle cinque leghe è descritto nella [guida Nightly](../github-actions-nightly-sync.md#indisponibilità-understat-e-controllo-del-calendario); durante un disservizio la copertura del DB non dimostra un calendario aggiornato alla fonte.

`PredictionContextBuilder` prepara medie, copertura, forma, avversario e contesto disponibile: riposo, calendario, disciplina, arbitro e, se abilitati, dati sui giocatori. I prior per neopromosse gestiscono passaggi fra competizioni. L'assenza di un dato non equivale a un valore osservato pari a zero.

### Forma recente nel 1X2

Per il solo 1X2, APP-A usa i punti ottenuti da ogni squadra nelle ultime
cinque gare concluse dello stesso campionato e della stessa stagione, in casa
o in trasferta. L'indice è punti divisi per 15. Servono cinque risultati validi
per **entrambe** le squadre. Si escludono la gara da prevedere e quelle il cui
risultato non è ancora disponibile al cutoff, usando il ritardo storico
convenzionale di due ore dal kickoff e il minore tra istante di previsione e
calcio d'inizio. In caso di rinvio conta il calendario effettivamente giocato.
Con dati insufficienti si usa il percorso standard.

La formula di contesto esistente ricalcola la matrice Dixon–Coles per i tre
esiti 1, X e 2. Poi si applica l'ensemble consueto. Doppia chance, draw no bet,
handicap, totali e gli altri mercati sono derivati dalle probabilità standard.
La costruzione cronologica delle curve di calibrazione di APP-A usa la
stessa regola. Il backtest integrato mantiene il motore statistico
condiviso e non include questa correzione operativa. Il nuovo codice
cambia l'identità APP-A e la chiave della cache.
Per gli ambienti che leggono la cache in modalità rigorosa serve preparare
i nuovi profili con la [procedura operativa di calibrazione](../github-actions-nightly-sync.md#calibrazione-arresto-e-rollback).

La scelta delle cinque gare deriva dal confronto appaiato 1X2 su cinque leghe
e 7.582 partite dal 2022/23 al tratto disponibile del 2026/27. Sul calendario
completo la log loss è 1,00491 senza la correzione, 1,00321 con cinque gare
e 1,00322 con sei. Il Brier è rispettivamente 0,59870, 0,59751 e 0,59753.
La finestra a cinque è disponibile in 6.372 partite, quella a sei in 6.131.
Il replay usa risultati Football-Data, refit cronologico e calibrazione
sperimentale su stagioni precedenti. Gli xG storici, le curve operative e
le quote contemporanee alla decisione non sono ricostruiti. La prova misura
la qualità probabilistica e lascia aperta la verifica delle giocate reali.

Per tiri/SOT e gialli/rossi i campioni sono distinti per campo, con copertura casa/trasferta dove consumata. Medie, ultime 5–10, props e replay escludono gli assenti dai propri denominatori e conservano gli zeri veri. I prior non contano come osservazioni; le soglie esistenti sono applicate a ciascuna famiglia, incluse le distribuzioni API. Formule, pesi e coefficienti restano quelli esistenti; cambiano gli input correttamente osservati e dunque l'identità APP-A. I profili legacy non certificano copertura ricostruita. Contratto completo e limiti: [osservazioni](../data-observation-contract.md).

I profili `identityOnly` senza evidenza di titolarità non entrano nell'XI presunto dei tiri giocatore. Con uno stato starter esplicito e temporalmente valido mantengono il prior di ruolo, a campione zero; le props richiedono comunque le osservazioni previste. Questo filtro corregge i dati ammessi al modello, senza modificare le formule, e cambia nuovamente l'identità del codice operativo: una precedente bozza con un hash diverso non identifica questa versione.

Il fit per competizione usa partite concluse e salva i parametri Dixon-Coles e Poisson-xG. La previsione li carica e li riusa; non esegue il fit completo a ogni apertura. Parametri mancanti possono condurre a valori di base; un partner Poisson incompatibile non entra nel blend. Ricevere una previsione non prova che fit o copertura siano adeguati per quella partita.

Il contesto non assegna il bonus xG ai valori nulli/vuoti o invalidi e conserva
lo zero autentico. I SOT richiedono i campioni esistenti sia dei tiri totali sia
dei SOT anche nei replay e negli input di calibrazione. Sono correzioni
dell'ammissibilità dei dati, senza nuovi coefficienti o fit operativi; cambiano
l'identità del codice A, non i golden numerici con dati completi. La raccolta
alternativa descritta nella [guida fonti](../data-sources.md) non promuove un
calendario o xG di provenienza non verificata a input già validati.

Fonti: [contesto](../../backend/src/services/PredictionContextBuilder.ts), [supplemento](../../backend/src/services/FootballDataService.ts), [neopromosse](../../backend/src/services/PromotedTeamPriorService.ts).

## Calcolo delle probabilità

La composizione statistica passa da
[`SharedForecastCalculator`](../../backend/src/services/SharedForecastCalculator.ts),
usato anche dall'adattatore C, dal backtest e dalla calibrazione storica.
Dixon-Coles restituisce insieme probabilità e matrice contestuale da un solo
calcolo; Poisson-xG usa una griglia comune per matrice e probabilità. La vecchia
API `computeFullProbabilities` resta un wrapper compatibile. Fit, contesto,
calibrazione operativa e selezione restano responsabilità dei rispettivi servizi.

Dixon-Coles stima attacco, difesa e vantaggio di casa, con pesi temporali, contributo xG e correzione dei punteggi bassi. Dalla distribuzione dei gol ricava 1X2, over/under, BTTS e handicap. Il partner Poisson-xG fornisce una seconda stima; l'ensemble combina i mercati gol compatibili prima della calibrazione.

Tiri, tiri in porta e cartellini hanno modelli statistici dedicati e controlli di campione. Non sono una semplice conversione della probabilità 1X2. Per i cartellini totali il valore confrontabile con il mercato è gialli + 2 × rossi, distinto dal numero di soli gialli.

La calibrazione usa replay cronologici e curve isotoniche, cioè correzioni monotone fra probabilità e frequenze osservate. I profili per famiglia richiedono campione sufficiente; esistono fallback e cache con controlli di compatibilità. Campione scarso o sconosciuto può ridurre la confidenza, senza implicare da solo un veto universale su tutte le giocate.

Nel runtime A corretto (`npm run build:model-a`, attivo con `MODEL_A_HOME_ADVANTAGE_FIX_ENABLED`) i quindici esiti goal (1X2, Over/Under 0,5–4,5, BTTS) usano invece la ricetta Platt congelata per esito, stimata sulle cinque leghe insieme, con proiezione di coerenza; doppia chance e DNB derivano dall'1X2 calibrato. Gli altri mercati restano isotonici e il runtime precedente non cambia. Su 3.962 partite valutate con fit su stagioni diverse la log loss macro migliora di −0,0035 [−0,0053, −0,0017] rispetto all'isotonica, 5 leghe su 5. [Implementazione](../../backend/model-a-runtime/services/ModelAGoalPlatt.ts) · [Emendamento ed evidenza](../../backend/experiments/a-prospective-variants/EMENDAMENTO-20261209.md)

Nel runtime A corretto le linee dei cartellini totali (booking points) usano anche la correzione P3* congelata: livello per lega e intensità della partita (divario 1X2 dell'ensemble grezzo e derby da lista fissa). Su 3.839 partite la log loss migliora del 2,17%, 5 leghe su 5, e la sottostima media passa da −6,1% a +1,1%. [Implementazione](../../backend/model-a-runtime/services/ModelACardsIntensity.ts) · [Emendamento](../../backend/experiments/a-prospective-variants/EMENDAMENTO-20261210-cartellini.md)

Sempre e solo nel runtime A corretto la doppia chance è giocabile: i tre esiti si sovrappongono, quindi il margine si toglie su una somma equa di 2. [Patch](../../backend/model-a-runtime/patches/60-double-chance.patch)

Nella stessa build corretta il blending con il mercato parte dal mercato: il modello pesa `marketBlending.marketFirstModelWeight` (default 0,05), il peso appreso può spostarlo di ±0,18 entro 0–1, e senza quote complementari complete l'opportunità non si qualifica. Il [confronto con il mercato](../performance/market-benchmark-2026-12-09.md) ha trovato un peso ottimo del modello pari a 0 e nessuna informazione aggiunta alle quote. L'analisi sportiva del modello resta un'analisi, non un vantaggio sul prezzo. [Emendamento](../../backend/experiments/a-prospective-variants/EMENDAMENTO-20261209-mercato.md)

La Nightly costruisce il servizio con `allowCalibrationRebuild:false`: rilegge
la coorte e le quote storiche, richiede un profilo persistito con chiave esatta
e su MISS/errore si astiene per A, senza rifare fit/calibrazione implicitamente.
Il default del servizio nelle altre chiamate è invariato. La chiave include
tutto il JS compilato, configurazione, righe complete ordinate e quote selezionate;
anche un cambiamento tecnico esterno alle formule può invalidarla. `params_json`
live è verificato separatamente e non è direttamente parte della chiave del
calibratore. Checksum valido non implica compatibilità. Il preflight emette
componenti/versioni senza ricalibrare; il comando operativo separato richiede
schema già esistente, backup verificato e autorizzazione esplicita.

Il motore confronta probabilità calibrate e quote reali, rimuove il margine dai gruppi bookmaker completi e applica il blending con il mercato dove previsto. Questo passaggio è distinto dall'ensemble fra Dixon-Coles e Poisson-xG. Soglie, controlli di fragilità, qualità dei dati e tuning possono incidere sulla decisione. Le learning review sono interne e non dimostrano un miglioramento automatico.

Le formule complete appartengono al [formulario](../FORMULARIO-sistema-scommesse.md). Fonti del meccanismo: [Dixon-Coles](../../backend/src/models/core/DixonColesModel.ts), [Poisson-xG](../../backend/src/models/core/PoissonXgModel.ts), [ensemble](../../backend/src/services/ProbabilityEnsembleService.ts), [modelli statistici](../../backend/src/models/markets/SpecializedModels.ts), [value](../../backend/src/models/value/ValueBettingEngine.ts), [analisi calibrata](../../backend/src/models/value/EnhancedMarketAnalysis.ts), [configurazione](../../backend/src/config/PredictionEngineConfig.ts).

## Mercati e consiglio canonico

Il catalogo squadra comprende 1X2, doppia chance, draw no bet, goal/over-under, BTTS, handicap e, con dati sufficienti e quote ammesse, tiri, tiri in porta e cartellini totali. Una probabilità calcolabile non garantisce un prezzo bookmaker reale per mercato e linea richiesti.

Corner e falli restano esclusi dalle giocate. Il risultato esatto serve alle probabilità e alle analisi interne: non si richiede il mercato bookmaker `correct_score`. Le player props sono un percorso distinto, con dati abilitati, campione sufficiente e matching non ambiguo per giocatore, mercato e linea. Nei default forniti giocatori e disponibilità sono in pausa.

Il consiglio consumato dall'app e dalla Nightly è `canonicalRecommendation`. Il picker scarta player props, opportunità speculative e quote sintetiche, dà precedenza a HIGH/MEDIUM e ammette LOW solo con i requisiti positivi previsti. Può astenersi. Il suo ordinamento non coincide necessariamente con il distinto punteggio interno di `selectBestSingleMatchBet`.

Lo stake suggerito da A deriva dai controlli Kelly/rischio esistenti, con probabilità, quota e incertezza, e non modifica le probabilità. La Nightly considera tutte le opportunità già qualificate e applica tale percentuale al patrimonio A, disponibile più impegnato, all'inizio del gruppo registrato nella transazione. Non usa la mappa fissa LOW/MEDIUM/HIGH e non applica top N, un massimo per partita o un tetto cumulativo del 5%; il saldo disponibile deve coprire ogni importo completo. Quando non basta, la priorità resta HIGH, MEDIUM, LOW, poi EV decrescente e chiave. Una percentuale mancante o invalida non finanzia una giocata. Kickoff, quota reale fresca, EV, prudenza e duplicati restano controllati. Formule predittive, calibrazioni e protocollo scientifico non cambiano. Storico e importi manuali sono preservati; annullamenti e rimborsi delle precedenti giocate fisse hanno evidenze proprie. Vedere la [guida operativa](../operations/README.md).

La strategia `A-prezzo` usa il portafoglio A ma non le probabilità di A: l'esito e il prezzo di riferimento vengono da Pinnacle senza margine, perché nel replay 2023/24–2025/26 scegliere l'esito con A non ha aggiunto nulla rispetto a Pinnacle. Regole e limiti nel [protocollo](../../backend/experiments/a-price/PROTOCOLLO.md) e nella [guida operativa](../operations/README.md#a-prezzo).

Un prezzo sintetico o completato dal modello non è un prezzo bookmaker e non rende eseguibile un consiglio. Senza quota reale si può mostrare analisi sportiva, ma non presentare un vantaggio contro un prezzo che il bookmaker non ha espresso.

Fonti: [picker](../../backend/src/services/CanonicalBetRecommendation.ts), [player props](../../backend/src/services/playerProps.ts), [campioni](../../backend/src/config/predictionConfig.ts), [azioni manuali](../../backend/src/services/ManualModelBetService.ts).

## Trasporto, archivio e verifica

Il dettaglio usa un job temporaneo che invoca lo stesso servizio A. Polling, scadenza o annullamento della schermata non definiscono un altro algoritmo; interrompere il recupero non annulla necessariamente il calcolo già partito. I consigli archiviati conservano la loro identità e non vengono riscritti come nuove decisioni Nightly da una consultazione successiva.

L'analisi iniziale legge quote in cache. La scheda Giocate può avviare una richiesta dedicata di quote reali; calcolare un consiglio e acquisire prezzi non registrano automaticamente una puntata. [Architettura](../SYSTEM-DESIGN.md) e [Nightly](../github-actions-nightly-sync.md) descrivono questi flussi.

Per verificare A si controllano sorgenti, configurazione, parametri e dati della specifica esecuzione, pacchetto canonico e regressioni del servizio. Le metriche research, un test unitario o una risposta HTTP non certificano profitto o superiorità predittiva dell'A operativo.


## Ordine degli stadi e validazione Over 2,5

La Fase 4 dispone di recorder e collector indipendente, entrambi spenti per default. Il collector invoca A senza quote nella finestra T−24h/T−60min, entro scope e manifest fissati, con un solo tentativo per protocollo/partita/kickoff e conferma nel database. Gli snapshot degli input attuali restano `technical_only`, con `rigorousEligible=false` e disponibilità temporale completa non dimostrata: l'export tecnico è distinto da quello rigoroso. Refresh degli esiti e monitor sono opt-in; un monitor tecnico verde non certifica validità scientifica. Preparazione locale, raccolta attiva e validazione restano distinte: stato, prove e limiti nel [passaggio di consegne](MODEL-A-FASE-4-HANDOFF.md), metodo e contratti nel [protocollo prospettico](MODEL-A-VALIDAZIONE-PROSPETTICA.md). Nessuna attivazione o nuova variante A/C è implicita.

Il calendario research può essere acquisito separatamente da football-data.org, soltanto con opt-in, chiave gratuita distinta, mapping revisionato verso gli ID Understat già presenti e policy fissata nel manifest. Non sostituisce gli xG, le statistiche o gli esiti Understat e non aggiorna `matches`. Calendari incompleti, obsoleti o con identità ambigue producono copertura non verificabile, senza fallback silenzioso; le leghe valide possono proseguire con un avviso persistente. Solo kickoff confermati `TIMED` entrano nella finestra di raccolta. Configurazione e limiti del provider sono nel protocollo.

Il valutatore separato `backend/scripts/model-a-prospective-evaluate.js` legge il dataset a cutoff esplicito, distingue modalità rigorosa e tecnica e produce Brier, Log Loss, decili e intervalli per blocchi campionato/settimana. Non modifica dati, curve o modelli e non conclude automaticamente la validazione. Gli stadi non osservabili non vengono ricostruiti: la coppia contestuale/calibrata è un confronto secondario, non il confronto primario completo grezzo/calibrato/blended.

L'osservatore conserva anche ID/data del record di parametri effettivamente caricato e hash del blob prima della sanitizzazione; per un fit locale già eseguito osserva gli argomenti passati ai modelli. Non ricostruisce il training di record precedenti né la pubblicazione degli xG. Budget diagnostici distinguono risposta e conferma end-to-end; rifiuti persistenti e recupero esplicito degli esiti fuori finestra restano strumenti di ricerca, senza cambiare opportunità o coefficienti.

Il deploy web controllato può saltare il bootstrap dello schema con `WEB_DATABASE_SCHEMA_BOOTSTRAP_ENABLED=false`; questo non modifica le previsioni e non accende la raccolta. Identità del target, backup/ripristino e schema additivo sono verifiche separate dal pilot tecnico e dal successivo campione rigoroso. Il monitor A può usare il job indipendente del watchdog orario già esistente, con token di sola lettura.

La modalità database è predisposta per libSQL/Turso: il collector attende completion e rilegge forecast, protocollo, manifest e claim prima di confermare stored. Non equivale al tempo di risposta predict e non elimina i limiti di rete/riavvio prima del commit. L'accensione può usare la cache runtime di calibrazione già prevista da PredictionService e l'associazione agli esiti presenti nel DB: questi effetti richiedono autorizzazione del target. I gate Hostless osservati sono spenti; schema reale, webhook amministrativi e prove di accettazione restano distinti dalla pubblicazione su GitHub.

Nel percorso operativo A, i parametri Dixon–Coles e l’eventuale Poisson-xG sono caricati per competizione; `PredictionContextBuilder` prepara il contesto squadra. Se abilitato e richiesto, l’aggiustamento assenze modifica gli xG contestuali. `computeFullProbabilities` calcola lambda, matrice Dixon–Coles, eventuali moltiplicatori contestuali e probabilità grezze; il partner Poisson-xG contribuisce all’ensemble solo se abilitato e disponibile. Le probabilità dei mercati goal vengono miscelate prima della calibrazione. Le impostazioni predefinite nel repository abilitano ensemble, calibrazione per famiglia e apprendimento dei pesi di blending, ma la loro effettiva applicazione dipende da parametri, campioni, quote e stato disponibili nel singolo run.

Nell’analisi delle opportunità, il motore applica la calibrazione disponibile e, quando le condizioni di mercato sono soddisfatte, il blending con probabilità implicite da quote reali. L’output `probabilities.raw` rappresenta i valori sportivi grezzi dopo l’ensemble; `probabilities.decision` raccoglie le probabilità usate nelle opportunità/ranking, e non garantisce un valore decisionale per ogni mercato o partita. Non equiparare una probabilità sportiva a un prezzo bookmaker. Fonti: `PredictionService.predict`, `ValueBettingEngine.applyMarketCalibration`, `blendWithMarketProbability`, `ProbabilityEnsembleService`.

### Fase 2 — Analisi storica conclusa nei limiti dei dati disponibili

**Fase 2 — Analisi storica conclusa entro i limiti dei dati disponibili. Validazione della probabilità finale operativa ancora aperta e trasferita alla Fase 4.** La chiusura riguarda l'indagine storica effettuabile, non attesta validazione operativa o redditività.

Il replay appaiato su 6.022 partite confronta l’ensemble grezzo precedente con un’ulteriore ricostruzione che usa `BacktestingEngine.buildAsOfPredictionContext` e la scala del vantaggio casa del servizio. I risultati sono in `artifacts/model-a-context-replay/report.md`, `summary.json` e `predictions.jsonl`; strumento separato `backend/experiments/model-a-venue/context-replay.js`. Questi artefatti locali non sono automaticamente versionati. La stima contestuale usa solo i campi risultati/xG disponibili nell’esportazione: non riproduce fedelmente tutte le informazioni storiche dell’app. Contesto e scala casa cambiano insieme, quindi il confronto non isola il solo contesto.

Sulle stesse 6.022 partite il Poisson base ha Brier 0,24230 e Log Loss 0,67772, mentre l'ensemble grezzo ha 0,24065 e 0,67412. Il confronto con la curva proxy usa invece le 5.417 partite della tabella successiva: non confrontare direttamente le metriche fra le due coorti. Contesto ricostruito e calibrazione proxy non hanno mostrato un miglioramento aggregato statisticamente convincente.

| Coorte | N | Brier ensemble grezzo | Brier con contesto parziale | Log Loss grezza | Log Loss con contesto parziale |
|---|---:|---:|---:|---:|---:|
| Cinque campionati | 6.022 | 0,24065 | 0,24104 | 0,67412 | 0,67494 |

Bootstrap appaiato per campionato-settimana: IC95% della differenza Brier contesto meno grezzo [−0,00045; +0,00126], 1.000 repliche. Non dimostra una differenza complessiva affidabile. Calibrazione completa, probabilità dopo blending e probabilità decisionale non sono ricostruite: sono registrate come non disponibili, non sostituite con la stima grezza. La loro verifica prospettica appartiene alla Fase 4.

Limiti: risultati disponibili tramite proxy kickoff + 2 ore; tempi di pubblicazione e revisioni storiche degli xG non verificabili; configurazione corrente applicata retrospettivamente; mancano ricostruzione storica affidabile di giocatori, arbitro, neopromosse e eventuali cambi di parametri. Un controllo in sola lettura ha individuato 254 partite della coorte con quote Over/Under complete in snapshot reali acquisiti prima del kickoff (Serie A 79, Premier 64, La Liga 43, Bundesliga 24, Ligue 1 44; 57 nella stagione 2025/26 e 197 nella 2026/27). Il kickoff non certifica la disponibilità all’effettivo orario decisionale: la copertura non equivale a 254 decisioni ricostruibili.

Per completare la validazione occorre ricostruire le previsioni dei periodi precedenti, le curve isotone e i pesi di blending as-of, preservare gli stessi ID e usare quote realmente disponibili prima dell’orario decisionale; quindi confrontare il sottoinsieme con quote separatamente. Servono inoltre verifiche su kickoff contemporanei, neopromosse e identità dei parametri effettivamente utilizzati.

### Confini delle dipendenze research

Il percorso research usa `ForecastCore` per costruire `baselineProbabilities` e una matrice proxy con Dixon–Coles e Poisson-xG; il manifest include hash dei componenti matematici, di `PredictionContextBuilder` e dell’ensemble. `ResearchRecommendationRuntime` usa `PredictionService` per il pacchetto A; la calibrazione research riutilizza l’implementazione isotonica e le soglie condivise. Cambiare questi componenti può cambiare identità o input della baseline e richiede un artefatto C compatibile; le ricostruzioni storiche non dimostrano equivalenza con lo stato completo di A operativo. Fonti: `research/ForecastCore.ts`, `research/ResearchRecommendationRuntime.ts`, `research/ResearchProbabilityPipeline.ts`.

### Esperimento cronologico sulla calibrazione Over 2,5

Il nuovo esperimento separato `backend/experiments/model-a-calibration/replay.js` usa le previsioni fuori campione del replay contestuale precedente, per campionato, e le ultime 450 partite precedenti con risultato assunto disponibile due ore dopo il kickoff; richiede almeno 120 osservazioni. Applica il codice isotonico e lo shrinkage di `ValueBettingEngine.fitIsotonicCalibration` e `calibrate`. Il momento della previsione è approssimato al kickoff, non all'effettiva decisione. Confronta gli stessi casi in ogni colonna: 5.417 partite su 6.022, escluse le 605 senza curva disponibile. I campioni sono fuori campione rispetto ai fit che li hanno generati, ma la disponibilità storica degli xG non è dimostrabile.

**La curva è un'approssimazione, non la curva operativa**: include soltanto Over 2,5; il profilo operativo usa anche le altre soglie della famiglia Over (tra cui 1,5 e 3,5), un eventuale fallback globale e un replay con finestre e frequenza di refit proprie. Mancano dati di contesto e configurazioni storiche complete, l'eventuale calibrazione di mercato e la probabilità decisionale finale. Vedi `PredictionService.loadCalibrationProfile`, `ChronologicalForecastService`, `EnhancedMarketAnalysis` e `ValueBettingEngine.applyMarketCalibration`. Il contesto parziale e la scala casa cambiano insieme rispetto al grezzo.

| Coorte appaiata | N | Brier grezzo | Brier contesto | Brier curva proxy | Log Loss grezzo | Log Loss contesto | Log Loss curva proxy |
|---|---:|---:|---:|---:|---:|---:|---:|
| Cinque campionati | 5.417 | 0,24145 | 0,24213 | 0,24187 | 0,67578 | 0,67721 | 0,67664 |

Il bootstrap appaiato per campionato-settimana (1.000 repliche) stima Δ Brier proxy − contesto −0,00027, IC95% [−0,00066; +0,00016], e Δ Log Loss −0,00058, IC95% [−0,00140; +0,00033]. Entrambi includono zero: questo esperimento non dimostra un miglioramento complessivo. Intervalli, fasce per campionato e tutti i valori sono in `artifacts/model-a-calibration/report.md` e `summary.json`, con previsioni in `predictions.jsonl`; gli artefatti locali potrebbero non essere versionati. Le fasce 50–60% e 60–70% della curva proxy mostrano rispettivamente 55,0% previsto contro 51,7% osservato e 64,5% contro 61,0% nel campione: indicazioni descrittive, non una prova di calibrazione operativa difettosa.

Degli snapshot Over/Under completi pre-kickoff già individuati in 254 partite, quattro partite coincidono con decisioni research A registrate dopo l'acquisizione dello snapshot e prima del kickoff; gli snapshot erano reali, non sintetici, ma risalgono a circa sei giorni prima della decisione. Non risultano decisioni Over 2,5 tra queste: non è dimostrato che quel prezzo fosse effettivamente usato o accettabile al momento decisionale. Inoltre la probabilità del replay è stimata al kickoff, dopo l'istante decisionale. Pertanto non si esegue un confronto di blending attribuendogli informazioni non dimostrate; quattro casi non permetterebbero comunque inferenze attendibili. La verifica prospettica richiede istante della previsione, quote effettive e freschezza, profili e pesi disponibili a quell'istante; il protocollo è in [Fase 4](MODEL-A-VALIDAZIONE-PROSPETTICA.md).

La Fase 1 ha corretto gli xG mancanti; la Fase 2 storica è conclusa nei limiti disponibili; la variante di Fase 3 non è stata adottata. La Fase 4 rimane aperta: [protocollo](MODEL-A-VALIDAZIONE-PROSPETTICA.md) e [passaggio di consegne](MODEL-A-FASE-4-HANDOFF.md).
