# Emendamento: Platt goal nel runtime A corretto

La release tecnica del 9 dicembre 2026 porta nel runtime A corretto la ricetta goal congelata `962f7367ed6b0daaab82797f34bf7d6a217d61dca0a06121d1b4599233b94fc2` (Platt per esito, cinque leghe aggregate, fit sul 2023/24). Resta classificata `technical_only`. [Manifest corrente](release-20261209.json)

| Identità SHA-256 | Release del 8 dicembre | Release del 9 dicembre |
|---|---|---|
| Manifest completo | `4bec330df8545190ee2775016a74e25ec8b9d51aca25f5e90132c0f47ee6fee4` | `ac807e1c74da1624bd84a59f4969b91d99e2b33cd0efb2eb08ee22b565b687ff` |
| Build precedente | `c161aafa1ccb22199c4c57627d358e28e1d12332182dbaff1e7b5eaed6f69926` | invariata |
| Build A corretta | `93eb57be984d72e8f3aa3eff6de44378eb8daa9389d10d67da9765de811ea4a5` | `c8ef4baacfc25bd41048d07987c7c41a49dbce8ca5e66a070b0f207348b19e69` |
| Codice dell’app A corretta | `d56e6ae6f98a0dff19b6f44d9b55929f7f82720b36d812bfc4502ebaf7149980` | `89317eee0fcff361a1fe13ec3bd19af6d1061d2b0623972d9a345a1713c68f41` |

Le differenze riguardano soltanto la build corretta. La patch `model-a-runtime/patches/30-goal-platt.patch` sostituisce nell'analisi di mercato i quindici esiti goal (1X2, Over/Under 0,5–4,5, BTTS) con la ricetta congelata e la stessa proiezione di coerenza; doppia chance e DNB derivano dall'1X2 calibrato. Tutti gli altri mercati mantengono il profilo isotonico. Con un vettore sportivo incompleto resta l'isotonica. Lo stesso calcolo prepara i campioni da cui il profilo apprende i pesi di blending con le quote. Build precedente, modello C, curve congelate, controlli e produttori dei parametri non cambiano.

Il braccio Platt del comparatore coincide quindi con le probabilità goal operative della build corretta. Il controllo `goals.operationalIsotonic` non riproduce più il vettore operativo per gli esiti goal e resta diagnostico. Il confronto Platt contro isotonica continua a usare le curve congelate del benchmark.

**Evidenza per l'adozione.** Sulle 2.535 partite di sviluppo la ricetta riduce la log loss macro di −0,00417 [−0,00664, −0,00193] rispetto all'isotonica. Un controllo a stagioni ruotate (fit su stagioni diverse da quella valutata) su 3.962 partite dal 2023/24 al 2025/26 dà −0,00349 [−0,00534, −0,00165] con 5 leghe su 5 favorevoli. L'implementazione TypeScript riproduce le probabilità della ricerca con scarto massimo 2,2·10⁻¹⁶. Gli esiti erano già consultati: la validazione prospettica del protocollo resta separata e non è stata aperta.
