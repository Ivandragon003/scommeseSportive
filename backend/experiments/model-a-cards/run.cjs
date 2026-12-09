'use strict';
// Single entry point:
//   node backend/experiments/model-a-cards/run.cjs          -> hypotheses H1-H3
//   node backend/experiments/model-a-cards/run.cjs porting  -> porting study P1-P3 + frozen runtime params
//   node backend/experiments/model-a-cards/run.cjs p3star   -> final arm P3* (fitted-A raw ensemble gap) + frozen params
// Read-only (SELECT on `matches`), no runtime change. Per-match rows -> artifacts/model-a-cards/ (git-ignored).
const fs = require('node:fs');
const path = require('node:path');
const { ROOT } = require('./db.cjs');
const { LINES, overProbs } = require('./baseline.cjs');
const { STAKES_LAST_GAMES, STAKES_GAP, RELEGATION_SLOTS } = require('./features.cjs');
const { CUTOFF, MIN_TEAM_CARD_MATCHES, buildDataset } = require('./dataset.cjs');
const { K_GRID, BOOTSTRAP, H3_FEATURES, scoreRow, runArm, runCombination, h3Diagnostics, compare, holm } = require('./evaluate.cjs');

const OUT_DIR = path.join(ROOT, 'artifacts/model-a-cards');
const HYPOTHESES = ['H1', 'H2', 'H3'];
const LABELS = { H1: 'Arbitro con shrinkage', H2: 'Effetto casa per squadra con shrinkage', H3: 'Intensità della partita' };

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const { rows, coverage, maxFlatDiff } = await buildDataset();

  const seasons = [...new Set(rows.map((r) => r.season))].sort();
  const evalSeasons = seasons.slice(1); // first season only estimates; walk-forward afterwards
  const evalRows = rows.filter((r) => evalSeasons.includes(r.season));
  const seasonThreshold = Math.ceil(0.8 * evalSeasons.length);

  const single = {};
  const results = {};
  for (const h of HYPOTHESES) {
    single[h] = runArm(h, rows, evalSeasons, rows);
    results[h] = { label: LABELS[h], params: single[h].params, ...compare(evalRows, single[h].forecasts) };
  }
  const pHolmLL = holm(HYPOTHESES.map((h) => results[h].ll.p));
  const pHolmBr = holm(HYPOTHESES.map((h) => results[h].br.p));
  HYPOTHESES.forEach((h, i) => {
    const r = results[h];
    r.ll.pHolm = pHolmLL[i]; r.br.pHolm = pHolmBr[i];
    r.leaguesImproved = Object.values(r.byLeague).filter((s) => s.dLL < 0).length;
    r.seasonsImproved = Object.values(r.bySeason).filter((s) => s.dLL < 0).length;
    r.criteria = { ciFavourable: r.ll.ci[1] < 0, holm: r.ll.pHolm < 0.05,
      leagues: r.leaguesImproved >= 4, seasons: r.seasonsImproved >= seasonThreshold };
    r.promoted = Object.values(r.criteria).every(Boolean);
  });
  const passed = HYPOTHESES.filter((h) => results[h].promoted);
  let combination = null;
  if (passed.length >= 2) {
    const c = runCombination(passed, single, rows, evalSeasons, rows);
    combination = { components: passed, params: c.params, ...compare(evalRows, c.forecasts) };
  }

  // Post-hoc, descriptive only (not part of the decision): what drives H3.
  const h3Diag = {};
  for (const [name, fc] of Object.entries(h3Diagnostics(rows, evalSeasons, rows))) {
    const c = compare(evalRows, fc);
    h3Diag[name] = { dLL: c.ll.delta, ciLL: c.ll.ci, dLLpct: c.dLLpct, dBrier: c.br.delta, ciBrier: c.br.ci,
      leaguesImproved: Object.values(c.byLeague).filter((s) => s.dLL < 0).length,
      seasonsImproved: Object.values(c.bySeason).filter((s) => s.dLL < 0).length };
  }
  // H3 multiplier distribution on evaluated matches.
  const mult = evalRows.map((r) => single.H3.forecasts.get(r.matchId).mu / r.base.mu).sort((a, b) => a - b);
  const q = (p) => mult[Math.min(mult.length - 1, Math.floor(p * mult.length))];
  const h3Multiplier = { mean: mult.reduce((s, v) => s + v, 0) / mult.length, p05: q(0.05), p50: q(0.5), p95: q(0.95) };

  const baselineLevel = {};
  for (const r of evalRows) {
    const s = baselineLevel[r.competition] ??= { n: 0, mu: 0, bp: 0 };
    s.n += 1; s.mu += r.base.mu; s.bp += r.bp;
  }
  for (const s of Object.values(baselineLevel)) { s.mu /= s.n; s.bp /= s.n; }
  const observedOver = Object.fromEntries(LINES.map((l) => [l, evalRows.filter((r) => r.bp > l).length / evalRows.length]));
  const predictedOver = Object.fromEntries(LINES.map((l, i) => [l, evalRows.reduce((s, r) => s + overProbs(r.base.mu, r.base.r)[i], 0) / evalRows.length]));

  const strip = (r) => { const { byLeague, bySeason, ...rest } = r; return rest; };
  const summary = {
    createdAt: new Date().toISOString(), cutoff: CUTOFF, lines: LINES, evalSeasons, estimationOnlySeason: seasons[0],
    minTeamCardMatches: MIN_TEAM_CARD_MATCHES, kGrid: K_GRID.map(String), bootstrap: BOOTSTRAP, seasonThreshold,
    stakes: { lastGames: STAKES_LAST_GAMES, gap: STAKES_GAP, relegationSlots: RELEGATION_SLOTS }, h3Features: H3_FEATURES,
    rows: rows.length, evalRows: evalRows.length, maxFlatDiff, coverage, baselineLevel, observedOver, predictedOver,
    baselineLL: evalRows.reduce((s, r) => s + r.baseScore.ll, 0) / evalRows.length,
    baselineBrier: evalRows.reduce((s, r) => s + r.baseScore.br, 0) / evalRows.length,
    results, passed, combination, h3Diagnostics: h3Diag, h3Multiplier,
  };
  fs.writeFileSync(path.join(OUT_DIR, 'summary.json'), JSON.stringify(summary, null, 2));
  fs.writeFileSync(path.join(OUT_DIR, 'matches.jsonl'), evalRows.map((r) => JSON.stringify({
    matchId: r.matchId, competition: r.competition, season: r.season, bp: r.bp, muBase: r.base.mu, rBase: r.base.r,
    ...Object.fromEntries(HYPOTHESES.map((h) => [`mu${h}`, single[h].forecasts.get(r.matchId).mu])),
    referee: r.feat.refereeKnown, refereeN: r.feat.refereeN, oddsGap: r.feat.oddsGap, derby: r.feat.derby, stakes: r.feat.stakes,
  })).join('\n') + '\n');

  console.log(JSON.stringify({ rows: summary.rows, evalRows: summary.evalRows, evalSeasons, maxFlatDiff,
    baselineLL: summary.baselineLL, baselineBrier: summary.baselineBrier, baselineLevel, observedOver, predictedOver }, null, 1));
  console.log(JSON.stringify(coverage, null, 1));
  for (const h of HYPOTHESES) console.log(h, JSON.stringify(strip(results[h]), null, 1), JSON.stringify(results[h].byLeague), JSON.stringify(results[h].bySeason));
  console.log('H3 diagnostics (post-hoc)', JSON.stringify({ h3Diag, h3Multiplier }, null, 1));
  if (combination) console.log('COMBINATION', JSON.stringify(combination, null, 1));
  console.log('passed:', passed.join(',') || 'none');
}

(process.argv[2] === 'porting' ? require('./porting.cjs').main()
  : process.argv[2] === 'p3star' ? require('./p3star.cjs').main() : main())
  .catch((err) => { console.error(err); process.exit(1); });
