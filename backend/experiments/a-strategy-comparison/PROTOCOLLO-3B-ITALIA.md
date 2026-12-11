# Strategia 3b con bookmaker italiani: tre controlli, protocollo congelato

Scritto l'11 dicembre 2026, prima di qualsiasi risultato di questi tre controlli. Estende [PROTOCOLLO.md](PROTOCOLLO.md) (SHA-256 `ddb6339e…178b`), che resta valido per tutto ciò che qui non cambia: partite, calibrazione di A, quote di apertura, Pinnacle Shin, CLV, metriche, bootstrap a blocchi lega–settimana (2.000 repliche, seed 20261211). Lo script registra lo SHA-256 di questo file nell'output. Le regole non si cambiano dopo aver visto i numeri. Sola lettura: nessuna patch, nessun commit.

## Licenze italiane

Fonte: elenco ADM "Concessionari autorizzati al gioco a distanza" (adm.gov.it, 3 pagine, 52 concessioni 16000–16051), letto l'11/12/2026. Un bookmaker conta come italiano solo se il suo marchio ha un dominio `.it` in quell'elenco.

- **CSV football-data:** con licenza ADM Bet365 (`B365`, bet365.it, 16030), bwin (`BW`, bwin.it, 16013), William Hill (`WH`, williamhill.it, 16044). Senza: Interwetten, BetVictor (`VC`, `BV`), 1xBet, Betfred, BetMGM, Coral, Ladbrokes, Pinnacle. Il CSV dà Over/Under 2,5 solo per Bet365: sugli Over/Under la migliore quota italiana è quella di Bet365.
- **Nightly (The Odds API):** l'unico sito italiano è `Codere (IT)` (codere.it, 16018). Hanno una concessione ADM, ma l'API restituisce il sito estero, i cui prezzi possono differire dal `.it`: `888sport` (888sport.com; in ADM 888 Italia, dominio 888casino.it), `Betfair` (betfair.com; ADM betfair.it), `LeoVegas (SE)` (ADM leovegas.it), `Betsson` (betsson.com; ADM betsson.it), `Marathon Bet` (marathonbet.co.uk; ADM marathonbet.it), `William Hill` (williamhill.com; ADM williamhill.it), `Winamax (FR)` e `Winamax (DE)` (ADM winamax.it). Questi sono il gruppo "marchio italiano, prezzo estero". Tutti gli altri bookmaker restituiti sono esclusi. `Eurobet` è escluso (etichette in quarantena).

## Controllo 1 · Il modello aggiunge qualcosa?

Sulle stesse 3.523 partite e con la migliore quota Max, e in parallelo con la migliore quota italiana del controllo 2:
- **3b-A** (originale): fra gli esiti con quota ≥ 1,30 si sceglie quello con la probabilità calibrata di A più alta; si gioca se quota ≥ quota giusta Pinnacle in apertura (Shin).
- **3b-P**: identica, ma l'esito è scelto con la probabilità Pinnacle in apertura senza margine (Shin).

Per ciascuna: le metriche del protocollo. In più: partite giocate da entrambe con lo stesso esito, solo da 3b-A, solo da 3b-P, con rendimento e CLV di ciascun sottoinsieme, e la differenza appaiata per partita (utile e CLV di 3b-A meno 3b-P, 0 se la strategia non gioca) con IC 95%.

## Controllo 2 · Migliore quota fra i bookmaker italiani nello storico

3b-A sulle stesse partite, con il prezzo pari alla quota di apertura più alta fra `B365`, `BW` e `WH` disponibili per quell'esito (1X2), o la quota Bet365 (Over/Under 2,5). Lo stesso prezzo vale per il filtro 1,30 e per il controllo sulla quota giusta di Pinnacle. Metriche per totale, lega, stagione, con il 2025/26 riportato a parte. Giocate all'anno: giocate di ogni stagione divise per la quota di partite di quella stagione presenti nel replay, riportate a 1.752 partite per stagione (5 leghe), come stima. Si indica quante giocate vengono da ciascun bookmaker.

## Controllo 3 · Bookmaker italiani nella Nightly

Risposte salvate in `odds_snapshots` con `source = 'odds_api'`. Per ogni partita si usa una sola risposta: l'ultima catturata prima di `commence_time`. Esiti: 1, X, 2, Over 2,5, Under 2,5. La quota giusta Pinnacle (Shin) si calcola sul foglio Pinnacle completo di quella risposta (1X2 a tre esiti; Over/Under 2,5 a due); senza foglio completo l'esito non entra nel confronto con Pinnacle.

Per ciascun bookmaker dei due gruppi italiani:
- esiti quotati;
- quante volte offre la quota più alta fra tutti i bookmaker dei due gruppi (in caso di parità contano tutti);
- quante volte la sua quota è ≥ quota giusta Pinnacle;
- le stesse due conte limitate agli esiti "3b senza modello": per ogni partita, fra gli esiti con quota italiana massima ≥ 1,30, quello con la probabilità Pinnacle più alta.

Lo stesso conteggio solo per `Codere (IT)` contro tutti gli altri italiani. Nessun rendimento: le partite e il loro esito non sono parte di questo controllo.
