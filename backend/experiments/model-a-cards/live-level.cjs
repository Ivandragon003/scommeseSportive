'use strict';
// Level check of the corrected runtime on recent matches whose cards are not in the database yet.
// Copies the input tables with the read-only token, runs the real PredictionService on the copy and compares expected booking points with
// the public football-data CSVs. No writes; per-match rows stay in artifacts/model-a-cards/.
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.resolve(__dirname, '../../..');
const DIST = path.join(ROOT, 'backend', process.env.LEVEL_DIST ?? 'dist-model-a');
const env = (name) => process.env[name] ?? fs.readFileSync(path.join(ROOT, '.env'), 'utf8').match(new RegExp(`^${name}='?([^'\r\n]*)`, 'm'))?.[1];
const CODES = { 'Serie A': 'I1', 'Premier League': 'E0', 'La Liga': 'SP1', Bundesliga: 'D1', 'Ligue 1': 'F1' };
const TABLES = ['matches', 'teams', 'referees', 'model_params'];
const FROM = process.argv[2] ?? '2026-11-05', TO = process.argv[3] ?? '2026-12-10';

// The site asks for at most two automated downloads a week: reuse the local copy for 84 hours.
async function cachedCsv(code) {
  const file = path.join(ROOT, 'artifacts/model-a-cards/csv', `${code}-2627.csv`);
  if (fs.existsSync(file) && Date.now() - fs.statSync(file).mtimeMs < 84 * 3600_000) return fs.readFileSync(file, 'utf8');
  const response = await fetch(`https://football-data.co.uk/mmz4281/2627/${code}.csv`, { redirect: 'error', signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw new Error(`csv_${code}_${response.status}`);
  const text = await response.text();
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text);
  return text;
}

async function main() {
  const url = env('TURSO_DATABASE_URL'), token = env('TURSO_WATCHDOG_READONLY_TOKEN');
  if (!url || !token) throw new Error('read-only credentials missing');
  const { DatabaseService } = require(path.join(DIST, 'db/DatabaseService'));
  const { PredictionService } = require(path.join(DIST, 'services/PredictionService'));
  const { parseFootballDataCsv, canonicalTeamName } = require(path.join(DIST, 'services/FootballDataService'));
  const { createClient } = require(path.join(ROOT, 'backend/node_modules/@libsql/client'));
  const client = createClient({ url, authToken: token });
  const matches = (await client.execute({ sql: `SELECT match_id,date,competition,season,home_team_id,away_team_id,home_team_name,away_team_name,
    home_yellow_cards FROM matches WHERE date>=? AND date<? AND competition IN ('Serie A','Premier League','La Liga','Bundesliga','Ligue 1')
    AND home_goals IS NOT NULL ORDER BY date`, args: [FROM, TO] })).rows;
  // PredictionService expects a writable connection (it sets a PRAGMA at start). Give it a throwaway local
  // copy of the tables it reads instead of any remote write permission.
  const local = path.join(ROOT, 'artifacts/model-a-cards/live-level.db');
  fs.mkdirSync(path.dirname(local), { recursive: true });
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(local + suffix, { force: true });
  const copy = createClient({ url: `file:${local}` });
  for (const { name, sql } of (await client.execute("SELECT name,sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND sql IS NOT NULL")).rows) {
    await copy.execute(sql).catch((error) => { if (TABLES.includes(name)) throw error; });
  }
  for (const table of TABLES) {
    for (let last = 0; ;) {
      const page = await client.execute({ sql: `SELECT rowid AS _rid,* FROM ${table} WHERE rowid>? ORDER BY rowid LIMIT 500`, args: [last] });
      if (!page.rows.length) break;
      const columns = page.columns.filter((c) => c !== '_rid');
      await copy.batch(page.rows.map((row) => ({ sql: `INSERT INTO ${table}(${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`,
        args: columns.map((c) => row[c]) })), 'write');
      last = Number(page.rows[page.rows.length - 1]._rid);
    }
  }
  client.close(); copy.close();
  process.env.TURSO_DATABASE_URL = `file:${local}`;
  process.env.TURSO_AUTH_TOKEN = 'local-copy';
  const observed = new Map();
  for (const [league, code] of Object.entries(CODES)) {
    for (const r of parseFootballDataCsv(await cachedCsv(code))) {
      const cards = [r.homeYellowCards ?? r.homeYellow, r.awayYellowCards ?? r.awayYellow, r.homeRedCards ?? r.homeRed, r.awayRedCards ?? r.awayRed];
      if (cards.every((v) => Number.isFinite(v))) observed.set([league, r.date, canonicalTeamName(r.homeTeam), canonicalTeamName(r.awayTeam)].join('|'),
        cards[0] + cards[1] + 2 * (cards[2] + cards[3]));
    }
  }
  const database = new DatabaseService({ skipSchemaBootstrap: true });
  // Optional: refresh the copied team averages with the code under test, as the next import will do.
  if (process.env.LEVEL_RECOMPUTE === 'true') await database.recomputeTeamAveragesBatch([...new Set(matches.flatMap((m) => [m.home_team_id, m.away_team_id]))]);
  const service = new PredictionService(database);
  const rows = []; let unmatched = 0; const errors = {};
  for (const m of matches) {
    if (m.home_yellow_cards !== null) continue; // already seen by the team averages
    const bp = observed.get([m.competition, String(m.date).slice(0, 10), canonicalTeamName(m.home_team_name), canonicalTeamName(m.away_team_name)].join('|'));
    if (bp === undefined) { unmatched++; continue; }
    try {
      const result = await service.predict({ matchId: m.match_id, homeTeamId: m.home_team_id, awayTeamId: m.away_team_id,
        competition: m.competition, season: m.season }, { sportingViewOnly: true, suppressProspective: true, recordAudit: false });
      rows.push({ matchId: m.match_id, league: m.competition, bp, mu: result.probabilities.cards.expectedTotalCards,
        r: Math.max(3, result.probabilities.cards.negBinParams.r * 0.82) });
    } catch (error) { errors[error.message] = (errors[error.message] ?? 0) + 1; }
  }
  const out = path.join(ROOT, 'artifacts/model-a-cards'); fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, `live-level-${path.basename(DIST)}.jsonl`), rows.map((r) => JSON.stringify(r)).join('\n'));
  const { negBinOver } = require(path.join(DIST, 'models/utils/MathUtils'));
  const summary = (list) => {
    const n = list.length, mean = (f) => list.reduce((s, x) => s + f(x), 0) / n;
    const mu = mean((x) => x.mu), bp = mean((x) => x.bp), d = mean((x) => x.bp - x.mu);
    const se = Math.sqrt(mean((x) => (x.bp - x.mu - d) ** 2) / (n - 1));
    const ll = mean((x) => [3.5, 4.5, 5.5, 6.5].reduce((s, l) => { const p = negBinOver(l, x.mu, x.r); return s - Math.log(x.bp > l ? p : 1 - p); }, 0) / 4);
    return { n, predicted: +mu.toFixed(3), observed: +bp.toFixed(3), gapPct: +((mu / bp - 1) * 100).toFixed(1),
      predictedOverObservedCi95: [bp - 1.96 * se, bp + 1.96 * se].reverse().map((o) => +((mu / o - 1) * 100).toFixed(1)), logLoss: +ll.toFixed(4) };
  };
  console.log(JSON.stringify({ dist: path.basename(DIST), window: [FROM, TO], completed: matches.length, unmatched, errors,
    total: rows.length > 1 ? summary(rows) : null,
    byLeague: Object.fromEntries(Object.keys(CODES).map((l) => [l, rows.filter((r) => r.league === l)]).filter(([, l]) => l.length > 1).map(([k, l]) => [k, summary(l)])) }, null, 1));
  process.exit(0);
}
main().catch((error) => { console.error(error.message); process.exit(1); });
