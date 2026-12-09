# Emendamento: blending guidato dal mercato nel runtime A corretto

La release tecnica `release-20261209-mercato.json` aggiunge alla build corretta la patch `model-a-runtime/patches/40-market-first-blend.patch`. Resta classificata `technical_only`. [Manifest corrente](release-20261209-mercato.json)

| Identità SHA-256 | Release Platt del 9 dicembre | Release mercato del 9 dicembre |
|---|---|---|
| Manifest completo | `ac807e1c74da1624bd84a59f4969b91d99e2b33cd0efb2eb08ee22b565b687ff` | `94514b00612f538f3d4806af3d225695c3a3cdbb92a1a0050ef1b2d5848b161e` |
| Build precedente | `c161aafa1ccb22199c4c57627d358e28e1d12332182dbaff1e7b5eaed6f69926` | `348ea75d06eb5734f821ff25525154672a40eb0f726af034f5cc0064fc1b782d` |
| Build A corretta | `c8ef4baacfc25bd41048d07987c7c41a49dbce8ca5e66a070b0f207348b19e69` | `c3a6f9d170f3db507d4ec43488720bf9bac2cacbb5d2e84a9619d786c7e30a7d` |
| Codice dell’app A corretta | `89317eee0fcff361a1fe13ec3bd19af6d1061d2b0623972d9a345a1713c68f41` | `ef5788100f3176bf90df28190bd63b985b733af597bb5a311675d614d7195efc` |
| Configurazione dell’app A corretta | `82e38842de8069748d4aef396dc3eebaa713690cad99dd41168a22686294873e` | `e544c14d372fa6b04fb9d68eb3484e2bcb19bc112f3bea7a4be6747ebd2de4f6` |

**Motivo.** Il [confronto con il mercato](../../../docs/performance/market-benchmark-2026-12-09.md) su 3.962 partite trova un peso ottimo del modello pari a 0 per 1X2 e Over/Under 2,5, con quote sia di apertura sia di chiusura. Il test di encompassing non trova un contributo del modello. Con il minimo di 0,40 l'EV stimato era gonfiato di circa 15 punti, con un CLV medio del −4%.

**Modifica, solo nella build corretta.**
- Il peso base del modello nel blending è `marketBlending.marketFirstModelWeight` (default 0,05). Sostituisce 0,50 + 0,35 × qualità dati e le correzioni per categoria.
- Il peso appreso può spostarlo al massimo di ±0,18, con limiti finali 0–1 invece di 0,40–0,84.
- La ricerca del peso appreso usa l'intervallo 0–1.
- Senza quote complementari complete non esiste una probabilità di mercato senza margine: l'opportunità non si qualifica invece di ricadere sul modello.

La build precedente cambia impronta solo per la quarantena in lettura degli snapshot con etichetta Eurobet errata (`OddsSnapshotQuarantine`, `DatabaseService`, `BacktestReportService`), che si applica a entrambe le build. Il blending della build precedente, il modello C (che non usa il blending) e la calibrazione Platt dei gol non cambiano. Cambiano l’identità APP-A e le chiavi della cache di calibrazione di entrambe le build: la Nightly rigenera i profili della build precedente e il warmup quelli della build corretta.
