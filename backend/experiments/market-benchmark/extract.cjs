'use strict';
// Builds the local model-versus-market dataset. Database access is read-only (single SELECT statements,
// TURSO_WATCHDOG_READONLY_TOKEN). Output goes to artifacts/ (git-ignored): it contains per-match rows.
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

const ROOT = path.resolve(__dirname, '../../..');
const LEAGUES = { 'Serie A': 'I1', 'Premier League': 'E0', 'La Liga': 'SP1', Bundesliga: 'D1', 'Ligue 1': 'F1' };
const SCORE_KEYS = ['homeWin', 'draw', 'awayWin', 'over05', 'under05', 'over15', 'under15', 'over25', 'under25',
  'over35', 'under35', 'over45', 'under45', 'btts', 'bttsNo'];
const PRICE_COLUMNS = {
  avgOpen: ['AvgH', 'AvgD', 'AvgA', 'Avg>2.5', 'Avg<2.5'], avgClose: ['AvgCH', 'AvgCD', 'AvgCA', 'AvgC>2.5', 'AvgC<2.5'],
  b365Open: ['B365H', 'B365D', 'B365A', 'B365>2.5', 'B365<2.5'], b365Close: ['B365CH', 'B365CD', 'B365CA', 'B365C>2.5', 'B365C<2.5'],
  pinOpen: ['PSH', 'PSD', 'PSA', 'P>2.5', 'P<2.5'], pinClose: ['PSCH', 'PSCD', 'PSCA', 'PC>2.5', 'PC<2.5'],
};
const OUTCOMES = ['homeWin', 'draw', 'awayWin', 'over25', 'under25'];

function env(name) {
  if (process.env[name]) return process.env[name];
  const text = fs.readFileSync(path.join(ROOT, '.env'), 'utf8');
  const match = text.match(new RegExp(`^${name}='?([^'\\r\\n]*)`, 'm'));
  if (!match) throw new Error(`${name} missing`);
  return match[1];
}

function readOnlyClient() {
  const { createClient } = require(path.join(ROOT, 'backend/node_modules/@libsql/client'));
  const client = createClient({ url: env('TURSO_DATABASE_URL'), authToken: env('TURSO_WATCHDOG_READONLY_TOKEN') });
  return {
    async select(sql, args = []) {
      if (!/^\s*SELECT\b/i.test(sql) || /;\s*\S/.test(sql)) throw new Error('read-only: SELECT only');
      return (await client.execute({ sql, args })).rows;
    },
    close: () => client.close(),
  };
}

function parseCsv(text) {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/).filter(Boolean);
  const header = lines[0].split(',');
  return lines.slice(1).map((line) => Object.fromEntries(line.split(',').map((value, i) => [header[i], value])));
}

const price = (value) => { const n = Number(value); return Number.isFinite(n) && n > 1 ? n : null; };
const csvDate = (value) => { const [d, m, y] = value.split('/'); return `${y.length === 2 ? `20${y}` : y}-${m}-${d}`; };
const shift = (iso, days) => new Date(Date.parse(`${iso}T00:00:00Z`) + days * 864e5).toISOString().slice(0, 10);

async function loadPredictions(file) {
  const out = new Map();
  for await (const line of readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity })) {
    if (!line) continue;
    const row = JSON.parse(line);
    const flat = row.probabilities.flatProbabilities;
    out.set(row.matchId, { forecastAt: row.forecastAt, raw: SCORE_KEYS.map((key) => flat[key]) });
  }
  return out;
}

async function main() {
  const predictionsFile = process.argv[2] ?? path.join(ROOT, 'artifacts/a-followup/baseline/strict-corrected-predictions.jsonl');
  const output = process.argv[3] ?? path.join(ROOT, 'artifacts/market-benchmark/dataset.jsonl');
  const predictions = await loadPredictions(predictionsFile);
  const db = readOnlyClient();
  const rows = [], excluded = {};
  const exclude = (reason) => { excluded[reason] = (excluded[reason] ?? 0) + 1; };
  try {
    for (const [competition, code] of Object.entries(LEAGUES)) {
      const csvs = await db.select('SELECT season_start, csv FROM football_data_verified_csv WHERE league_code = ?', [code]);
      for (const { season_start: start, csv } of csvs) {
        const season = `${start}/${start + 1}`;
        const sheet = parseCsv(String(csv));
        const matches = await db.select(`SELECT match_id, date, home_goals, away_goals, fd_odds_json FROM matches
          WHERE competition = ? AND season = ? AND home_goals IS NOT NULL AND away_goals IS NOT NULL`, [competition, season]);
        for (const match of matches) {
          const stored = match.fd_odds_json ? JSON.parse(String(match.fd_odds_json)) : null;
          if (!stored?.closing?.homeWin) { exclude('no_football_data_odds'); continue; }
          if (stored.orientation) { exclude('source_orientation_exception'); continue; }
          const day = String(match.date).slice(0, 10);
          const keys = ['homeWin', 'draw', 'awayWin'];
          // The stored sheet came from this CSV row: identify it by date (±1 day) and exact average prices.
          const candidates = sheet.filter((r) => [day, shift(day, -1), shift(day, 1)].includes(csvDate(r.Date))
            && keys.every((k, i) => price(r[PRICE_COLUMNS.avgClose[i]]) === stored.closing[k])
            && keys.every((k, i) => price(r[PRICE_COLUMNS.avgOpen[i]]) === stored.opening?.[k]));
          if (candidates.length !== 1) { exclude(candidates.length ? 'ambiguous_csv_row' : 'csv_row_not_found'); continue; }
          const csvRow = candidates[0];
          if (Number(csvRow.FTHG) !== Number(match.home_goals) || Number(csvRow.FTAG) !== Number(match.away_goals)) {
            exclude('score_mismatch_understat_vs_csv'); continue;
          }
          const prices = Object.fromEntries(Object.entries(PRICE_COLUMNS).map(([book, columns]) =>
            [book, Object.fromEntries(columns.map((column, i) => [OUTCOMES[i], price(csvRow[column])]))]));
          const prediction = predictions.get(String(match.match_id));
          rows.push({
            matchId: String(match.match_id), competition, season, kickoffAt: String(match.date),
            homeGoals: Number(match.home_goals), awayGoals: Number(match.away_goals), prices,
            model: prediction ? { forecastAt: prediction.forecastAt, raw: prediction.raw } : null,
          });
        }
      }
    }
  } finally { db.close(); }
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  const summary = { rows: rows.length, withModel: rows.filter((r) => r.model).length, excluded, scoreKeys: SCORE_KEYS };
  fs.writeFileSync(output.replace(/\.jsonl$/, '.summary.json'), JSON.stringify(summary, null, 2) + '\n');
  console.log(JSON.stringify(summary));
}

if (require.main === module) main().catch((error) => { console.error(String(error.message).slice(0, 300)); process.exitCode = 1; });
module.exports = { SCORE_KEYS };
