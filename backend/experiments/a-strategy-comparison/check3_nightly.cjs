'use strict';
// Check 3 of PROTOCOLLO-3B-ITALIA.md: Italian bookmakers in the saved Odds API responses.
// Read-only (TURSO_WATCHDOG_READONLY_TOKEN, single SELECT). Writes aggregates to artifacts/a-strategy-comparison/.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../../..');
const IT_SITE = ['Codere (IT)'];
const IT_BRAND = ['888sport', 'Betfair', 'LeoVegas (SE)', 'Betsson', 'Marathon Bet', 'William Hill', 'Winamax (FR)', 'Winamax (DE)'];
const ITALIAN = [...IT_SITE, ...IT_BRAND];
const GROUPS = [['homeWin', 'draw', 'awayWin'], ['over25', 'under25']];
const KEYS = GROUPS.flat();

function shin(odds) {
  const q = odds.map((o) => 1 / o), s = q.reduce((a, b) => a + b, 0);
  const probs = (z) => q.map((x) => (Math.sqrt(z * z + 4 * (1 - z) * x * x / s) - z) / (2 * (1 - z)));
  let lo = 0, hi = 0.4;
  if (s > 1) for (let i = 0; i < 60; i++) { const z = (lo + hi) / 2; if (probs(z).reduce((a, b) => a + b, 0) > 1) lo = z; else hi = z; }
  const p = probs(s > 1 ? (lo + hi) / 2 : 0), t = p.reduce((a, b) => a + b, 0);
  return p.map((x) => x / t);
}

async function main() {
  process.loadEnvFile(path.join(ROOT, '.env'));
  const { createClient } = require(path.join(ROOT, 'backend/node_modules/@libsql/client'));
  const client = createClient({ url: process.env.TURSO_DATABASE_URL, authToken: process.env.TURSO_WATCHDOG_READONLY_TOKEN });
  const rows = (await client.execute(`SELECT match_id, commence_time, captured_at, all_bookmaker_odds_json
    FROM odds_snapshots WHERE source = 'odds_api'`)).rows;
  client.close();

  const latest = new Map();          // last response captured before kickoff, per match
  for (const r of rows) {
    if (!(Date.parse(r.captured_at) < Date.parse(r.commence_time))) continue;
    const prev = latest.get(r.match_id);
    if (!prev || Date.parse(r.captured_at) > Date.parse(prev.captured_at)) latest.set(r.match_id, r);
  }
  const stats = Object.fromEntries(ITALIAN.map((b) => [b, { quoted: 0, best: 0, aboveFairComparable: 0, aboveFair: 0,
    pick: { quoted: 0, best: 0, aboveFair: 0 } }]));
  let matches = 0, picks = 0, pickAboveFairAny = 0;
  for (const r of latest.values()) {
    let odds; try { odds = JSON.parse(r.all_bookmaker_odds_json || '{}'); } catch { continue; }
    matches++;
    const pin = odds.Pinnacle ?? {}, fair = {};
    for (const g of GROUPS) if (g.every((k) => Number(pin[k]) > 1)) shin(g.map((k) => Number(pin[k]))).forEach((p, i) => { fair[g[i]] = p; });
    const best = {};
    for (const k of KEYS) {
      const prices = ITALIAN.map((b) => Number(odds[b]?.[k])).filter((x) => x > 1);
      if (prices.length) best[k] = Math.max(...prices);
    }
    for (const b of ITALIAN) for (const k of KEYS) {
      const o = Number(odds[b]?.[k]);
      if (!(o > 1)) continue;
      const s = stats[b];
      s.quoted++;
      if (o === best[k]) s.best++;
      if (fair[k]) { s.aboveFairComparable++; if (o >= 1 / fair[k]) s.aboveFair++; }
    }
    // 3b without model: among outcomes with best Italian price >= 1.30, the one with the highest Pinnacle probability.
    const eligible = KEYS.filter((k) => best[k] >= 1.30 && fair[k]);
    if (!eligible.length) continue;
    const k = eligible.reduce((a, b) => (fair[b] > fair[a] ? b : a));
    picks++;
    if (best[k] >= 1 / fair[k]) pickAboveFairAny++;
    for (const b of ITALIAN) {
      const o = Number(odds[b]?.[k]);
      if (!(o > 1)) continue;
      stats[b].pick.quoted++;
      if (o === best[k]) stats[b].pick.best++;
      if (o >= 1 / fair[k]) stats[b].pick.aboveFair++;
    }
  }
  const range = [...latest.values()].map((r) => r.commence_time).sort();
  const result = {
    protocolSha256: crypto.createHash('sha256').update(fs.readFileSync(path.join(__dirname, 'PROTOCOLLO-3B-ITALIA.md'))).digest('hex'),
    scope: { responses: rows.length, matches, kickoffFrom: range[0], kickoffTo: range[range.length - 1],
      picks3bWithoutModel: picks, picksWithItalianPriceAboveFair: pickAboveFairAny },
    groups: { italianSite: IT_SITE, italianBrandForeignPrice: IT_BRAND }, bookmakers: stats,
  };
  const out = path.join(ROOT, 'artifacts/a-strategy-comparison/results-nightly-italia.json');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(result, null, 1) + '\n');
  console.log(JSON.stringify(result, null, 1));
}

main().catch((error) => { console.error(String(error.message).slice(0, 300)); process.exitCode = 1; });
