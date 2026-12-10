const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { createAccountPool, parseAccounts } = require('../scripts/odds-account-pool');
const { BOOKMAKERS, CARDS, collect, rome } = require('../scripts/collect-card-odds');

const cardBook = (key, name) => ({ bookmakerKey: key, bookmakerName: name, markets: [{ marketKey: CARDS, outcomes: [{}, {}] }] });
function world({ start, kickoff, books = [cardBook('pinnacle', 'Pinnacle'), cardBook('sport888', '888sport')], failures = 0 }) {
  let now = Date.parse(start); const calls = [], saved = [], forecasts = []; let left = failures;
  const event = (bookmakers) => ({ matchId: 'odds_e1', homeTeam: 'H', awayTeam: 'A', commenceTime: kickoff, capturedAt: new Date(now).toISOString(), bookmakers });
  const service = { getEvents: async () => [event([])],
    getOdds: async (c, markets, b) => { calls.push({ type: 'league', markets, b }); return [event(books)]; },
    getEventOdds: async (c, id, markets, b) => { calls.push({ type: 'event', markets, b, at: new Date(now).toISOString() });
      if (left-- > 0) throw Object.assign(new Error('x'), { code: 'odds_transport_failed' }); return event(books); } };
  const fixture = { matchId: 'm1', competition: 'Serie A', kickoffAt: kickoff };
  const ports = { fixtures: async (from, to) => Date.parse(kickoff) > Date.parse(from) && Date.parse(kickoff) <= Date.parse(to) ? [fixture] : [],
    snapshots: async (phase) => saved.filter((s) => s.snapshotId.includes(`:${phase}:`)).map((s) => ({ matchId: s.matchId, eventId: s.oddsProviderMatchId, competition: s.competition, kickoffAt: s.commenceTime })),
    saveSnapshot: async (row) => { assert.ok(!saved.some((s) => s.snapshotId === row.snapshotId)); saved.push(row); },
    forecast: async (f) => { forecasts.push(f.matchId); return true; }, matchEvent: (events) => events[0] ?? null,
    compare: (e) => Object.fromEntries(e.bookmakers.map((b) => [b.bookmakerName, { 'cards_total_over_4.5': 1.9 }])) };
  const pool = { run: (work) => work(service), activeScope: () => 'one' };
  return { calls, saved, forecasts, now: () => new Date(now).toISOString(), setNow: (iso) => { now = Date.parse(iso); },
    run: (maxRunMs) => collect({ pool, ports, clock: () => new Date(now), sleep: async (ms) => { now += ms; }, log: () => {}, ...(maxRunMs ? { maxRunMs } : {}) }) };
}

test('early quotes are taken the day before and closing quotes about ten minutes before kickoff', async () => {
  const w = world({ start: '2026-12-12T17:30:00Z', kickoff: '2026-12-13T17:00:00Z' });
  const early = await w.run();
  assert.equal(early.early, 1); assert.equal(early.closing, 0); assert.deepEqual(w.forecasts, ['m1']);
  assert.deepEqual(w.saved.map((s) => s.snapshotId.split(':')[1]).sort(), ['base', 'early']);
  w.setNow('2026-12-13T13:00:00Z');
  const closing = await w.run();
  assert.equal(closing.closing, 1); assert.equal(closing.handover, false);
  assert.equal(w.calls.at(-1).at, '2026-12-13T16:50:00.000Z');
  // Two card requests per match and one league request, never more than ten bookmakers (one billing unit).
  assert.equal(w.calls.filter((c) => c.type === 'event').length, 2);
  assert.equal(w.calls.filter((c) => c.type === 'league').length, 1);
  assert.ok(w.calls.every((c) => c.b.length <= 10 && c.b.includes('pinnacle') && c.b.includes('sport888')));
  assert.equal(new Set(BOOKMAKERS).size, 10);
});

test('same-day matches are never recorded as early and runs hand over to reach later kickoffs', async () => {
  const same = world({ start: '2026-12-12T17:30:00Z', kickoff: '2026-12-12T20:00:00Z' });
  assert.equal((await same.run()).early, 0); assert.equal(same.calls.length, 0);
  const late = world({ start: '2026-12-12T22:00:00Z', kickoff: '2026-12-13T11:30:00Z' });
  const first = await late.run(60 * 60_000);
  assert.equal(first.early, 1); assert.equal(first.handover, false);
  late.setNow('2026-12-13T02:00:00Z');
  const held = await late.run(60 * 60_000);
  assert.equal(held.handover, true);
  assert.equal(late.now(), '2026-12-13T03:00:00.000Z'); // a run with a later kickoff uses its whole slot instead of respawning
});

test('without a Pinnacle card quote nothing is stored or forecast; real bookmaker names are kept', async () => {
  const none = world({ start: '2026-12-12T17:30:00Z', kickoff: '2026-12-13T17:00:00Z', books: [cardBook('mybookieag', 'MyBookie.ag')] });
  await none.run();
  assert.equal(none.saved.filter((s) => s.snapshotId.includes(':early:')).length, 0); assert.equal(none.forecasts.length, 0);
  const only = world({ start: '2026-12-12T17:30:00Z', kickoff: '2026-12-13T17:00:00Z', books: [cardBook('pinnacle', 'Pinnacle')] });
  await only.run();
  const row = only.saved.find((s) => s.snapshotId.includes(':early:'));
  assert.equal(row.selectedBookmakerName, null); assert.deepEqual(Object.keys(row.allBookmakerOdds), ['Pinnacle']);
});

test('closing retries after a transport failure and stops at kickoff', async () => {
  const w = world({ start: '2026-12-12T17:30:00Z', kickoff: '2026-12-13T17:00:00Z' });
  await w.run();
  const flaky = world({ start: '2026-12-12T17:30:00Z', kickoff: '2026-12-13T17:00:00Z', failures: 1 });
  const first = await flaky.run(); // the early request fails once and the next sweep recovers it
  assert.equal(first.errors.odds_transport_failed, 1); assert.equal(first.early, 1);
  w.setNow('2026-12-13T17:00:01Z');
  assert.equal((await w.run()).closing, 0);
});

test('an exhausted account moves to the next one under its own scope, without exposing keys', async () => {
  const scopes = [], logs = [];
  const store = { execute: async (request) => { scopes.push(request.accountScope);
    if (request.accountScope === 'one') throw Object.assign(new Error('odds_credit_budget_exhausted'), { code: 'odds_credit_budget_exhausted' }); return 'ok'; } };
  const accounts = parseAccounts({ ODDS_API_ACCOUNTS_JSON: JSON.stringify([{ scope: 'one', key: 'test-key-1' }, { scope: 'two', key: 'test-key-2' }]) });
  const pool = createAccountPool({ accounts, store, log: (x) => logs.push(x), createService: (key, scoped) => ({ go: () => scoped.execute({ accountScope: 'ignored' }) }) });
  assert.equal(await pool.run((s) => s.go()), 'ok'); assert.equal(await pool.run((s) => s.go()), 'ok');
  assert.deepEqual(scopes, ['one', 'two', 'two']); assert.equal(pool.activeScope(), 'two');
  assert.doesNotMatch(JSON.stringify(logs), /test-key/);
  const single = createAccountPool({ accounts: accounts.slice(0, 1), store, createService: (key, scoped) => ({ go: () => scoped.execute({}) }) });
  await assert.rejects(single.run((s) => s.go()), { code: 'odds_all_accounts_unavailable' });
  await assert.rejects(pool.run(async () => { throw Object.assign(new Error('x'), { code: 'odds_transport_failed' }); }), { code: 'odds_transport_failed' });
  assert.throws(() => parseAccounts({ ODDS_API_ACCOUNTS_JSON: '[{"scope":"a","key":"x"},{"scope":"a","key":"y"}]' }), /odds_accounts_invalid/);
  assert.throws(() => parseAccounts({}), /odds_accounts_invalid/);
});

test('the workflow is off by default, runs one collector at a time and cannot register bets', () => {
  const workflow = readFileSync(join(__dirname, '../../.github/workflows/card-odds.yml'), 'utf8');
  assert.match(workflow, /vars\.CARD_ODDS_COLLECTION_ENABLED == 'true'/);
  assert.match(workflow, /group: card-odds\r?\n {2}cancel-in-progress: false/);
  assert.doesNotMatch(workflow, /research-nightly|RESEARCH_NIGHTLY_ENABLED/);
  assert.deepEqual(rome(new Date('2026-12-12T23:30:00Z')), { day: '2026-12-13', hour: 0 });
});
