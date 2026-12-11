# Giocate reali e curva frequenza–perdita: protocollo congelato

Scritto l'11 dicembre 2026, prima di qualsiasi CLV o curva di queste analisi. Gli utili delle giocate registrate erano già noti all'utente; il CLV no. Lo script registra lo SHA-256 di questo file. Le regole non si cambiano dopo aver visto i numeri. Sola lettura (token `TURSO_WATCHDOG_READONLY_TOKEN`, solo `SELECT`); nessuna patch, nessun commit.

## Analisi 1 · CLV delle giocate registrate

**Insiemi**, riportati separatamente e mai sommati fra loro (famiglia A):
- `bets` con `source = 'manual'`: le giocate manuali dell'utente;
- `bets` con `source = 'automation'` e con `source = 'unknown'`, per confronto;
- `manual_model_bets` (portafoglio `shadow_A`);
- `dynamic_model_bets` con `family = 'A'` (portafoglio virtuale A del modello precedente).
Si escludono le giocate annullate (`*_cancellations`), se la tabella esiste.

**Riferimento di chiusura.** Riga del CSV football-data della partita (tabella `football_data_verified_csv`), collegata con la regola del benchmark: data ±1 giorno e quote medie di chiusura 1X2 identiche a `matches.fd_odds_json.closing`. Si usa la chiusura Pinnacle (`PSCH/PSCD/PSCA`, `PC>2.5/PC<2.5`); se manca, la media di chiusura (`AvgCH/AvgCD/AvgCA`, `AvgC>2.5/AvgC<2.5`). Margine tolto con Shin sul foglio completo. Per ogni giocata si indica quale riferimento è stato usato.

**Probabilità di chiusura per selezione:**
- 1X2: diretta; Over/Under 2,5: diretta;
- draw no bet: casa `p1 / (p1 + p2)`, ospite `p2 / (p1 + p2)` (il pareggio restituisce la puntata);
- doppia chance: somma dei due esiti;
- tutti gli altri mercati (BTTS, Over/Under diversi da 2,5, cartellini, handicap, tiri): CLV **non disponibile**, contati a parte. Nessuna probabilità viene stimata dal modello.

**Metriche** per insieme, totale e per mercato: giocate, quota media, puntata totale (euro), utile (euro), rendimento sulla puntata, CLV medio a unità con IC 95% (bootstrap a blocchi lega–settimana, 2.000 repliche, seed 20261211; meno di 20 giocate: solo il valore). Scomposizione dell'utile, solo per le giocate con CLV: utile atteso alla chiusura = Σ puntata × CLV; fortuna = utile reale − utile atteso. Un CLV vicino a zero o negativo con utile positivo significa che l'utile viene dalla fortuna.

## Analisi 2 · Curva frequenza–perdita

Stesse 3.523 partite di [PROTOCOLLO.md](PROTOCOLLO.md), con le stesse regole per apertura, CLV e bootstrap.

**Strategia.** Fra gli esiti 1, X, 2, Over 2,5 e Under 2,5 con quota offerta ≥ 1,30, si sceglie quello con la probabilità Pinnacle in apertura senza margine (Shin) più alta. Si gioca se quota offerta ≥ (1 + t) / probabilità Pinnacle, con tolleranza t ∈ {0%, −1%, −2%, −3%, −5%}. Altrimenti la partita non si gioca.

**Prezzi**, valutati separatamente:
- Bet365 in apertura da solo;
- migliore fra Bet365, bwin e William Hill in apertura (1X2); Bet365 per Over/Under 2,5 (il CSV non ha altri italiani).

**Metriche** per tolleranza e prezzo: giocate, giocate all'anno (giocate della stagione / partite del replay nella stagione × 1.752, media sulle tre stagioni), quota media, percentuale vinta e attesa (Pinnacle in chiusura), rendimento e CLV con IC 95%, calo massimo del capitale, e i valori per stagione.
