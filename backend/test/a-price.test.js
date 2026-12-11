const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createClient } = require('@libsql/client');
const build = process.env.A_PRICE_TEST_BUILD ?? '../dist';
const strategy = require(`${build}/research/APriceStrategy`);
const { APriceService, APriceActionError } = require(`${build}/research/APriceService`);
const { compare, performance } = require('../scripts/a-price-measure');
const { collect } = require('../scripts/a-price-closing');

const kickoff = '2026-12-20T19:45:00.000Z';
const at = '2026-12-20T15:00:00.000Z';
const quote = (bookmaker, market, selection, odds, extra = {}) => ({ bookmaker, market, selection, odds, capturedAt: at,
  source: 'odds_api', ...extra });
const pinnacle = (h, d, a, o, u) => [quote('Pinnacle', '1x2', 'homeWin', h), quote('Pinnacle', '1x2', 'draw', d),
  quote('Pinnacle', '1x2', 'awayWin', a), quote('Pinnacle', 'totals', 'over25', o), quote('Pinnacle', 'totals', 'under25', u)];

test('the code carries the SHA-256 of the frozen protocol', () => {
  const file = path.join(__dirname, '../experiments/a-price/PROTOCOLLO.md');
  assert.equal(crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'), strategy.A_PRICE_PROTOCOL_SHA256);
});

test('Shin removes the margin and sums to one', () => {
  const p = strategy.shinProbabilities([1.6, 4.2, 5.8]);
  assert.ok(Math.abs(p.reduce((a, b) => a + b, 0) - 1) < 1e-12);
  assert.ok(p[0] > p[1] && p[1] > p[2]);
});

test('every match gets the outcome most probable for Pinnacle and its minimum odds, even with no API brand reaching it', () => {
  const { proposal } = strategy.selectAPriceProposal(pinnacle(1.6, 4.2, 5.8, 1.9, 1.95), kickoff);
  assert.equal(proposal.selection, 'homeWin');
  assert.ok(Math.abs(proposal.minOdds - 0.99 / proposal.pinnacleProbability) < 1e-12);
  assert.deepEqual(proposal.reachedBy, []);
  assert.equal(proposal.best, null);
  assert.equal(proposal.automaticOdds, null);
});

test('the outcome does not depend on prices; brands reaching the minimum are listed with their foreign origin', () => {
  const quotes = [...pinnacle(1.6, 4.2, 5.8, 1.9, 1.95), quote('William Hill', '1x2', 'homeWin', 1.66),
    quote('Betsson', '1x2', 'homeWin', 1.5), quote('William Hill', '1x2', 'awayWin', 9)];
  const { proposal } = strategy.selectAPriceProposal(quotes, kickoff);
  assert.equal(proposal.selection, 'homeWin');
  assert.deepEqual(proposal.reachedBy, ['William Hill']);
  assert.equal(proposal.best.origin, 'williamhill (.com)');
  assert.equal(proposal.automaticOdds, null, 'only 888sport places the automatic bet');
});

test('the automatic bet uses the 888sport price only when it reaches the minimum', () => {
  const reach = strategy.selectAPriceProposal([...pinnacle(1.6, 4.2, 5.8, 1.9, 1.95), quote('888sport', '1x2', 'homeWin', 1.64)], kickoff);
  assert.equal(reach.proposal.automaticOdds, 1.64);
  const below = strategy.selectAPriceProposal([...pinnacle(1.6, 4.2, 5.8, 1.9, 1.95), quote('888sport', '1x2', 'homeWin', 1.6)], kickoff);
  assert.equal(below.proposal.automaticOdds, null);
});

test('favourites with minimum odds under 1.30 are skipped for the next most probable outcome', () => {
  const { proposal } = strategy.selectAPriceProposal(pinnacle(1.2, 7, 13, 1.9, 1.95), kickoff);
  assert.equal(proposal.selection, 'over25');
  assert.ok(proposal.minOdds >= 1.30);
});

test('Betfair Exchange, non-ADM brands, synthetic and post-kickoff quotes never count', () => {
  const quotes = [...pinnacle(1.6, 4.2, 5.8, 1.9, 1.95), quote('Betfair', '1x2', 'homeWin', 1.8), quote('1xBet', '1x2', 'homeWin', 1.8),
    quote('888sport', '1x2', 'homeWin', 1.8, { usedSyntheticOdds: true }),
    quote('Codere (IT)', '1x2', 'homeWin', 1.8, { capturedAt: '2026-12-20T20:00:00.000Z' })];
  const { proposal } = strategy.selectAPriceProposal(quotes, kickoff);
  assert.deepEqual(proposal.italianPrices, {});
  assert.equal(proposal.automaticOdds, null);
  assert.equal(strategy.selectAPriceProposal([quote('Pinnacle', '1x2', 'homeWin', 1.6)], kickoff).reason, 'no_complete_pinnacle_sheet');
});

test('equal prices are ordered by API key', () => {
  const quotes = [...pinnacle(1.6, 4.2, 5.8, 1.9, 1.95), quote('William Hill', '1x2', 'homeWin', 1.66), quote('Betsson', '1x2', 'homeWin', 1.66)];
  assert.deepEqual(strategy.selectAPriceProposal(quotes, kickoff).proposal.reachedBy, ['Betsson', 'William Hill']);
});

test('stake is 1% of the A portfolio equity, rounded down', () => {
  assert.equal(strategy.aPriceStakeCents(122181), 1221);
  assert.equal(strategy.aPriceStakeCents(50), 1);
});

test('closing uses Pinnacle columns when present, otherwise the market average', () => {
  const avg = strategy.aPriceClosingProbability({ AvgCH: '1.6', AvgCD: '4.2', AvgCA: '5.8' }, 'homeWin');
  assert.equal(avg.source, 'average');
  const pin = strategy.aPriceClosingProbability({ PSCH: '1.6', PSCD: '4.2', PSCA: '5.8', AvgCH: '1.5', AvgCD: '4', AvgCA: '6' }, 'homeWin');
  assert.equal(pin.source, 'pinnacle');
  assert.equal(strategy.aPriceClosingProbability({ AvgCH: '1.6' }, 'over25'), null);
});

async function database() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'a-price-'));
  const client = createClient({ url: `file:${path.join(dir, 'db.sqlite')}` });
  await client.executeMultiple(`
    CREATE TABLE matches (match_id TEXT PRIMARY KEY, home_team_name TEXT, away_team_name TEXT, competition TEXT, date TEXT, home_goals INTEGER, away_goals INTEGER, fd_odds_json TEXT);
    CREATE TABLE research_portfolios (id TEXT PRIMARY KEY, family TEXT, created_at TEXT);
    CREATE TABLE research_ledger (id TEXT PRIMARY KEY, portfolio_id TEXT, bet_id TEXT, event TEXT, available_delta_cents INTEGER, committed_delta_cents INTEGER, created_at TEXT);
    CREATE TABLE research_execution_jobs (id TEXT PRIMARY KEY, match_id TEXT);
    CREATE TABLE research_execution_inputs (id TEXT PRIMARY KEY, job_id TEXT, snapshot_json TEXT, captured_at TEXT, kickoff_at TEXT);
    CREATE TABLE odds_requests_unused (id TEXT);
    CREATE TABLE nightly_csv_snapshots (attempt_id INTEGER, code TEXT, acquired_at TEXT, sha256 TEXT, csv TEXT);
    INSERT INTO research_portfolios VALUES ('shadow_A','A','2026-01-01T00:00:00Z');
    INSERT INTO research_ledger VALUES ('open:shadow_A','shadow_A',NULL,'OPEN',100000,0,'2026-01-01T00:00:00Z');`);
  const migration = fs.readFileSync(path.join(__dirname, '../migrations/040_a_price.sql'), 'utf8').replace(/^\s*--.*$/gm, '');
  await client.executeMultiple(migration);
  const db = { async runResearchTransaction(work) {
    const tx = await client.transaction('write');
    try { const result = await work(tx); await tx.commit(); return result; } catch (error) { await tx.rollback(); throw error; }
  } };
  return { client, db };
}

test('proposals for every match, 888-only automatic bet, settlement, closing CLV and manual record on any proposal', async () => {
  const { client, db } = await database();
  const add = async (match, home, away, quotes) => {
    await client.execute({ sql: 'INSERT INTO matches VALUES (?,?,?,?,?,NULL,NULL,NULL)', args: [match, home, away, 'Serie A', kickoff] });
    await client.execute({ sql: 'INSERT INTO research_execution_jobs VALUES (?,?)', args: [`j-${match}`, match] });
    await client.execute({ sql: 'INSERT INTO research_execution_inputs VALUES (?,?,?,?,?)', args: [`i-${match}`, `j-${match}`, JSON.stringify({ quotes }), at, kickoff] });
  };
  await add('m1', 'Inter', 'Monza', [...pinnacle(1.6, 4.2, 5.8, 1.9, 1.95), quote('888sport', '1x2', 'homeWin', 1.64)]);
  await add('m2', 'Lecce', 'Sassuolo', [...pinnacle(1.6, 4.2, 5.8, 1.9, 1.95), quote('William Hill', '1x2', 'homeWin', 1.66)]);
  await add('m3', 'Como', 'Bologna', pinnacle(1.6, 4.2, 5.8, 1.9, 1.95));
  // A later capture of the same match is never evaluated.
  await client.execute({ sql: 'INSERT INTO research_execution_inputs VALUES (?,?,?,?,?)',
    args: ['i-m1-later', 'j-m1', JSON.stringify({ quotes: [] }), '2026-12-20T16:00:00.000Z', kickoff] });
  let now = new Date('2026-12-20T16:30:00.000Z');
  const service = new APriceService(db, () => now);
  assert.deepEqual(await service.propose(), { evaluated: 3, proposed: 3, automatic: 1,
    skipped: { reached_only_by_other_brands: 1, reached_by_no_api_brand: 1 } });
  assert.equal((await service.propose()).evaluated, 0);
  const list = await service.list();
  const byMatch = Object.fromEntries(list.map((p) => [p.matchId, p]));
  assert.equal(byMatch.m1.automaticBet.bookmaker, '888sport');
  assert.equal(byMatch.m1.automaticBet.stakeCents, 1000);
  assert.equal(byMatch.m2.automaticBet, null);
  assert.deepEqual(byMatch.m2.reachedBy, [{ bookmaker: 'William Hill', odds: 1.66, origin: 'williamhill (.com)' }]);
  assert.deepEqual(byMatch.m3.reachedBy, []);
  await assert.rejects(service.recordManual(byMatch.m3.id, { itBookmaker: 'eurobet.it', oddsTaken: 1.7, stakeCents: 0 }), APriceActionError);
  await service.recordManual(byMatch.m3.id, { itBookmaker: 'eurobet.it', oddsTaken: 1.7, stakeCents: 1000 });

  const closing = JSON.stringify({ closing: { homeWin: 1.55, draw: 4.3, awayWin: 6.2 } });
  await client.execute({ sql: "UPDATE matches SET home_goals=2, away_goals=0, fd_odds_json=?", args: [closing] });
  await client.execute({ sql: 'INSERT INTO nightly_csv_snapshots VALUES (1,?,?,?,?)', args: ['I1', '2026-12-21T02:00:00.000Z', 'x',
    'Div,Date,HomeTeam,AwayTeam,AvgCH,AvgCD,AvgCA,AvgC>2.5,AvgC<2.5\nI1,20/12/2026,Inter,Monza,1.55,4.3,6.2,1.9,1.95\n'] });
  now = new Date('2026-12-21T03:00:00.000Z');
  assert.deepEqual(await service.settle(), { checked: 1, settled: 1 });
  // All three matches share the CSV row's prices in this fixture, so each proposal gets the same closing reference.
  assert.deepEqual(await service.recordClosings(), { checked: 3, recorded: 3, sources: { average: 3 } });
  assert.equal((await service.recordClosings()).checked, 0);
  const ledger = (await client.execute('SELECT SUM(available_delta_cents) a, SUM(committed_delta_cents) c FROM research_ledger')).rows[0];
  assert.equal(Number(ledger.a), 100000 - 1000 + 1640);
  assert.equal(Number(ledger.c), 0);
  const settled = Object.fromEntries((await service.list()).map((p) => [p.matchId, p]));
  const pClose = strategy.shinProbabilities([1.55, 4.3, 6.2])[0];
  assert.equal(settled.m1.automaticBet.returnCents, 1640);
  assert.ok(Math.abs(settled.m1.automaticBet.clvCsv - (1.64 * pClose - 1)) < 1e-12);
  assert.ok(Math.abs(settled.m3.manualBets[0].clvCsv - (1.7 * pClose - 1)) < 1e-12);
  assert.equal(settled.m3.closing.source, 'average');
  await assert.rejects(client.execute('UPDATE a_price_proposals SET min_odds=2'), /immutable/);
  await assert.rejects(client.execute('DELETE FROM a_price_closings'), /immutable/);
  await assert.rejects(service.recordManual(byMatch.m1.id, { itBookmaker: '888 Italia', oddsTaken: 1.6, stakeCents: 500 }), /prima del calcio/);
  client.close();
});

test('the measure reports return and CLV, and compares Italian odds only with the same brand abroad', () => {
  const evidence = JSON.stringify({ italianPrices: { 'William Hill': { odds: 1.6 }, 'Winamax (FR)': { odds: 1.5 }, 'Winamax (DE)': { odds: 1.55 } } });
  const result = compare([{ it_bookmaker: 'williamhill.it', odds_taken: 1.56, evidence_json: evidence },
    { it_bookmaker: 'winamax.it', odds_taken: 1.55, evidence_json: evidence },
    { it_bookmaker: 'eurobet.it', odds_taken: 1.6, evidence_json: evidence },
    { it_bookmaker: 'betsson.it', odds_taken: 1.6, evidence_json: evidence }]);
  assert.equal(result.total.count, 2);
  assert.ok(Math.abs(result.total.meanPercent - (-2.5 + 0) / 2) < 1e-9);
  assert.ok(Math.abs(result.total.maxAbsPercent - 2.5) < 1e-9);
  assert.deepEqual(result.excluded, { sito_senza_prezzo_estero: 1, marchio_senza_prezzo_nella_proposta: 1 });
  const perf = performance([
    { odds: 2, stake_cents: 1000, selection: 'homeWin', home_goals: 1, away_goals: 0, closing_probability: 0.55, closing_source: 'average' },
    { odds: 2, stake_cents: 1000, selection: 'homeWin', home_goals: 0, away_goals: 0, closing_probability: 0.45, closing_source: 'average' },
    { odds: 1.8, stake_cents: 500, selection: 'over25', home_goals: null, away_goals: null, closing_probability: null, closing_source: null }]);
  assert.equal(perf.settled, 2);
  assert.equal(perf.profitEuro, 0);
  assert.ok(Math.abs(perf.clvCsv.meanPercent - 0) < 1e-9);
  assert.deepEqual(perf.clvCsv.sources, { average: 2 });
  assert.equal(perf.clvPinnacle.count, 0);
});

const event = (h2h, totals, extra = {}) => ({ matchId: 'odds_ev1', homeTeam: 'Inter', awayTeam: 'Monza', commenceTime: kickoff,
  capturedAt: '2026-12-20T19:35:00.000Z', bookmakers: [{ bookmakerKey: 'pinnacle', markets: [
    { marketKey: 'h2h', outcomes: [{ name: 'Inter', price: h2h[0] }, { name: 'Draw', price: h2h[1] }, { name: 'Monza', price: h2h[2] }] },
    { marketKey: 'totals', outcomes: [{ name: 'Over', price: totals[1], point: totals[0] }, { name: 'Under', price: totals[2], point: totals[0] }] }] }],
  ...extra });

test('the Pinnacle closing reads h2h by team names and totals only on the 2.5 main line', () => {
  const home = strategy.aPricePinnacleClosing(event([1.55, 4.3, 6.2], [2.5, 1.9, 1.95]), 'homeWin');
  assert.ok(Math.abs(home.probability - strategy.shinProbabilities([1.55, 4.3, 6.2])[0]) < 1e-12);
  assert.equal(strategy.aPricePinnacleClosing(event([1.55, 4.3, 6.2], [2.75, 1.9, 1.95]), 'over25'), null);
  assert.ok(strategy.aPricePinnacleClosing(event([1.55, 4.3, 6.2], [2.5, 1.9, 1.95]), 'under25').probability > 0.4);
  assert.equal(strategy.aPricePinnacleClosing({ ...event([1.55, 4.3, 6.2], [2.5, 1.9, 1.95]), bookmakers: [] }, 'homeWin'), null);
});

test('the closing collector asks once per league and kickoff, ten minutes before, and saves only pre-kickoff captures', async () => {
  const { client, db } = await database();
  const quotes = pinnacle(1.6, 4.2, 5.8, 1.9, 1.95);
  for (const [match, eventId] of [['m1', 'odds_ev1'], ['m2', 'odds_ev2']]) {
    await client.execute({ sql: 'INSERT INTO matches VALUES (?,?,?,?,?,NULL,NULL,NULL)', args: [match, 'Inter', 'Monza', 'Serie A', kickoff] });
    await client.execute({ sql: 'INSERT INTO research_execution_jobs VALUES (?,?)', args: [`j-${match}`, match] });
    await client.execute({ sql: 'INSERT INTO research_execution_inputs VALUES (?,?,?,?,?)',
      args: [`i-${match}`, `j-${match}`, JSON.stringify({ quotes, metadata: { providerEventId: eventId } }), at, kickoff] });
  }
  let now = new Date('2026-12-20T16:00:00.000Z');
  const service = new APriceService(db, () => now);
  await service.propose();
  const calls = [];
  const pool = { activeScope: () => 'primary', run: async (work) => work({ getOdds: async (competition, markets, bookmakers) => {
    calls.push({ competition, markets, bookmakers, at: now.toISOString() });
    return [event([1.55, 4.3, 6.2], [2.5, 1.9, 1.95], { capturedAt: now.toISOString() })];
  } }) };
  const summary = await collect({ pool, service, clock: () => now, sleep: async (ms) => { now = new Date(now.getTime() + ms); },
    maxRunMs: 5 * 3600_000, log: () => {} });
  // Both matches share each league request; the unmatched one is retried up to three attempts in total.
  assert.equal(calls.length, 3);
  assert.equal(summary.missed, 1);
  assert.deepEqual(calls[0].bookmakers, ['pinnacle']);
  assert.deepEqual(calls[0].markets, ['h2h', 'totals']);
  assert.equal(calls[0].at, '2026-12-20T19:35:00.000Z');
  assert.equal(summary.recorded, 1, 'only the event saved by the Nightly capture is matched');
  const [proposal] = (await service.list()).filter((p) => p.pinnacleClosing);
  assert.equal(proposal.matchId, 'm1');
  assert.equal(await service.recordPinnacleClosing(proposal.id, event([1.5, 4, 7], [2.5, 2, 1.8])), false, 'one closing per proposal');
  const late = (await service.list()).find((p) => p.matchId === 'm2');
  assert.equal(await service.recordPinnacleClosing(late.id, event([1.5, 4, 7], [2.5, 2, 1.8], { capturedAt: kickoff })), false);
  client.close();
});
