# Emendamento: intensità e livello dei cartellini nel runtime A corretto

La release tecnica `release-20261210-cartellini.json` aggiunge alla build corretta la patch `model-a-runtime/patches/50-cards-intensity-level.patch` e il servizio `ModelACardsIntensity`. Resta `technical_only`. [Manifest corrente](release-20261210-cartellini.json), sha256 `935dddce7781007b302136d379c69f26e3f9077fb643a06f2002f921f88d2a30`.

| Identità SHA-256 | Release mercato del 9 dicembre | Release cartellini del 10 dicembre |
|---|---|---|
| Build precedente | `348ea75d…` | `fe86e5d39ec3ce598ae3c99acc08c32ee954be2859516f01d39dcf6e561b876e` |
| Build A corretta | `c3a6f9d1…` | `ffbbe517b0d5cd37bceddea5543baf0cd1f671fa589c06f5336f1e6515b5be13` |
| Codice dell'app A corretta | `ef578810…` | `cd1c541ec118a9b3cc1e90e7ca3db22cda0fa54c08408045bd3bf122812984c9` |
| Configurazione dell'app A corretta | `e544c14d…` | invariata |
| Parametri P3* congelati | — | `3bec0256568cf6d3767439127ac5ad2b751144231c4d02a9180b80ad256e509e` |

**Motivo.** Test finale pre-registrato P3* ([rapporto](../../../docs/performance/model-a-cards-hypotheses-2026-12-09.md)): su 3.839 partite (2023/24–2025/26) Δ log loss −2,17% [−0,018752; −0,007817], 5/5 leghe, 3/3 stagioni; media booking points da −6,1% a +1,1% rispetto all'osservato.

**Modifica, solo nella build corretta.** In `finishSharedForecast`, quando il chiamante passa la competizione (previsione live, replay di calibrazione, backtest): μ* = μ × L[lega] × exp(β_divario·(|p₁ − p₂| − c) + β_derby·(derby − d)), con p₁ e p₂ dell'ensemble grezzo prima di forma, calibrazione, Platt e mercato. Cambiano solo le linee booking points (`cardsTotalOver/Under*`); dispersione e linee solo gialli restano. Il percorso di ricerca C non passa la competizione e non cambia. Il modello C e la build precedente non cambiano.

**Limiti.** Pendenze stimate fino al 2025/26, L al 5 novembre 2026 rispetto al μ del replay: va confrontato con il μ prodotto dal runtime live. Il flag di richiesta `isDerby` alzerebbe già μ tramite la competitività: nessun codice lo imposta oggi, ma raddoppierebbe l'effetto derby. Cambia l'identità APP-A: il warmup rigenera i profili di calibrazione della build corretta.
