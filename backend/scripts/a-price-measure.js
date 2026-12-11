/* A-prezzo measure (backend/experiments/a-price/PROTOCOLLO.md). Read-only: single SELECT statements with
 * TURSO_WATCHDOG_READONLY_TOKEN.
 *   - automatic (888, portfolio A) and manual bets: count, stake, profit, return and CLV against the saved closing reference;
 *   - after 4 weeks: Italian odds taken versus the same brand's foreign-site price in the proposal.
 * Usage: node backend/scripts/a-price-measure.js [--force] */
const path = require('node:path');

// Italian site recorded by the user -> brand titles whose foreign-site price was saved in the proposal.
const SITE_BRANDS = {
  'codere.it': ['Codere (IT)'], 'williamhill.it': ['William Hill'], 'betsson.it': ['Betsson'], '888 Italia': ['888sport'],
  'leovegas.it': ['LeoVegas (SE)'], 'marathonbet.it': ['Marathon Bet'], 'winamax.it': ['Winamax (FR)', 'Winamax (DE)'],
};
const WON = { homeWin: (h, a) => h > a, draw: (h, a) => h === a, awayWin: (h, a) => h < a,
  over25: (h, a) => h + a > 2.5, under25: (h, a) => h + a < 2.5 };

/** Pure comparison: percent difference (odds taken / foreign price - 1). Winamax uses the higher of FR and DE. */
function compare(rows) {
  const items = [], excluded = {};
  for (const row of rows) {
    const brands = SITE_BRANDS[row.it_bookmaker];
    const prices = JSON.parse(row.evidence_json).italianPrices || {};
    const foreign = brands ? Math.max(...brands.map((b) => Number(prices[b]?.odds)).filter((x) => x > 1)) : NaN;
    if (!brands) { excluded.sito_senza_prezzo_estero = (excluded.sito_senza_prezzo_estero || 0) + 1; continue; }
    if (!(foreign > 1)) { excluded.marchio_senza_prezzo_nella_proposta = (excluded.marchio_senza_prezzo_nella_proposta || 0) + 1; continue; }
    items.push({ site: row.it_bookmaker, diff: Number(row.odds_taken) / foreign - 1 });
  }
  const pct = (values) => values.length ? { count: values.length,
    meanPercent: 100 * values.reduce((a, b) => a + b, 0) / values.length,
    maxAbsPercent: 100 * Math.max(...values.map(Math.abs)) } : { count: 0 };
  const bySite = {};
  for (const site of new Set(items.map((i) => i.site))) bySite[site] = pct(items.filter((i) => i.site === site).map((i) => i.diff));
  return { total: pct(items.map((i) => i.diff)), bySite, excluded };
}

/** Pure performance summary. Rows: { odds, stake_cents, selection, home_goals, away_goals, pinnacle_probability,
 * closing_probability, closing_source }. CLV is reported against the Pinnacle closing and, separately, the CSV reference. */
function performance(rows) {
  const settled = rows.filter((r) => r.home_goals != null && r.away_goals != null);
  const stake = settled.reduce((s, r) => s + Number(r.stake_cents), 0);
  const profit = settled.reduce((s, r) => s + (WON[r.selection](Number(r.home_goals), Number(r.away_goals))
    ? Math.round(Number(r.stake_cents) * Number(r.odds)) - Number(r.stake_cents) : -Number(r.stake_cents)), 0);
  const clv = (field) => {
    const values = rows.filter((r) => r[field] != null).map((r) => Number(r.odds) * Number(r[field]) - 1);
    return { count: values.length, meanPercent: values.length ? 100 * values.reduce((a, b) => a + b, 0) / values.length : null };
  };
  const sources = {};
  for (const r of rows.filter((x) => x.closing_probability != null)) sources[r.closing_source] = (sources[r.closing_source] || 0) + 1;
  return { bets: rows.length, settled: settled.length, stakeEuro: stake / 100, profitEuro: profit / 100,
    returnPercent: stake ? 100 * profit / stake : null, clvPinnacle: clv('pinnacle_probability'),
    clvCsv: { ...clv('closing_probability'), sources } };
}

async function main(argv = process.argv.slice(2)) {
  const root = path.resolve(__dirname, '../..');
  process.loadEnvFile?.(path.join(root, '.env'));
  const { createClient } = require('@libsql/client');
  const client = createClient({ url: process.env.TURSO_DATABASE_URL, authToken: process.env.TURSO_WATCHDOG_READONLY_TOKEN });
  try {
    const select = async (sql) => (await client.execute(sql)).rows;
    const [first] = await select('SELECT MIN(created_at) AS first FROM a_price_proposals');
    const days = first?.first ? (Date.now() - Date.parse(first.first)) / 864e5 : 0;
    const base = `FROM a_price_proposals p JOIN matches m ON m.match_id=p.match_id LEFT JOIN a_price_closings c ON c.proposal_id=p.id
      LEFT JOIN a_price_pinnacle_closings pc ON pc.proposal_id=p.id`;
    const automatic = await select(`SELECT b.odds, b.stake_cents, p.selection, m.home_goals, m.away_goals,
      pc.probability AS pinnacle_probability, c.probability AS closing_probability, c.source AS closing_source ${base} JOIN a_price_bets b ON b.proposal_id=p.id`);
    const manual = await select(`SELECT x.odds_taken AS odds, x.stake_cents, x.it_bookmaker, p.selection, p.evidence_json,
      m.home_goals, m.away_goals, pc.probability AS pinnacle_probability, c.probability AS closing_probability, c.source AS closing_source
      ${base} JOIN a_price_manual_bets x ON x.proposal_id=p.id`);
    const [counts] = await select('SELECT COUNT(*) AS proposals FROM a_price_proposals');
    const report = { daysSinceFirstProposal: Math.floor(days), proposals: Number(counts.proposals),
      automatic888: performance(automatic), manual: performance(manual) };
    report.italianVersusForeign = days >= 28 || argv.includes('--force')
      ? compare(manual.map((r) => ({ it_bookmaker: r.it_bookmaker, odds_taken: r.odds, evidence_json: r.evidence_json })))
      : { status: 'too_early', availableAfterDays: 28 };
    console.log(JSON.stringify(report, null, 1));
  } finally { client.close(); }
}

if (require.main === module) main().catch((error) => { console.error(String(error.message).slice(0, 300)); process.exitCode = 1; });
module.exports = { compare, performance, SITE_BRANDS };
