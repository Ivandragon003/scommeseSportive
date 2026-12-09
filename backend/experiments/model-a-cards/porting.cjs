'use strict';
// Porting study, pre-registered 2026-12-09 before any result was seen:
//   P1 = H3-port: Poisson GLM on the baseline offset, centred slopes, no intercept; features gapA = |pH - pA|
//        from the replayed DixonColesModel 1X2, and derby (fixed list in features.cjs).
//   P2 = chronological level: L = sum(observed BP) / sum(baseline mu) over the previous N = 380 completed
//        card matches of the same league (kickoff + 2h <= target kickoff); L = 1 with fewer than 190.
//   P3 = P2 then P1 refitted on the L-corrected offset. The only combination.
// Descriptive only: opening-odds gap + derby, and gapA from the strict corrected Model A replay.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const readline = require('node:readline');
const { ROOT } = require('./db.cjs');
const { LINES } = require('./baseline.cjs');
const { DERBIES } = require('./features.cjs');
const { BOOTSTRAP, scoreRow, compare, holm } = require('./evaluate.cjs');
const { TOP5, CUTOFF, MIN_TEAM_CARD_MATCHES, buildDataset } = require('./dataset.cjs');

const OUT_DIR = path.join(ROOT, 'artifacts/model-a-cards');
const STRICT_A = path.join(ROOT, 'artifacts/a-followup/baseline/strict-corrected-predictions.jsonl');
const LEVEL_WINDOW = 380;
const LEVEL_MIN = 190;
const RESULT_DELAY_MS = 2 * 60 * 60 * 1000;
const ARMS = ['P1', 'P2', 'P3'];

const gapA = (r) => Math.abs(r.base.pHome - r.base.pAway);
const FEATURES = {
  P1: [['gapA', gapA], ['derby', (r) => r.feat.derby]],
  odds: [['oddsGap', (r) => r.feat.oddsGap], ['derby', (r) => r.feat.derby]],
  strictA: [['gapStrictA', (r) => r.strictGap ?? null], ['derby', (r) => r.feat.derby]],
};

function solve(A, b) {
  const n = b.length, M = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c; for (let i = c + 1; i < n; i++) if (Math.abs(M[i][c]) > Math.abs(M[p][c])) p = i;
    [M[c], M[p]] = [M[p], M[c]];
    for (let i = 0; i < n; i++) if (i !== c) { const f = M[i][c] / M[c][c]; for (let j = c; j <= n; j++) M[i][j] -= f * M[c][j]; }
  }
  return M.map((row, i) => row[n] / row[i]);
}

// Poisson GLM with offset log(offsetMu) and intercept; returns centred slopes (intercept discarded).
// Missing feature values are imputed with the training mean (zero effect after centring).
function fitGlm(train, offsetMu, features) {
  const fill = features.map(([, f]) => { const v = train.map(f).filter((x) => x !== null && x !== undefined);
    return v.reduce((s, x) => s + x, 0) / Math.max(1, v.length); });
  const raw = (r) => features.map(([, f], j) => { const v = f(r); return v === null || v === undefined ? fill[j] : v; });
  const means = features.map((_, j) => train.reduce((s, r) => s + raw(r)[j], 0) / train.length);
  const x = (r) => raw(r).map((v, j) => v - means[j]);
  const X = train.map((r) => [1, ...x(r)]), y = train.map((r) => r.bp), off = train.map((r) => Math.log(offsetMu(r)));
  let beta = new Array(features.length + 1).fill(0);
  for (let it = 0; it < 60; it++) {
    const H = beta.map(() => beta.map(() => 0)), g = beta.map(() => 0);
    X.forEach((xi, i) => {
      const mu = Math.exp(off[i] + xi.reduce((s, v, j) => s + v * beta[j], 0));
      xi.forEach((v, a) => { g[a] += (y[i] - mu) * v; xi.forEach((w, b) => { H[a][b] += mu * v * w; }); });
    });
    const step = solve(H, g); beta = beta.map((b, j) => b + step[j]);
    if (Math.max(...step.map(Math.abs)) < 1e-10) break;
  }
  const slopes = beta.slice(1);
  return { intercept: beta[0], slopes, means, fill, names: features.map(([n]) => n),
    multiplier: (r) => Math.exp(x(r).reduce((s, v, j) => s + v * slopes[j], 0)) };
}

// Chronological level factor per row (all card matches of the league, not only eligible ones).
function attachLevel(cardRows) {
  for (const league of TOP5) {
    const list = cardRows.filter((r) => r.competition === league).sort((a, b) => a.date - b.date);
    const past = []; let cursor = 0;
    for (const r of list) {
      while (cursor < list.length && list[cursor].date.getTime() + RESULT_DELAY_MS <= r.date.getTime()) past.push(list[cursor++]);
      const window = past.slice(-LEVEL_WINDOW);
      r.levelN = window.length;
      r.L = window.length >= LEVEL_MIN ? window.reduce((s, x) => s + x.bp, 0) / window.reduce((s, x) => s + x.base.mu, 0) : 1;
    }
  }
}
function levelAsOf(cardRows, league, cutoffMs) {
  const window = cardRows.filter((r) => r.competition === league && r.date.getTime() + RESULT_DELAY_MS <= cutoffMs)
    .sort((a, b) => a.date - b.date).slice(-LEVEL_WINDOW);
  return { n: window.length, L: window.length >= LEVEL_MIN ? window.reduce((s, x) => s + x.bp, 0) / window.reduce((s, x) => s + x.base.mu, 0) : 1,
    from: window[0]?.date.toISOString(), to: window.at(-1)?.date.toISOString() };
}

async function loadStrictGap() {
  const gaps = new Map();
  if (!fs.existsSync(STRICT_A)) return gaps;
  const rl = readline.createInterface({ input: fs.createReadStream(STRICT_A) });
  for await (const line of rl) {
    const r = JSON.parse(line); const p = r.probabilities ?? {};
    if (Number.isFinite(p.homeWin) && Number.isFinite(p.awayWin)) gaps.set(r.matchId, Math.abs(p.homeWin - p.awayWin));
  }
  return gaps;
}

// Walk-forward forecasts: fit on seasons < s, forecast season s.
function walkForward(rows, evalSeasons, make) {
  const forecasts = new Map(); const params = {};
  for (const season of evalSeasons) {
    const train = rows.filter((r) => r.season < season);
    const { fc, info } = make(train);
    params[season] = info;
    for (const r of rows.filter((x) => x.season === season)) forecasts.set(r.matchId, fc(r));
  }
  return { forecasts, params };
}
const glmArm = (features, offset) => (train) => {
  const fit = fitGlm(train, offset, features);
  return { fc: (r) => ({ mu: offset(r) * fit.multiplier(r), r: r.base.r }),
    info: { slopes: Object.fromEntries(fit.names.map((n, j) => [n, fit.slopes[j]])), centring: Object.fromEntries(fit.names.map((n, j) => [n, fit.means[j]])), intercept: fit.intercept, nTrain: train.length } };
};

function means(rows, forecasts) {
  const out = { all: { n: 0, pred: 0, obs: 0 } };
  for (const r of rows) {
    const mu = forecasts ? forecasts.get(r.matchId).mu : r.base.mu;
    for (const k of ['all', r.competition]) { const s = out[k] ??= { n: 0, pred: 0, obs: 0 }; s.n += 1; s.pred += mu; s.obs += r.bp; }
  }
  for (const s of Object.values(out)) { s.pred /= s.n; s.obs /= s.n; s.biasPct = 100 * (s.pred / s.obs - 1); }
  return out;
}
const strip = (c) => ({ n: c.n, changed: c.changed, llBase: c.llBase, ll: c.ll, br: c.br, dLLpct: c.dLLpct,
  byLeague: Object.fromEntries(Object.entries(c.byLeague).map(([k, v]) => [k, { n: v.n, dLL: v.dLL, dLLpct: v.dLLpct, dBrier: v.dBrier }])),
  bySeason: Object.fromEntries(Object.entries(c.bySeason).map(([k, v]) => [k, { n: v.n, dLL: v.dLL, dLLpct: v.dLLpct, dBrier: v.dBrier }])) });
const improved = (seg) => Object.values(seg).filter((s) => s.dLL < 0).length;
const notWorse = (seg) => Object.values(seg).filter((s) => s.dLL <= 0).length;
const corr = (a, b) => { const n = a.length, ma = a.reduce((s, x) => s + x, 0) / n, mb = b.reduce((s, x) => s + x, 0) / n;
  let sab = 0, saa = 0, sbb = 0; for (let i = 0; i < n; i++) { sab += (a[i] - ma) * (b[i] - mb); saa += (a[i] - ma) ** 2; sbb += (b[i] - mb) ** 2; }
  return sab / Math.sqrt(saa * sbb); };

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const { rows, cardRows } = await buildDataset();
  attachLevel(cardRows);
  const strict = await loadStrictGap();
  for (const r of rows) r.strictGap = strict.get(r.matchId) ?? null;

  const seasons = [...new Set(rows.map((r) => r.season))].sort();
  const evalSeasons = seasons.slice(1);
  const evalRows = rows.filter((r) => evalSeasons.includes(r.season));
  const muL = (r) => r.base.mu * r.L;

  const arms = {
    P1: walkForward(rows, evalSeasons, glmArm(FEATURES.P1, (r) => r.base.mu)),
    P2: walkForward(rows, evalSeasons, () => ({ fc: (r) => ({ mu: muL(r), r: r.base.r }), info: { window: LEVEL_WINDOW, min: LEVEL_MIN } })),
    P3: walkForward(rows, evalSeasons, glmArm(FEATURES.P1, muL)),
  };
  const results = {};
  for (const a of ARMS) results[a] = { params: arms[a].params, ...strip(compare(evalRows, arms[a].forecasts)), means: means(evalRows, arms[a].forecasts) };
  const hl = holm(ARMS.map((a) => results[a].ll.p)), hb = holm(ARMS.map((a) => results[a].br.p));
  ARMS.forEach((a, i) => { results[a].ll.pHolm = hl[i]; results[a].br.pHolm = hb[i];
    results[a].leaguesImproved = improved(results[a].byLeague); results[a].seasonsImproved = improved(results[a].bySeason);
    results[a].leaguesNotWorse = notWorse(results[a].byLeague); });

  // P3 against P2 (gain of the intensity term on top of the level correction).
  const p2Rows = evalRows.map((r) => { const f = arms.P2.forecasts.get(r.matchId); return { ...r, baseScore: scoreRow(f.mu, f.r, r.bp) }; });
  const p3vsP2 = strip(compare(p2Rows, arms.P3.forecasts));

  // Pre-registered criteria.
  const levelOk = (m) => Math.abs(m.all.biasPct) <= 2 && TOP5.every((l) => Math.abs(m[l].biasPct) <= 5);
  const P1 = results.P1, P2 = results.P2, P3 = results.P3;
  P1.criteria = { ciFavourable: P1.ll.ci[1] < 0, holm: P1.ll.pHolm < 0.05, leagues: P1.leaguesImproved >= 4, seasons: P1.seasonsImproved >= evalSeasons.length };
  for (const [a, extra] of [['P2', {}], ['P3', { gainOverP2: p3vsP2.ll.ci[1] < 0 }]]) {
    const R = results[a];
    R.criteria = { level: levelOk(R.means), ciUpperLE0: R.ll.ci[1] <= 0, leaguesNotWorse: R.leaguesNotWorse >= 4, ...extra };
  }
  for (const a of ARMS) results[a].pass = Object.values(results[a].criteria).every(Boolean);

  // Descriptive: opening-odds gap + derby; strict corrected Model A gap + derby (intersection only).
  const oddsArm = strip(compare(evalRows, walkForward(rows, evalSeasons, glmArm(FEATURES.odds, (r) => r.base.mu)).forecasts));
  const strictRows = rows.filter((r) => r.strictGap !== null);
  const strictSeasons = [...new Set(strictRows.map((r) => r.season))].sort().slice(1);
  const strictEval = strictRows.filter((r) => strictSeasons.includes(r.season));
  const strictWF = walkForward(strictRows, strictSeasons, glmArm(FEATURES.strictA, (r) => r.base.mu));
  const p1SameSubset = walkForward(strictRows, strictSeasons, glmArm(FEATURES.P1, (r) => r.base.mu));
  const descriptive = {
    oddsGapDerby: oddsArm,
    strictA: { seasons: strictSeasons, n: strictEval.length, params: strictWF.params, ...strip(compare(strictEval, strictWF.forecasts)) },
    p1OnStrictSubset: strip(compare(strictEval, p1SameSubset.forecasts)),
    correlations: {
      gapA_oddsGap: corr(...[evalRows.filter((r) => r.feat.oddsGap !== null)].map((rs) => [rs.map(gapA), rs.map((r) => r.feat.oddsGap)])[0]),
      gapA_strictA: corr(strictRows.map(gapA), strictRows.map((r) => r.strictGap)),
      strictA_oddsGap: corr(...[strictRows.filter((r) => r.feat.oddsGap !== null)].map((rs) => [rs.map((r) => r.strictGap), rs.map((r) => r.feat.oddsGap)])[0]),
    },
    gapSpread: { gapA: [Math.min(...evalRows.map(gapA)), Math.max(...evalRows.map(gapA))],
      strictA: [Math.min(...strictRows.map((r) => r.strictGap)), Math.max(...strictRows.map((r) => r.strictGap))] },
  };
  const baselineMeans = means(evalRows, null);

  // Frozen runtime parameters as of the cutoff: fitted on ALL eligible seasons.
  const cutoffMs = Date.parse(CUTOFF);
  const p1All = fitGlm(rows, (r) => r.base.mu, FEATURES.P1);
  const p3All = fitGlm(rows, muL, FEATURES.P1);
  const strictAll = fitGlm(strictRows, (r) => r.base.mu, FEATURES.strictA);
  const strictAllP3 = fitGlm(strictRows, muL, FEATURES.strictA);
  const pack = (f) => ({ slopes: Object.fromEntries(f.names.map((n, j) => [n, f.slopes[j]])),
    centring: Object.fromEntries(f.names.map((n, j) => [n, f.means[j]])), discardedIntercept: f.intercept });
  const frozen = {
    schema: 'model-a-cards-runtime-params-v1', cutoff: CUTOFF, createdFrom: 'backend/experiments/model-a-cards/porting.cjs',
    estimationRows: rows.length, estimationSeasons: seasons,
    p1: { ...pack(p1All), note: 'Offset = baseline mu. Multiplier = exp(sum_j slope_j * (x_j - centring_j)); no intercept.' },
    p3: { ...pack(p3All), note: 'Same as p1 but fitted on the level-corrected offset mu*L; use these slopes together with the level factor.' },
    level: Object.fromEntries(TOP5.map((l) => [l, levelAsOf(cardRows, l, cutoffMs)])),
    alternativeStrictA: { ...pack(strictAll), rows: strictRows.length, seasons: [...new Set(strictRows.map((r) => r.season))].sort(),
      note: 'Descriptive alternative: gap from the strict corrected Model A replay (fitted A, pre-calibration 1X2), 2022/23-2025/26 only.',
      withLevel: { ...pack(strictAllP3), note: 'Same features fitted on the level-corrected offset mu*L (P3 form with the fitted-A gap).' } },
    derbies: DERBIES,
    definitions: {
      target: 'booking points = home+away yellows + 2*(home+away reds) (bookingPoints in backend/src/utils/dataHelpers.ts)',
      baseline: 'mu = cards.expectedTotalCards and r = max(3, cards.negBinParams.r*0.82) from DixonColesModel.computeFullProbabilities(home, away, homeXG, awayXG, supp), after the yellowCardMultiplier and D1 fouls_drawn blocks; P(Over line) = SpecializedModels.negBinOver(line, mu, r). In the replay supp = BacktestingEngine.buildAsOfPredictionContext(match, same-competition history).supplementaryData (competitiveness 0.30, no derby/high-stakes flags).',
      gapA: '|P(home win) - P(away win)| from the Model A 1X2 of the same forecast. In the replay this is the 1X2 of the unfitted DixonColesModel used by the as-of path (lambda = 0.6*default + 0.4*as-of team xG average), NOT the fitted corrected Model A.',
      derby: '1 if the unordered pair {homeTeamId, awayTeamId} is in derbies[competition], else 0',
      level: `L = sum(observed booking points) / sum(baseline mu) over the last ${LEVEL_WINDOW} completed card matches of the same league with kickoff + 2h <= target kickoff; L = 1 if fewer than ${LEVEL_MIN}. mu' = mu * L, r unchanged.`,
      p3: "mu'' = mu * L * exp(slope_gapA*(gapA - centring_gapA) + slope_derby*(derby - centring_derby)), r unchanged",
      lines: LINES, minTeamCardMatches: MIN_TEAM_CARD_MATCHES,
    },
  };
  const body = JSON.stringify(frozen, null, 2);
  const sha256 = crypto.createHash('sha256').update(body).digest('hex');
  fs.writeFileSync(path.join(OUT_DIR, 'frozen-runtime-params.json'), body);
  fs.writeFileSync(path.join(OUT_DIR, 'frozen-runtime-params.json.sha256'), `${sha256}  frozen-runtime-params.json\n`);

  const summary = { createdAt: new Date().toISOString(), evalSeasons, evalRows: evalRows.length, bootstrap: BOOTSTRAP,
    levelWindow: LEVEL_WINDOW, levelMin: LEVEL_MIN, baselineMeans, results, p3vsP2, descriptive, frozenSha256: sha256 };
  fs.writeFileSync(path.join(OUT_DIR, 'porting-summary.json'), JSON.stringify(summary, null, 2));
  fs.writeFileSync(path.join(OUT_DIR, 'porting-matches.jsonl'), evalRows.map((r) => JSON.stringify({
    matchId: r.matchId, competition: r.competition, season: r.season, bp: r.bp, muBase: r.base.mu, L: r.L, levelN: r.levelN,
    gapA: gapA(r), strictGap: r.strictGap, derby: r.feat.derby,
    ...Object.fromEntries(ARMS.map((a) => [`mu${a}`, arms[a].forecasts.get(r.matchId).mu])),
  })).join('\n') + '\n');
  console.log(JSON.stringify({ ...summary, frozen }, null, 1));
}

module.exports = { main, fitGlm, attachLevel, levelAsOf, walkForward, glmArm, means, strip, LEVEL_WINDOW, LEVEL_MIN };
