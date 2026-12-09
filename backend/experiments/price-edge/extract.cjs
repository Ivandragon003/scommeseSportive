'use strict';
// Read-only export of the stored football-data CSVs (5 leagues) into artifacts/price-edge/ (git-ignored).
// Uses TURSO_WATCHDOG_READONLY_TOKEN and single SELECT statements only.
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../../..');
const LEAGUES = { I1: 'Serie A', E0: 'Premier League', SP1: 'La Liga', D1: 'Bundesliga', F1: 'Ligue 1' };
const OUT_1X2 = ['H', 'D', 'A'];
const OUT_OU = ['>2.5', '<2.5'];
// Opening prefix -> closing prefix. Over/Under 2.5 is published only for these three sources.
const BOOKS_1X2 = { PS: 'PSC', B365: 'B365C', BW: 'BWC', WH: 'WHC', IW: 'IWC', VC: 'VCC', '1XB': '1XBC', BV: 'BVC',
  BMGM: 'BMGMC', CL: 'CLC', LB: 'LBC', BFD: 'BFDC', Avg: 'AvgC', Max: 'MaxC' };
const BOOKS_OU = { P: 'PC', B365: 'B365C', Avg: 'AvgC', Max: 'MaxC' };

function env(name) {
  if (process.env[name]) return process.env[name];
  const match = fs.readFileSync(path.join(ROOT, '.env'), 'utf8').match(new RegExp(`^${name}='?([^'\\r\\n]*)`, 'm'));
  if (!match) throw new Error(`${name} missing`);
  return match[1];
}

const price = (value) => { const n = Number(value); return Number.isFinite(n) && n > 1 ? n : null; };

async function main() {
  const output = process.argv[2] ?? path.join(ROOT, 'artifacts/price-edge/rows.jsonl');
  const { createClient } = require(path.join(ROOT, 'backend/node_modules/@libsql/client'));
  const client = createClient({ url: env('TURSO_DATABASE_URL'), authToken: env('TURSO_WATCHDOG_READONLY_TOKEN') });
  const rows = [];
  try {
    const sql = `SELECT league_code, season_start, csv FROM football_data_verified_csv WHERE league_code IN (${Object.keys(LEAGUES).map(() => '?').join(',')})`;
    for (const record of (await client.execute({ sql, args: Object.keys(LEAGUES) })).rows) {
      const lines = String(record.csv).replace(/^﻿/, '').split(/\r?\n/).filter(Boolean);
      const header = lines[0].split(',');
      for (const line of lines.slice(1)) {
        const r = Object.fromEntries(line.split(',').map((value, i) => [header[i], value]));
        if (r.FTHG === '' || r.FTAG === '' || r.FTHG === undefined) continue;
        const [d, m, y] = r.Date.split('/');
        const book = (map, outcomes) => Object.fromEntries(Object.entries(map).map(([open, close]) => [open, {
          open: outcomes.map((o) => price(r[`${open}${o}`])), close: outcomes.map((o) => price(r[`${close}${o}`])),
        }]));
        rows.push({ league: LEAGUES[record.league_code], season: `${record.season_start}/${Number(record.season_start) + 1}`,
          date: `${y.length === 2 ? `20${y}` : y}-${m}-${d}`, home: r.HomeTeam, away: r.AwayTeam,
          homeGoals: Number(r.FTHG), awayGoals: Number(r.FTAG), x12: book(BOOKS_1X2, OUT_1X2), ou25: book(BOOKS_OU, OUT_OU) });
      }
    }
  } finally { client.close(); }
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  console.log(JSON.stringify({ rows: rows.length, output: path.relative(ROOT, output) }));
}

if (require.main === module) main().catch((error) => { console.error(String(error.message).slice(0, 300)); process.exitCode = 1; });
