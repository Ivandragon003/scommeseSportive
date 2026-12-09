'use strict';
// Read-only extraction for the missing-xG study. TURSO_WATCHDOG_READONLY_TOKEN, SELECT only.
// Writes per-match input to artifacts/model-a-missing-xg/input.json (git-ignored) and prints aggregates only.
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../../..');
const OUT_DIR = path.join(ROOT, 'artifacts/model-a-missing-xg');
const TOP5 = ['Serie A', 'Premier League', 'La Liga', 'Bundesliga', 'Ligue 1'];

function env(name) {
  if (process.env[name]) return process.env[name];
  const match = fs.readFileSync(path.join(ROOT, '.env'), 'utf8').match(new RegExp(`^${name}='?([^'\r\n]*)`, 'm'));
  if (!match) throw new Error(`${name} missing`);
  return match[1];
}

async function main() {
  const { createClient } = require(path.join(ROOT, 'backend/node_modules/@libsql/client'));
  const client = createClient({ url: env('TURSO_DATABASE_URL'), authToken: env('TURSO_WATCHDOG_READONLY_TOKEN') });
  const select = async (sql, args = []) => {
    if (!/^\s*(SELECT|WITH)\b/i.test(sql)) throw new Error('read-only audit');
    return (await client.execute({ sql, args })).rows;
  };
  const marks = TOP5.map(() => '?').join(',');
  const rows = await select(`SELECT match_id, competition, season, date, home_team_id, away_team_id,
      home_goals, away_goals, home_xg, away_xg, source
    FROM matches WHERE competition IN (${marks}) AND home_goals IS NOT NULL AND away_goals IS NOT NULL
      AND date >= '2022-07-01' ORDER BY date`, TOP5);
  const input = rows.map(r => ({ id: r.match_id, competition: r.competition, season: r.season, date: new Date(r.date).toISOString(),
    home: r.home_team_id, away: r.away_team_id, hg: Number(r.home_goals), ag: Number(r.away_goals),
    hx: r.home_xg == null ? null : Number(r.home_xg), ax: r.away_xg == null ? null : Number(r.away_xg), source: r.source }));
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(path.join(OUT_DIR, 'input.json'), JSON.stringify(input));

  const has = r => Number.isFinite(r.hx) && Number.isFinite(r.ax) && r.hx >= 0 && r.ax >= 0;
  const zero = r => r.hx === 0 && r.ax === 0;
  const coverage = {};
  for (const league of TOP5) {
    const all = input.filter(r => r.competition === league);
    const window = since => { const s = all.filter(r => r.date >= since); return { completed: s.length, withXg: s.filter(has).length,
      withoutXg: s.filter(r => !has(r)).length, zeroZeroXg: s.filter(zero).length,
      lastWithXg: s.filter(has).map(r => r.date.slice(0, 10)).pop() ?? null }; };
    coverage[league] = { since20260801: window('2026-08-01'), since20261101: window('2026-11-01'), since20261106: window('2026-11-06') };
  }
  // Teams of the current season and their last match with xG.
  const teamGap = {};
  for (const league of TOP5) {
    const cur = input.filter(r => r.competition === league && r.date >= '2026-08-01');
    const teams = [...new Set(cur.flatMap(r => [r.home, r.away]))];
    const missingRun = teams.map(t => { const ms = cur.filter(r => r.home === t || r.away === t); let k = 0; for (let i = ms.length - 1; i >= 0 && !has(ms[i]); i--) k++; return k; });
    teamGap[league] = { teams: teams.length, recentMatchesWithoutXgPerTeam: { min: Math.min(...missingRun), max: Math.max(...missingRun),
      mean: +(missingRun.reduce((a, b) => a + b, 0) / missingRun.length).toFixed(2) } };
  }
  // Latest persisted fit per competition (training size and partner presence); params blob read as JSON only.
  const fits = {};
  for (const league of TOP5) {
    const [fit] = await select(`SELECT fitted_at, training_matches, params_json FROM model_params WHERE competition = ? ORDER BY fitted_at DESC LIMIT 1`, [league]);
    if (!fit) { fits[league] = null; continue; }
    const params = JSON.parse(fit.params_json);
    const p = params.poissonXg;
    fits[league] = { fittedAt: fit.fitted_at, trainingMatches: Number(fit.training_matches),
      poissonXg: p ? { leagueXG: +Number(p.leagueXG).toFixed(4), levelScale: +Number(p.levelScale).toFixed(4), homeAdv: +Number(p.homeAdv).toFixed(4),
        teamsWithRates: Object.keys(p.attackRate ?? {}).length } : null };
  }
  const summary = { generatedAt: new Date().toISOString(), totalRows: input.length, coverage, teamGap, fits };
  fs.writeFileSync(path.join(OUT_DIR, 'db-coverage.json'), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary, null, 2));
}
main().catch(e => { console.error(e.message); process.exit(1); });
