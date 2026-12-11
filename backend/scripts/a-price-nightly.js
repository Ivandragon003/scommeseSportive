/* A-prezzo step after the Nightly A/C (backend/experiments/a-price/PROTOCOLLO.md). Disabled unless A_PRICE_ENABLED=true.
 * Reads only quotes already saved by the Nightly: no provider calls. Settles first, then proposes. */
async function main(env = process.env) {
  if (env.A_PRICE_ENABLED !== 'true') {
    console.log(JSON.stringify({ aPrice: 'disabled' }));
    return;
  }
  const { DatabaseService } = require('../dist/db/DatabaseService');
  const { APriceService } = require('../dist/research/APriceService');
  const db = new DatabaseService({ skipSchemaBootstrap: true });
  const service = new APriceService(db.research);
  const settlement = await service.settle();
  const closings = await service.recordClosings();
  const proposals = await service.propose();
  console.log(JSON.stringify({ aPrice: 'completed', settlement, closings, proposals }));
}

if (require.main === module) {
  main().then(() => process.exit(0)).catch((error) => {
    console.error(`A-prezzo failed: ${String(error?.message ?? error).slice(0, 300)}`);
    process.exit(1);
  });
}
module.exports = { main };
