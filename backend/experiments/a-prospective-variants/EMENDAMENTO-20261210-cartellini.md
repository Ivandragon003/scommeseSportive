# Emendamento: intensità e livello dei cartellini nel runtime A corretto

La release tecnica `release-20261210-cartellini.json` aggiunge alla build corretta la patch `model-a-runtime/patches/50-cards-intensity-level.patch` e il servizio `ModelACardsIntensity`. Resta `technical_only`. [Manifest corrente](release-20261210-cartellini.json), sha256 `a7220295fcd33ab61729688130e31e5f3a220182d8d714d55087fb2ff2af1a3d`.

| Identità SHA-256 | Release mercato del 9 dicembre | Release cartellini del 10 dicembre |
|---|---|---|
| Build precedente | `348ea75d…` | `29241b3475d7a559d11d8e8eba292bdff8faba28422bf1bf1bd913d4588442eb` |
| Build A corretta | `c3a6f9d1…` | `f9cfad8905f550067e57c1cfafb46551cafea9f3ccb387b05f9865a3ae45ae91` |
| Codice dell'app A corretta | `ef578810…` | `6eb4370b4ec1c2d60a4d84b73f1fb70337951a1a7a6d0b8025367d44d93a9c21` |
| Configurazione dell'app A corretta | `e544c14d…` | invariata |
| Parametri P3* congelati | — | `3bec0256568cf6d3767439127ac5ad2b751144231c4d02a9180b80ad256e509e` |

**Motivo.** Test finale pre-registrato P3* ([rapporto](../../../docs/performance/model-a-cards-hypotheses-2026-12-09.md)): su 3.839 partite (2023/24–2025/26) Δ log loss −2,17% [−0,018752; −0,007817], 5/5 leghe, 3/3 stagioni; media booking points da −6,1% a +1,1% rispetto all'osservato.

**Modifica, solo nella build corretta.** In `finishSharedForecast`, quando il chiamante passa la competizione (previsione live, replay di calibrazione, backtest): μ* = μ × L[lega] × exp(β_divario·(|p₁ − p₂| − c) + β_derby·(derby − d)), con p₁ e p₂ dell'ensemble grezzo prima di forma, calibrazione, Platt e mercato. Cambiano solo le linee booking points (`cardsTotalOver/Under*`); dispersione e linee solo gialli restano. Il percorso di ricerca C non passa la competizione e non cambia. Il modello C e la build precedente non cambiano.

**Derby contato una volta sola.** Nella build corretta il flag di richiesta `isDerby` non alza più la competitività (era +0,35): il derby entra solo dalla lista fissa. La build precedente conserva il proprio comportamento.

**Livello nel runtime vero.** Verifica del 10 dicembre con `experiments/model-a-cards/live-level.cjs`: 201 partite dal 5 novembre, i cui cartellini non erano nel database, confrontate con i CSV pubblici.

| | Scarto della media prevista [IC 95%] |
|---|---|
| Build precedente | −14,4% [−20,1%; −7,7%] |
| Build corretta, dati di oggi | −6,7% [−12,8%; +0,5%] |
| Build corretta, falli mancanti riempiti (copia locale) | −1,8% [−8,3%; +5,6%] |

Gli input di runtime e replay coincidono, tranne la media dei falli subiti: `DatabaseService` conta come zero falli le partite senza statistiche (`SUM(COALESCE(away_fouls, 0))` diviso per tutte le partite). Le 202 partite senza CSV da novembre abbassano quindi i cartellini attesi di circa il 5% tramite il termine D1. Il calcolo è stato corretto il 10 dicembre, con autorizzazione dell'utente: una partita senza falli è esclusa dalla media. L'impronta della base di C (`9227e65a…`) e quella del suo selettore (`8b08fd41…`) non cambiano. Le medie salvate si aggiornano al primo ricalcolo delle squadre.

**Doppia chance.** La stessa release include `patches/60-double-chance.patch`, sempre nella sola build corretta: legge i nomi del provider ("Inter or Draw"), toglie il margine su una somma equa di 2 invece di 1 e richiede il mercato. Su 148 risposte salvate la legge in 148 partite; la probabilità senza margine differisce da quella dell'1X2 dello stesso bookmaker di 0,0015 in mediana (95° percentile 0,011). Se manca una delle tre quote non c'è probabilità di mercato e la giocata non si qualifica. La build precedente e C non ricevono queste quote.

**Limiti.** Pendenze stimate fino al 2025/26 e L congelato al 5 novembre 2026. Cambia l'identità APP-A: il warmup rigenera i profili di calibrazione della build corretta.
