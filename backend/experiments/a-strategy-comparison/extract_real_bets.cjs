'use strict';
// Analysis 1 of PROTOCOLLO-CLV-FREQUENZA.md, extraction step. Read-only: single SELECT statements with
// TURSO_WATCHDOG_READONLY_TOKEN. Writes per-bet rows to artifacts/ (git-ignored).
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../../..');
const LEAGUES = { 'Serie A': 'I1', 'Premier League': 'E0', 'La Liga': 'SP1', Bundesliga: 'D1', 'Ligue 1': 'F1' };
const CLOSE = { pin: ['PSCH', 'PSCD', 'PSCA', 'PC>2.5', 'PC<2.5'], avg: ['AvgCH', 'AvgCD', 'AvgCA', 'AvgC>2.5', 'AvgC<2.5'] };
const OUT = ['homeWin', 'draw', 'awayWin', 'over25', 'under25'];
const price = (v) => { const n = Number(v); return Number.isFinite(n) && n > 1 ? n : null; };
const csvDate = (v) => { const [d, m, y] = v.split('/'); return `${y.length === 2 ? `20${y}` : y}-${m}-${d}`; };
const shift = (iso, days) => new Date(Date.parse(`${iso}T00:00:00Z`) + days * 864e5).toISOString().slice(0, 10);

async function main() {
  process.loadEnvFile(path.join(ROOT, '.env'));
  const { createClient } = require(path.join(ROOT, 'backend/node_modules/@libsql/client'));
  const client = createClient({ url: process.env.TURSO_DATABASE_URL, authToken: process.env.TURSO_WATCHDOG_READONLY_TOKEN });
  const select = async (sql, args = []) => {
    if (!/^\s*SELECT\b/i.test(sql) || /;\s*\S/.test(sql)) throw new Error('read-only: SELECT only');
    return (await client.execute({ sql, args })).rows;
  };
  const sets = {
    'bets manuali': await select(`SELECT match_id, selection, odds, stake, profit, status FROM bets WHERE source='manual' AND model_family='A'`),
    'bets automazione': await select(`SELECT match_id, selection, odds, stake, profit, status FROM bets WHERE source='automation' AND model_family='A'`),
    'bets origine sconosciuta': await select(`SELECT match_id, selection, odds, stake, profit, status FROM bets WHERE source='unknown' AND model_family='A'`),
    'manual_model_bets shadow_A': await select(`SELECT b.match_id, b.selection, b.odds, b.stake_cents/100.0 stake,
      CASE WHEN s.bet_id IS NULL THEN NULL ELSE (s.return_cents-b.stake_cents)/100.0 END profit,
      CASE WHEN s.bet_id IS NULL THEN 'PENDING' ELSE 'SETTLED' END status
      FROM manual_model_bets b LEFT JOIN manual_model_settlements s ON s.bet_id=b.id WHERE b.family='A'`),
    'dynamic_model_bets A': await select(`SELECT b.match_id, b.selection, b.odds, b.stake_cents/100.0 stake,
      CASE WHEN s.bet_id IS NULL THEN NULL ELSE (s.return_cents-b.stake_cents)/100.0 END profit,
      CASE WHEN s.bet_id IS NULL THEN 'PENDING' ELSE 'SETTLED' END status
      FROM dynamic_model_bets b LEFT JOIN dynamic_model_settlements s ON s.bet_id=b.id WHERE b.family='A'`),
  };
  const matchIds = [...new Set(Object.values(sets).flat().map((r) => String(r.match_id)))];
  const matches = new Map();
  for (let i = 0; i < matchIds.length; i += 200) {
    const chunk = matchIds.slice(i, i + 200);
    for (const m of await select(`SELECT match_id, competition, season, date, fd_odds_json FROM matches WHERE match_id IN (${chunk.map(() => '?').join(',')})`, chunk)) {
      matches.set(String(m.match_id), m);
    }
  }
  const csvCache = new Map();
  const sheet = async (competition, season) => {
    const key = `${competition}|${season}`;
    if (!csvCache.has(key)) {
      const start = Number(String(season).slice(0, 4));
      // Deviation recorded in the report: the 2026/27 CSV is stored only as the latest Nightly snapshot.
      let rows = await select('SELECT csv FROM football_data_verified_csv WHERE league_code=? AND season_start=?', [LEAGUES[competition], start]);
      if (!rows.length && start === 2026) {
        rows = await select('SELECT csv FROM nightly_csv_snapshots WHERE code=? ORDER BY acquired_at DESC LIMIT 1', [LEAGUES[competition]]);
      }
      csvCache.set(key, rows.length ? (() => {
        const lines = String(rows[0].csv).replace(/^﻿/, '').split(/\r?\n/).filter(Boolean);
        const header = lines[0].split(',');
        return lines.slice(1).map((l) => Object.fromEntries(l.split(',').map((v, j) => [header[j], v])));
      })() : []);
    }
    return csvCache.get(key);
  };
  const out = [];
  for (const [set, rows] of Object.entries(sets)) {
    for (const r of rows) {
      const m = matches.get(String(r.match_id));
      const row = { set, matchId: String(r.match_id), selection: String(r.selection), odds: Number(r.odds), stake: Number(r.stake),
        profit: r.profit == null ? null : Number(r.profit), status: String(r.status), competition: m?.competition ?? null,
        kickoffAt: m ? String(m.date) : null, closing: null, closingSource: null, joinReason: null };
      const fd = m?.fd_odds_json ? JSON.parse(String(m.fd_odds_json)) : null;
      if (!m || !LEAGUES[m.competition]) row.joinReason = 'partita o lega non disponibile';
      else if (!fd?.closing?.homeWin) row.joinReason = 'nessuna quota football-data salvata';
      else {
        const day = String(m.date).slice(0, 10), keys = ['homeWin', 'draw', 'awayWin'];
        const hits = (await sheet(m.competition, m.season)).filter((c) => [day, shift(day, -1), shift(day, 1)].includes(csvDate(c.Date))
          && keys.every((k, j) => price(c[CLOSE.avg[j]]) === fd.closing[k]));
        if (hits.length !== 1) row.joinReason = hits.length ? 'riga CSV ambigua' : 'riga CSV non trovata';
        else {
          const c = hits[0], pin = CLOSE.pin.map((col) => price(c[col])), avg = CLOSE.avg.map((col) => price(c[col]));
          row.closing = { pin: Object.fromEntries(OUT.map((k, j) => [k, pin[j]])), avg: Object.fromEntries(OUT.map((k, j) => [k, avg[j]])) };
        }
      }
      out.push(row);
    }
  }
  client.close();
  const file = path.join(ROOT, 'artifacts/a-strategy-comparison/real-bets.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, out.map((r) => JSON.stringify(r)).join('\n') + '\n');
  console.log(JSON.stringify({ rows: out.length, joined: out.filter((r) => r.closing).length,
    reasons: out.filter((r) => !r.closing).reduce((a, r) => ({ ...a, [r.joinReason]: (a[r.joinReason] ?? 0) + 1 }), {}) }));
}

main().catch((error) => { console.error(String(error.message).slice(0, 300)); process.exitCode = 1; });
