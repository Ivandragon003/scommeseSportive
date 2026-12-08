# Emendamento all’identità del produttore shadow

La release tecnica del 8 dicembre 2026 adotta la coppia di build del rilascio con preparazione e protezione dei profili, prima osservazione dei tiri (038), lettura prima del cutoff e provenienza delle quote manuali e automatiche. La release resta classificata `technical_only`. Questa identificazione del produttore precede l’eventuale registrazione indipendente del pilot. [Manifest corrente](release-20261208.json)

| Identità SHA-256 | Release del 6 dicembre | Release del 8 dicembre |
|---|---|---|
| Manifest completo | `4df1688a5d0b5ecd4f0be1d2fdaf9c49b1718a0a14031935edaec887e900c3d4` | `4bec330df8545190ee2775016a74e25ec8b9d51aca25f5e90132c0f47ee6fee4` |
| Build precedente | `c404397ada79ca71e6a5161b09f2ac6c46977ea3971e7829c9b36a4a90ccc9bb` | `c161aafa1ccb22199c4c57627d358e28e1d12332182dbaff1e7b5eaed6f69926` |
| Build A corretta | `4bc934a2717b7a2392a19ef40d943aa38b6b2d5a22fb6590b876d8627e568a63` | `93eb57be984d72e8f3aa3eff6de44378eb8daa9389d10d67da9765de811ea4a5` |
| Codice dell’app A corretta | `381748e3efc4d27b035e497e084f8845976eddd8bc3266539ca0cfbca7f583d4` | `d56e6ae6f98a0dff19b6f44d9b55929f7f82720b36d812bfc4502ebaf7149980` |

La configurazione ammessa dell’app conserva il digest `82e38842de8069748d4aef396dc3eebaa713690cad99dd41168a22686294873e`. Il comparatore apre il nuovo manifest per nome e la sua impronta registra questo cambio di percorso. La versione precedente resta identificata dal [manifest originale](release.json). Per riprodurla usare il sorgente integrale `04e1242d26b066eaa80c3798a43a8817db17de03`, inclusi il suo comparatore e la sua coppia compilata.

Le differenze compilate riguardano il registro delle offerte automatiche (`research/ResearchRecommendationStore.js`), quello delle quote manuali (`services/ManualModelBetService.js`) e il salvataggio della prima osservazione degli input tiri (`services/SourceSupplementImport.js`). Le ricette sportive, le curve congelate, i controlli, i produttori dei parametri e gli operatori nativi di calibrazione e blending mantengono le impronte del manifest precedente. A storico fisso, i dieci profili verificati sulle cinque leghe per le due versioni erano identici byte per byte ai corrispondenti profili prodotti prima di questa release.

Il nuovo manifest vincola anche i byte del lettore `../a-count-inputs/source.cjs` al digest `3409de734327e438adf06acf76a424fb45abc7b54696806bd1bf35a18f66528c`. Con nuove osservazioni certificate prima del cutoff, il lettore può ammettere più campi nel fit mensile A1. La prima osservazione locale e la pubblicazione originaria presso la fonte sono eventi distinti. La validità scientifica della disponibilità temporale richiede l’attestazione indipendente prescritta dal protocollo.

La futura finestra deve legare un solo digest di manifest a protocollo, numerosità, metodo e documentazione del registro prima della raccolta, con almeno 24 ore di preavviso. Ogni confronto deve indicare esattamente il digest registrato per quella finestra. I record storici conservano la propria release. Il congelamento del nuovo produttore tecnico e l’apertura del pilot sono decisioni distinte. [Contratto del registro](../a-prospective-protocol/FORMATO.md) · [Controlli di ammissione](../a-prospective-protocol/admission.py)
