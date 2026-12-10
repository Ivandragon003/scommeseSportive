#!/usr/bin/env node
'use strict';
// Card-odds collection for the frozen protocol experiments/cards-pinnacle-protocol. No bets, no model changes.
//   early:   the day before kickoff (Europe/Rome), from 18:00: h2h+totals per league, cards per match, A's card forecast
//   closing: about ten minutes before kickoff, for matches with an early Pinnacle card quote
// GitHub schedules are often hours late, so one run waits for the kickoffs it can reach and then hands over.
const LEAGUES = ['Serie A', 'Premier League', 'La Liga', 'Bundesliga', 'Ligue 1'];
const BOOKMAKERS = ['pinnacle', 'sport888', 'mybookieag', 'onexbet', 'codere_it', 'betfair_ex_eu', 'coolbet', 'marathonbet', 'williamhill', 'matchbook'];
const CARDS = 'alternate_totals_cards';
const PROTOCOL = 'cards-pinnacle-v1';
const EARLY_HOUR = 18, CLOSING_LEAD_MS = 10 * 60_000, EARLY_RETRY_MS = 60 * 60_000, HANDOVER_MS = 12 * 3600_000;
const CARD_LINES = ['35', '45', '55', '65'];

const rome = (date) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Rome', hourCycle: 'h23', year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit' }).formatToParts(date).map((x) => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) };
};
const nextDay = (day) => new Date(Date.parse(`${day}T12:00:00Z`) + 86400_000).toISOString().slice(0, 10);
const snapshotId = (phase, eventId) => `${PROTOCOL}:${phase}:${eventId}`;
const pinnacleCards = (event) => event?.bookmakers.some((b) => b.bookmakerKey === 'pinnacle'
  && b.markets.some((m) => m.marketKey === CARDS && m.outcomes?.length >= 2)) === true;

/** ports: fixtures(fromIso,toIso), snapshots(phase), saveSnapshot(row), forecast(fixture), matchEvent(events,fixture), compare(event) */
async function collect({ pool, ports, clock = () => new Date(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)), maxRunMs = 330 * 60_000, log = console.log }) {
  const started = clock().getTime(), deadline = started + maxRunMs;
  const summary = { early: 0, earlyWithoutPinnacle: 0, closing: 0, closingMissed: 0, forecasts: 0, errors: {} };
  const fail = (error) => { const code = /^[a-z][a-z0-9_]{0,80}$/.test(error?.code ?? error?.message ?? '') ? error.code ?? error.message : 'card_odds_failed';
    summary.errors[code] = (summary.errors[code] ?? 0) + 1; return code; };
  const attempts = new Map(), leagueDone = new Set();
  let lastEarly = -Infinity;

  const save = async (phase, fixture, event, markets) => {
    if (Date.parse(event.capturedAt) >= Date.parse(event.commenceTime)) throw new Error('card_odds_capture_after_kickoff');
    const id = event.matchId.replace(/^odds_/, '');
    const prices = ports.compare(event);
    const own = event.bookmakers.find((b) => b.bookmakerKey === 'sport888');
    const playable = own ? prices[own.bookmakerName] ?? {} : {};
    const has888 = Object.keys(playable).length > 0;
    await ports.saveSnapshot({ snapshotId: snapshotId(phase, id), matchId: fixture.matchId, oddsProviderMatchId: id, competition: fixture.competition,
      homeTeamName: event.homeTeam, awayTeamName: event.awayTeam, commenceTime: event.commenceTime, source: 'odds_api',
      selectedOdds: has888 ? playable : {}, liveSelectedOdds: has888 ? playable : {}, allBookmakerOdds: prices,
      selectedBookmakerKey: has888 ? own.bookmakerKey : null, selectedBookmakerName: has888 ? own.bookmakerName : null,
      marketsRequested: markets, usedSyntheticOdds: false, capturedAt: event.capturedAt });
  };

  const runEarly = async () => {
    const now = clock(), today = rome(now);
    if (today.hour < EARLY_HOUR || now.getTime() - lastEarly < EARLY_RETRY_MS) return;
    lastEarly = now.getTime();
    const target = nextDay(today.day);
    const fixtures = (await ports.fixtures(now.toISOString(), new Date(now.getTime() + 32 * 3600_000).toISOString()))
      .filter((f) => rome(new Date(f.kickoffAt)).day === target);
    const known = new Set((await ports.snapshots('early')).map((s) => s.matchId));
    for (const competition of LEAGUES) {
      const missing = fixtures.filter((f) => f.competition === competition && !known.has(f.matchId));
      if (!missing.length) continue;
      try {
        const listed = await pool.run((s) => s.getEvents(competition));
        const priced = missing.some((fixture) => ports.matchEvent(listed, fixture));
        for (const fixture of missing) {
          try {
            const match = ports.matchEvent(listed, fixture);
            if (!match) { fail({ code: 'card_odds_event_unmatched' }); continue; }
            // An empty response is free, so a price published later in the evening is picked up by the next sweep.
            const cards = await pool.run((s) => s.getEventOdds(competition, match.matchId.replace(/^odds_/, ''), [CARDS], BOOKMAKERS));
            if (!pinnacleCards(cards)) { summary.earlyWithoutPinnacle++; continue; }
            summary.forecasts += await ports.forecast(fixture) ? 1 : 0;
            await save('early', fixture, cards, [CARDS]); summary.early++;
          } catch (error) { if (fail(error) === 'odds_all_accounts_unavailable') throw error; }
        }
        if (priced && !leagueDone.has(`${competition}:${target}`) && !(await ports.snapshots('base')).some((s) => s.competition === competition
          && rome(new Date(s.kickoffAt)).day === target)) {
          const events = await pool.run((s) => s.getOdds(competition, ['h2h', 'totals'], BOOKMAKERS));
          for (const fixture of missing) { const event = ports.matchEvent(events, fixture); if (event) await save('base', fixture, event, ['h2h', 'totals']); }
        }
        if (priced) leagueDone.add(`${competition}:${target}`);
      } catch (error) { if (error?.code !== 'odds_all_accounts_unavailable') fail(error); else return; }
    }
  };

  const openClosings = async (until) => {
    const done = new Set((await ports.snapshots('closing')).map((s) => s.matchId)), now = clock().getTime();
    const current = new Map((await ports.fixtures(new Date(now).toISOString(), new Date(until).toISOString())).map((f) => [f.matchId, f]));
    return (await ports.snapshots('early')).filter((s) => !done.has(s.matchId) && current.has(s.matchId) && (attempts.get(s.matchId) ?? 0) < 3)
      .map((s) => ({ ...s, kickoffAt: current.get(s.matchId).kickoffAt })).sort((a, b) => Date.parse(a.kickoffAt) - Date.parse(b.kickoffAt));
  };

  for (;;) {
    await runEarly();
    const targets = await openClosings(deadline + CLOSING_LEAD_MS);
    for (const t of targets.filter((x) => Date.parse(x.kickoffAt) - clock().getTime() <= CLOSING_LEAD_MS)) {
      if (Date.parse(t.kickoffAt) <= clock().getTime()) continue;
      attempts.set(t.matchId, (attempts.get(t.matchId) ?? 0) + 1);
      try {
        const event = await pool.run((s) => s.getEventOdds(t.competition, t.eventId, [CARDS], BOOKMAKERS));
        if (pinnacleCards(event)) { await save('closing', t, event, [CARDS]); summary.closing++; attempts.set(t.matchId, 3); }
      } catch (error) { fail(error); }
      if (attempts.get(t.matchId) === 3 && !(await ports.snapshots('closing')).some((s) => s.matchId === t.matchId)) summary.closingMissed++;
    }
    const now = clock(), wakes = (await openClosings(deadline + CLOSING_LEAD_MS)).map((t) => Math.max(now.getTime() + 60_000, Date.parse(t.kickoffAt) - CLOSING_LEAD_MS));
    const { hour } = rome(now);
    if (hour >= EARLY_HOUR) wakes.push(lastEarly + EARLY_RETRY_MS);
    else if (hour === EARLY_HOUR - 1 || wakes.length) wakes.push(now.getTime() + EARLY_RETRY_MS);
    const wake = Math.min(...wakes);
    if (!Number.isFinite(wake) || wake > deadline) {
      // Hold the slot until the next kickoff is close (or this run is full), so a handover never spins through empty runs.
      const next = (await openClosings(now.getTime() + HANDOVER_MS))[0];
      const hold = next ? Math.min(deadline, Date.parse(next.kickoffAt) - EARLY_RETRY_MS) - now.getTime() : 0;
      if (hold > 0) await sleep(hold);
      break;
    }
    await sleep(Math.max(1000, wake - now.getTime()));
  }
  const end = clock().getTime();
  summary.handover = (await openClosings(end + HANDOVER_MS)).length > 0;
  log(JSON.stringify({ event: 'card_odds_collection', protocol: PROTOCOL, activeScope: pool.activeScope(), ...summary }));
  return summary;
}

async function main() {
  const path = require('node:path'), fs = require('node:fs');
  if (process.env.CARD_ODDS_COLLECTION_ENABLED !== 'true') { console.log('Card odds collection disabled.'); return; }
  const { parseAccounts, createAccountPool } = require('./odds-account-pool');
  const accounts = parseAccounts();
  // The ledger's free quota probe uses these variables for any scope: with several accounts it would
  // record one key's balance under another scope.
  for (const name of ['ODDS_API_KEY', 'THE_ODDS_API_KEY', 'ODDS_API_ACCOUNTS_JSON']) delete process.env[name];
  const runtime = await require('./model-a-release-runtime').selectedRuntime(); // fails closed: no forecast from the wrong build
  if (path.basename(runtime) !== 'dist-model-a') throw new Error('card_odds_corrected_runtime_required');
  const dist = path.join(__dirname, '../dist');
  const { DatabaseService } = require(path.join(dist, 'db/DatabaseService'));
  const { OddsApiService } = require(path.join(dist, 'services/OddsApiService'));
  const { scoreFixtureCandidate } = require(path.join(dist, 'services/odds-provider/oddsProviderUtils'));
  const { verifiedBookmakerNames } = require(path.join(dist, 'research/ResearchFixtureOdds'));
  const { PredictionService } = require(path.join(runtime, 'services/PredictionService'));
  const { applyCalibrationToFlatProbabilities } = require(path.join(runtime, 'models/value/EnhancedMarketAnalysis'));
  const { operationalPredictionCodeHash } = require(path.join(runtime, 'services/CanonicalBetRecommendation'));
  const db = new DatabaseService({ skipSchemaBootstrap: true });
  const client = require('@libsql/client').createClient({ url: process.env.TURSO_DATABASE_URL, authToken: process.env.TURSO_AUTH_TOKEN });
  try {
    const services = [];
    const pool = createAccountPool({ accounts, store: db.oddsRequests, log: (x) => console.log(JSON.stringify(x)), createService: (key, store) => {
      // 'informational' keeps ODDS_API_RESERVE_CREDITS untouched on every key before moving to the next one.
      const service = new OddsApiService(key, { store, operation: 'card_protocol', priority: 'informational', allowNetwork: true, cacheMaxAgeMs: 60_000 });
      services.push(service); return service;
    } });
    const predictor = new PredictionService(db, undefined, { allowCalibrationRebuild: false });
    const ports = {
      fixtures: async (from, to) => (await client.execute({ sql: `SELECT match_id,competition,season,date,home_team_id,away_team_id,home_team_name,away_team_name FROM matches
        WHERE julianday(date)>julianday(?) AND julianday(date)<=julianday(?) AND home_goals IS NULL AND competition IN (${LEAGUES.map(() => '?').join(',')})`,
      args: [from, to, ...LEAGUES] })).rows.map((m) => ({ matchId: m.match_id, competition: m.competition, season: m.season, kickoffAt: new Date(m.date).toISOString(),
        homeTeamId: m.home_team_id, awayTeamId: m.away_team_id, home: m.home_team_name, away: m.away_team_name })),
      snapshots: async (phase) => (await client.execute({ sql: `SELECT match_id,odds_provider_match_id,competition,commence_time FROM odds_snapshots
        WHERE snapshot_id>=? AND snapshot_id<? AND julianday(commence_time)>julianday('now','-1 day')`, args: [`${PROTOCOL}:${phase}:`, `${PROTOCOL}:${phase};`] })).rows
        .map((s) => ({ matchId: s.match_id, eventId: s.odds_provider_match_id, competition: s.competition, kickoffAt: s.commence_time })),
      saveSnapshot: (row) => db.saveOddsSnapshot(row),
      compare: (event) => services[0].compareBookmakers(event),
      matchEvent: (events, f) => {
        const name = (team) => verifiedBookmakerNames.get(team) ?? team;
        const ranked = events.map((event) => ({ event, s: scoreFixtureCandidate(event, name(f.home), name(f.away), f.kickoffAt) }))
          .filter(({ event, s }) => s.straightTeamScore >= 1.8 && s.score > 0 && !s.warnings.includes('home_away_inverted_candidate')
            && Date.parse(event.commenceTime) === Date.parse(f.kickoffAt)).sort((a, b) => b.s.score - a.s.score);
        return ranked.length && !(ranked[1] && ranked[0].s.score - ranked[1].s.score < 0.15) ? ranked[0].event : null;
      },
      forecast: async (f) => {
        const ids = CARD_LINES.map((line) => `${PROTOCOL}:${f.matchId}:${line}`);
        if ((await client.execute({ sql: 'SELECT 1 FROM predictions WHERE prediction_id=?', args: [ids[0]] })).rows.length) return false;
        const result = await predictor.predict({ matchId: f.matchId, homeTeamId: f.homeTeamId, awayTeamId: f.awayTeamId, competition: f.competition, season: f.season },
          { sportingViewOnly: true, suppressProspective: true, recordAudit: false });
        const raw = result.probabilities.flatProbabilities, profile = await predictor.getCalibrationProfile(f.competition);
        const calibrated = applyCalibrationToFlatProbabilities(raw, profile.calibrationPoints, profile.nObservations, predictor.engine, profile.byFamily);
        const createdAt = new Date().toISOString();
        if (Date.parse(createdAt) >= Date.parse(f.kickoffAt)) throw new Error('card_forecast_after_kickoff');
        const rows = CARD_LINES.map((line, i) => ({ predictionId: ids[i], matchId: f.matchId, market: 'cards_total', selection: `cardsTotalOver${line}`,
          rawProbability: raw[`cardsTotalOver${line}`], calibratedProbability: calibrated[`cardsTotalOver${line}`],
          modelVersion: `APP-A-code:${operationalPredictionCodeHash()}`, source: PROTOCOL, evReason: 'missing_odds', snapshotType: 'protocol',
          sampleSizeAtTime: profile.nObservations, createdAt }));
        if (rows.some((r) => ![r.rawProbability, r.calibratedProbability].every((p) => Number.isFinite(p) && p > 0 && p < 1))) throw new Error('card_forecast_invalid');
        await db.appendPredictions(rows);
        return true;
      },
    };
    const summary = await collect({ pool, ports });
    if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `handover=${summary.handover}\n`);
    if (Object.keys(summary.errors).length) console.log(`::warning title=Card odds::${JSON.stringify(summary.errors)}`);
    if (summary.errors.odds_all_accounts_unavailable) process.exitCode = 1;
  } finally { client.close(); await db.close(); }
}

module.exports = { BOOKMAKERS, CARDS, LEAGUES, PROTOCOL, collect, nextDay, pinnacleCards, rome, snapshotId };
if (require.main === module) main().catch((error) => {
  console.error(/^[a-z][a-z0-9_]{0,80}$/.test(error?.message ?? '') ? error.message : 'card_odds_collection_failed'); process.exitCode = 1;
});
