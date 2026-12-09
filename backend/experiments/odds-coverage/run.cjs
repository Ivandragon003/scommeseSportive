'use strict';
// Read-only coverage audit of real bookmaker quotes for the less efficient markets
// (cards, team shots, player props). Uses TURSO_WATCHDOG_READONLY_TOKEN and SELECT only.
// Per-match rows go to artifacts/odds-coverage/ (git-ignored); only aggregates are printed.
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../../..');
const OUT_DIR = path.join(ROOT, 'artifacts/odds-coverage');
const TOP5 = ['Serie A', 'Premier League', 'La Liga', 'Bundesliga', 'Ligue 1'];
const SPORT_KEYS = { soccer_italy_serie_a: 'Serie A', soccer_epl: 'Premier League', soccer_spain_la_liga: 'La Liga',
  soccer_germany_bundesliga: 'Bundesliga', soccer_france_ligue_one: 'Ligue 1' };
// Sources that are not real bookmaker prices, or carry a misattributed bookmaker label.
const EXCLUDED_SOURCE = /model|synthetic|estimated|the_odds_api_bulk_eurobet/;
const MARKETS = ['cards_total', 'shots_team', 'sot_team', 'player_shots', 'player_sot', 'player_scorer'];
const LABELS = { cards_total: 'Cartellini totali (booking points)', shots_team: 'Tiri totali di squadra',
  sot_team: 'Tiri in porta di squadra', player_shots: 'Tiri giocatore', player_sot: 'Tiri in porta giocatore',
  player_scorer: 'Marcatore anytime' };

function env(name) {
  if (process.env[name]) return process.env[name];
  const match = fs.readFileSync(path.join(ROOT, '.env'), 'utf8').match(new RegExp(`^${name}='?([^'\\r\\n]*)`, 'm'));
  if (!match) throw new Error(`${name} missing`);
  return match[1];
}

// Snapshot keys (app odds mapping) -> market group. Yellow-only lines are kept apart from booking points.
function snapshotGroup(key) {
  if (/^cards_total_(over|under)_/.test(key)) return 'cards_total';
  if (/^shots_total_(over|under)_/.test(key)) return 'shots_team';
  if (/^sot_total_(over|under)_/.test(key)) return 'sot_team';
  if (key.startsWith('player_shots_')) return 'player_shots';
  if (key.startsWith('player_sot_')) return 'player_sot';
  if (key.startsWith('player_goals_')) return 'player_scorer';
  return null;
}
// The Odds API event market keys -> market group.
function providerGroup(key) {
  if (key === 'alternate_totals_cards') return 'cards_total';
  if (key === 'player_shots') return 'player_shots';
  if (key === 'player_shots_on_target') return 'player_sot';
  if (key === 'player_goal_scorer_anytime') return 'player_scorer';
  return null;
}

const minutes = (later, earlier) => (Date.parse(later) - Date.parse(earlier)) / 60000;

async function main() {
  const { createClient } = require(path.join(ROOT, 'backend/node_modules/@libsql/client'));
  const client = createClient({ url: env('TURSO_DATABASE_URL'), authToken: env('TURSO_WATCHDOG_READONLY_TOKEN') });
  const select = async (sql, args = []) => {
    if (!/^\s*(SELECT|WITH)\b/i.test(sql)) throw new Error('read-only audit');
    return (await client.execute({ sql, args })).rows;
  };
  // key -> { matchId, competition, kickoff, markets: { group: { quotes:[{at, bookmakers}] } } }
  const events = new Map();
  const touch = (key, base) => {
    if (!events.has(key)) events.set(key, { ...base, markets: {} });
    const event = events.get(key);
    for (const [field, value] of Object.entries(base)) if (value && !event[field]) event[field] = value;
    return event;
  };
  const addQuote = (event, group, at, bookmakers, origin) => {
    const entry = event.markets[group] ??= { captures: [] };
    entry.captures.push({ at, bookmakers: [...bookmakers].sort(), origin });
  };
  try {
    // 1. App and bulk snapshots (March 2026 onwards).
    for (const row of await select(`SELECT match_id, odds_provider_match_id, competition, commence_time, captured_at, source,
        used_synthetic_odds, all_bookmaker_odds_json, live_selected_odds_json, selected_bookmaker_name FROM odds_snapshots`)) {
      if (EXCLUDED_SOURCE.test(String(row.source)) || Number(row.used_synthetic_odds) === 1) continue;
      if (!TOP5.includes(row.competition)) continue;
      const groups = new Map();
      const all = JSON.parse(row.all_bookmaker_odds_json || '{}');
      for (const [book, odds] of Object.entries(all)) {
        for (const key of Object.keys(odds || {})) { const g = snapshotGroup(key); if (g) (groups.get(g) ?? groups.set(g, new Set()).get(g)).add(book); }
      }
      for (const key of Object.keys(JSON.parse(row.live_selected_odds_json || '{}'))) {
        const g = snapshotGroup(key);
        if (g) (groups.get(g) ?? groups.set(g, new Set()).get(g)).add(row.selected_bookmaker_name || 'selected');
      }
      if (!groups.size) continue;
      const providerId = row.odds_provider_match_id ? String(row.odds_provider_match_id).replace(/^odds_/, '') : null;
      const event = touch(row.match_id || `odds_${providerId}`, { matchId: row.match_id, providerId,
        competition: row.competition, kickoff: row.commence_time });
      for (const [g, books] of groups) addQuote(event, g, row.captured_at, books, 'odds_snapshots');
    }
    // 2. Nightly provider cache (latest fetch per event, from late October 2026).
    const providerToMatch = new Map();
    for (const row of await select(`SELECT json_extract(snapshot_json,'$.providerEventId') provider,
        json_extract(snapshot_json,'$.forecast.matchId') match_id FROM research_inputs`)) {
      if (row.provider && row.match_id) providerToMatch.set(String(row.provider).replace(/^odds_/, ''), row.match_id);
    }
    for (const row of await select(`SELECT c.data_json, c.fetched_at, r.endpoint FROM smart_odds_cache c
        JOIN smart_odds_requests r ON r.id = c.request_id WHERE r.endpoint LIKE '%/events/%/odds'`)) {
      const data = JSON.parse(row.data_json);
      const competition = SPORT_KEYS[data.sport_key];
      if (!competition) continue;
      const groups = new Map();
      for (const book of data.bookmakers ?? []) {
        for (const market of book.markets ?? []) {
          const g = providerGroup(market.key);
          if (g && market.outcomes?.length) (groups.get(g) ?? groups.set(g, new Set()).get(g)).add(book.key);
        }
      }
      if (!groups.size) continue;
      const matchId = providerToMatch.get(data.id) ?? null;
      const event = touch(matchId || `odds_${data.id}`, { matchId, providerId: data.id, competition, kickoff: data.commence_time });
      for (const [g, books] of groups) addQuote(event, g, row.fetched_at, books, 'nightly_cache');
    }

    // Match results and pre-kickoff model predictions.
    const matchIds = [...events.values()].map((e) => e.matchId).filter(Boolean);
    const results = new Map();
    const predictions = new Map();
    for (let i = 0; i < matchIds.length; i += 200) {
      const chunk = matchIds.slice(i, i + 200);
      const marks = chunk.map(() => '?').join(',');
      for (const row of await select(`SELECT match_id, date, home_yellow_cards, away_yellow_cards, home_red_cards, away_red_cards,
          home_shots, away_shots, home_shots_on_target, away_shots_on_target, instr(raw_json,'"rosters"')>0 AS rosters
          FROM matches WHERE match_id IN (${marks})`, chunk)) results.set(row.match_id, row);
      for (const row of await select(`SELECT match_id, market, min(created_at) first_at FROM predictions
          WHERE match_id IN (${marks}) GROUP BY 1,2`, chunk)) {
        (predictions.get(row.match_id) ?? predictions.set(row.match_id, {}).get(row.match_id))[row.market] = row.first_at;
      }
      for (const row of await select(`SELECT json_extract(snapshot_json,'$.forecast.matchId') match_id,
          min(json_extract(snapshot_json,'$.forecast.forecastAt')) first_at FROM research_inputs
          WHERE json_extract(snapshot_json,'$.forecast.matchId') IN (${marks}) GROUP BY 1`, chunk)) {
        const p = predictions.get(row.match_id) ?? predictions.set(row.match_id, {}).get(row.match_id);
        p.research_forecast = row.first_at; // A baseline carries cards and team-shots probabilities
      }
    }
    const predictionMarkets = { cards_total: ['yellow_cards', 'research_forecast'], shots_team: ['shots', 'research_forecast'],
      sot_team: ['shots_ot', 'research_forecast'], player_shots: ['player_shots'], player_sot: ['player_shots_ot'],
      player_scorer: ['player_goals'] };
    const hasResult = (group, m) => {
      if (!m) return false;
      if (group === 'cards_total') return m.home_yellow_cards != null && m.away_yellow_cards != null && m.home_red_cards != null && m.away_red_cards != null;
      if (group === 'shots_team') return m.home_shots != null && m.away_shots != null;
      if (group === 'sot_team') return m.home_shots_on_target != null && m.away_shots_on_target != null;
      return Number(m.rosters) === 1; // player outcomes come from Understat match rosters
    };

    const rows = [];
    for (const [key, event] of events) {
      const kickoff = results.get(event.matchId)?.date ?? event.kickoff;
      for (const group of MARKETS) {
        const entry = event.markets[group];
        if (!entry) continue;
        const pre = entry.captures.filter((c) => minutes(kickoff, c.at) > 0);
        if (!pre.length) continue; // only quotes captured before kickoff are playable evidence
        const last = pre.reduce((a, b) => (Date.parse(a.at) > Date.parse(b.at) ? a : b));
        const firstPrediction = predictionMarkets[group].map((m) => predictions.get(event.matchId)?.[m]).filter(Boolean)
          .filter((at) => minutes(kickoff, at) > 0);
        rows.push({ key, matchId: event.matchId, competition: event.competition, month: String(kickoff).slice(0, 7), group,
          captures: pre.length, minutesBeforeKickoffLast: Math.round(minutes(kickoff, last.at)),
          bookmakers: [...new Set(pre.flatMap((c) => c.bookmakers))], origin: [...new Set(pre.map((c) => c.origin))],
          prediction: firstPrediction.length > 0, result: hasResult(group, results.get(event.matchId)) });
      }
    }
    fs.mkdirSync(OUT_DIR, { recursive: true });
    fs.writeFileSync(path.join(OUT_DIR, 'rows.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n'));

    // Provider credits by month and operation (charged, not reserved).
    const credits = await select(`SELECT q.month, q.operation, count(*) requests, sum(s.charged_credits) charged,
        sum(q.expected_credits) reserved FROM smart_odds_requests q LEFT JOIN smart_odds_results s ON s.request_id = q.id
        GROUP BY 1,2 ORDER BY 1,2`);
    const extraEvents = await select(`SELECT q.month, count(*) events, sum(s.charged_credits) charged FROM smart_odds_requests q
        JOIN smart_odds_results s ON s.request_id = q.id WHERE q.operation = 'nightly_extra' AND s.status = 'SUCCESS' GROUP BY 1`);
    const budgets = await select('SELECT month, account_scope, measured_used, measured_remaining FROM smart_odds_budgets ORDER BY month, account_scope');
    const fixtures = await select(`SELECT substr(date,1,7) month, count(*) n FROM matches WHERE competition IN (${TOP5.map(() => '?').join(',')})
        AND date >= '2025-08-01' AND date < '2026-08-01' GROUP BY 1 ORDER BY 1`, TOP5);
    const summary = summarize(rows, { credits, extraEvents, budgets, fixtures });
    fs.writeFileSync(path.join(OUT_DIR, 'summary.json'), JSON.stringify(summary, null, 2));
    process.stdout.write(JSON.stringify(summary, null, 2));
  } finally {
    client.close();
  }
}

function groupCount(list, keyFn, valueFn) {
  const groups = list.reduce((acc, r) => { (acc[keyFn(r)] ??= []).push(r); return acc; }, {});
  return Object.fromEntries(Object.entries(groups).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, valueFn(v)]));
}

function summarize(rows, extra) {
  const by = (keyFn) => rows.reduce((acc, r) => { const k = keyFn(r); (acc[k] ??= []).push(r); return acc; }, {});
  const count = (list) => ({ matches: list.length, linked: list.filter((r) => r.matchId).length,
    withPrediction: list.filter((r) => r.prediction).length, withResult: list.filter((r) => r.result).length,
    useful: list.filter((r) => r.prediction && r.result).length });
  const markets = {};
  for (const [group, list] of Object.entries(by((r) => r.group))) {
    const lastMinutes = list.map((r) => r.minutesBeforeKickoffLast).sort((a, b) => a - b);
    const bookCount = {};
    for (const r of list) for (const b of r.bookmakers.map((x) => x.toLowerCase().replace(/[^a-z0-9]/g, ''))) bookCount[b] = (bookCount[b] ?? 0) + 1;
    markets[group] = { label: LABELS[group], ...count(list),
      byLeague: groupCount(list, (r) => r.competition, count),
      byMonth: groupCount(list, (r) => r.month, count),
      byLeagueMonth: groupCount(list, (r) => `${r.month} ${r.competition}`, (v) => v.length),
      lastCaptureMinutesBeforeKickoff: { median: lastMinutes[Math.floor(lastMinutes.length / 2)] ?? null,
        within60: lastMinutes.filter((m) => m <= 60).length, within15: lastMinutes.filter((m) => m <= 15).length },
      multipleCaptures: list.filter((r) => r.captures > 1).length,
      bookmakers: Object.entries(bookCount).sort((a, b) => b[1] - a[1]).slice(0, 8) };
  }
  return { generatedAt: new Date().toISOString(), markets, ...extra };
}

main().catch((error) => { console.error(error.message); process.exit(1); });
