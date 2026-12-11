# A-prezzo: protocollo congelato prima dell'attivazione

Versione 3, scritta l'11 dicembre 2026 prima di qualsiasi registrazione (le versioni 1 e 2 non sono mai state attivate). Vale dal primo giorno in cui `A_PRICE_ENABLED=true` viene impostato nelle variabili del repository; fino ad allora il passo non registra nulla. Ogni proposta salva lo SHA-256 di questo file: una proposta con un hash diverso appartiene a un'altra versione della regola. Le regole non si cambiano mentre la prova è in corso; una modifica è una nuova versione con un nuovo protocollo.

Evidenza di partenza: [confronto delle strategie](../a-strategy-comparison/) (controllo 1: l'esito scelto con Pinnacle non è peggiore di quello scelto con A; curva frequenza–perdita: tolleranza −1% con più bookmaker italiani, circa 100 giocate all'anno, CLV +0,4% [−0,3; +1,3]). Nessun vantaggio sul rendimento è dimostrato. A-prezzo **non usa le probabilità del modello A**: il nome indica il portafoglio, non il modello.

## Dati

- Proposte: solo le quote che la Nightly A/C ha già salvato per la partita (`research_execution_inputs.snapshot_json.quotes`, The Odds API, regione `eu`), con il loro `capturedAt`. Nessuna quota sintetica o completata dal modello.
- Chiusura Pinnacle: l'unica chiamata aggiuntiva al provider, descritta sotto.
- Una sola proposta per partita: la prima cattura salvata prima del calcio d'inizio. Non si rivaluta più tardi.

## Marchi italiani

Marchi con concessione ADM (elenco "Concessionari autorizzati al gioco a distanza", adm.gov.it, letto l'11/12/2026) presenti nella regione `eu` di The Odds API. Il prezzo è quello del **sito estero** indicato; non è il prezzo del sito `.it` e non viene mai attribuito al `.it`.

| Nome nelle quote | Chiave API | Sito di origine del prezzo | Concessione ADM |
|---|---|---|---|
| Codere (IT) | `codere_it` | codere.it | 16018 |
| William Hill | `williamhill` | williamhill.com | 16044 (williamhill.it) |
| Betsson | `betsson` | betsson.com | 16027 (betsson.it) |
| 888sport | `sport888` | 888sport.com | 16045 (888 Italia) |
| LeoVegas (SE) | `leovegas_se` | leovegas.com/sv-se | 16019 (leovegas.it) |
| Marathon Bet | `marathonbet` | marathonbet.co.uk | 16050 (marathonbet.it) |
| Winamax (FR) | `winamax_fr` | winamax.fr | 16042 (winamax.it) |
| Winamax (DE) | `winamax_de` | winamax.de | 16042 (winamax.it) |

Escluso: Betfair (`betfair_ex_eu`, Exchange): il provider dà la quota lorda, non al netto della commissione. Esclusi tutti i marchi senza concessione ADM. Eurobet non è in The Odds API: si controlla a mano.

## Regola

1. Esiti: 1, X, 2, Over 2,5, Under 2,5.
2. Probabilità giusta: Pinnacle senza margine con metodo di Shin, sul foglio Pinnacle completo dello stesso mercato (1X2 a tre esiti, Over/Under 2,5 a due) nella stessa cattura.
3. Quota minima di un esito: quota giusta Pinnacle × 0,99, cioè 0,99 / probabilità.
4. Esito proposto: fra gli esiti con quota minima ≥ 1,30, quello con la probabilità Pinnacle più alta. Non dipende da nessun prezzo bookmaker, così la stessa proposta si controlla a mano su Eurobet. (Differenza dal confronto storico, dove l'esito si sceglieva fra quelli con quota offerta ≥ 1,30: un favorito con quota giusta sotto 1,32 non viene più proposto.)
5. Ogni partita con almeno un esito valutabile ha una proposta, anche se nessun marchio dell'API raggiunge la quota minima.
6. Marchi che la raggiungono: i marchi della tabella con quota ≥ quota minima per l'esito proposto. Prezzo migliore fra i marchi: il più alto; a parità il primo in ordine alfabetico della chiave API.

## Registrazioni

- **Proposta:** partita, esito, quota minima, quota giusta e probabilità Pinnacle, tutte le quote dei marchi della tabella per quell'esito con il sito di origine, marchi che raggiungono la quota minima, istante di cattura, hash del protocollo.
- **Giocata automatica (portafoglio A, etichetta `A-prezzo`):** solo se `sport888` raggiunge la quota minima, alla quota di `sport888`, con importo pari all'1% del capitale di `shadow_A` al momento della proposta (arrotondato per difetto al centesimo, minimo 1 centesimo), addebitato sul registro del portafoglio. Se il saldo disponibile non basta, nessuna giocata. Le proposte raggiunte solo da altri marchi, o da nessuno, restano senza importo, come confronto. Liquidazione sul risultato ufficiale.
- **Giocata manuale:** su qualsiasi proposta, prima del calcio d'inizio: bookmaker `.it`, quota presa e importo, collegati alla proposta. Non tocca il registro del portafoglio virtuale.

## Chiusura e CLV

- **Riferimento principale, chiusura Pinnacle.** Per le partite con una proposta, circa 10 minuti prima del calcio d'inizio (fino a 3 tentativi, sempre prima del calcio d'inizio), una richiesta per lega a The Odds API con `bookmakers=pinnacle` e mercati `h2h,totals` (2 crediti a richiesta; le partite della stessa lega con lo stesso calcio d'inizio condividono la richiesta), con cambio automatico fra le chiavi configurate. L'evento si riconosce dall'identificativo del provider salvato nella cattura della Nightly. Si salvano il foglio Pinnacle, l'istante di cattura e la probabilità senza margine (Shin) dell'esito proposto. Per Over/Under 2,5 vale solo se la linea principale di Pinnacle è 2,5; altrimenti, o se la richiesta non riesce, la chiusura Pinnacle manca per quella proposta.
- **Riferimento secondario, media di chiusura dei CSV.** Per ogni proposta conclusa si salva una volta la probabilità di chiusura dai CSV football-data della stagione salvati dalla Nightly (`nightly_csv_snapshots`, l'ultima copia per lega): chiusura Pinnacle (`PSCH/PSCD/PSCA`, `PC>2.5/PC<2.5`) se presente, altrimenti media di chiusura (`AvgCH/AvgCD/AvgCA`, `AvgC>2.5/AvgC<2.5`), margine tolto con Shin. La riga del CSV si collega con data ±1 giorno e quote medie di chiusura 1X2 uguali a `matches.fd_odds_json.closing`. Nei CSV 2026/27 letti l'11/12/2026 le colonne Pinnacle non ci sono.
- CLV = quota presa × probabilità di chiusura − 1, calcolato e riportato separatamente per i due riferimenti, per giocate automatiche e manuali.

## Misura

- `backend/scripts/a-price-measure.js`, sola lettura: rendimento e CLV separati per giocate automatiche e manuali, contro la chiusura Pinnacle e contro la media dei CSV.
- Dopo 4 settimane dalla prima proposta: sulle giocate manuali il cui bookmaker `.it` ha un marchio nella tabella, differenza percentuale fra quota `.it` presa e prezzo dello stesso marchio dal sito estero nella stessa proposta (per Winamax il più alto fra FR e DE): media e massima, con il numero di giocate. Un marchio senza prezzo estero in quella proposta non entra nel confronto.
