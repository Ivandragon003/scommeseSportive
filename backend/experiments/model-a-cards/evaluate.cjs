'use strict';
// Walk-forward evaluation of the three pre-registered hypotheses against the baseline.
// Every parameter (k, GLM coefficients, centring means) is fitted on seasons strictly before the
// evaluated season. Metrics: per-match mean over the Over lines of binary log loss and Brier.
const { LINES, overProbs } = require('./baseline.cjs');

const K_GRID = [1, 3, 10, 30, 100, 300, Infinity];
const BOOTSTRAP = 2000;
const SEED = 20261209;
const EPS = 1e-6;

function scoreRow(mu, r, bp) {
  const p = overProbs(mu, r);
  let ll = 0, br = 0;
  LINES.forEach((line, i) => {
    const y = bp > line ? 1 : 0;
    const q = Math.min(1 - EPS, Math.max(EPS, p[i]));
    ll -= y ? Math.log(q) : Math.log(1 - q);
    br += (p[i] - y) ** 2;
  });
  return { ll: ll / LINES.length, br: br / LINES.length };
}

// ---------- H1: referee mean booking points shrunk to the league mean, weight n/(n+k) ----------
function h1Forecast(row, k) {
  const f = row.feat;
  if (!f.refereeKnown || f.refereeN === 0 || !(f.leagueBpMean > 0) || !row.base.hasRefereeStats) {
    return { mu: row.base.mu, r: row.base.r };
  }
  const shrunk = Number.isFinite(k)
    ? (f.refereeN * f.refereeBpMean + k * f.leagueBpMean) / (f.refereeN + k)
    : f.leagueBpMean;
  return { mu: row.base.muNoRef * (shrunk / f.leagueBpMean), r: row.base.rNoRef };
}

// ---------- H2: per-team home/away effect shrunk to the league venue effect ----------
function venueRatio(team, leagueRatio, k) {
  if (!Number.isFinite(k) || !team || !(team.mean > 0) || !team.venueN) return leagueRatio;
  const raw = team.venueMean / team.mean;
  return (team.venueN * raw + k * leagueRatio) / (team.venueN + k);
}
function h2Multiplier(row, k) {
  const f = row.feat;
  if (!(f.leagueHomeRatio > 0) || !(f.leagueAwayRatio > 0)) return 1;
  const rh = venueRatio(f.homeTeam, f.leagueHomeRatio, k);
  const ra = venueRatio(f.awayTeam, f.leagueAwayRatio, k);
  return row.base.homeShare * rh + (1 - row.base.homeShare) * ra;
}
function h2Forecast(row, k) { return { mu: row.base.mu * h2Multiplier(row, k), r: row.base.r }; }

// ---------- H3: match intensity, Poisson GLM on the baseline offset, centred slopes only ----------
const H3_FEATURES = ['oddsGap', 'derby', 'stakes'];
function h3Design(rows) {
  const withOdds = rows.filter((r) => r.feat.oddsGap !== null);
  const oddsMean = withOdds.reduce((s, r) => s + r.feat.oddsGap, 0) / Math.max(1, withOdds.length);
  const raw = (r) => [r.feat.oddsGap ?? oddsMean, r.feat.derby, r.feat.stakes];
  const means = [0, 1, 2].map((j) => rows.reduce((s, r) => s + raw(r)[j], 0) / rows.length);
  return { oddsMean, means, x: (r) => raw(r).map((v, j) => v - means[j]) };
}
function solve(A, b) {
  const n = b.length, M = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c; for (let i = c + 1; i < n; i++) if (Math.abs(M[i][c]) > Math.abs(M[p][c])) p = i;
    [M[c], M[p]] = [M[p], M[c]];
    for (let i = 0; i < n; i++) if (i !== c) { const f = M[i][c] / M[c][c]; for (let j = c; j <= n; j++) M[i][j] -= f * M[c][j]; }
  }
  return M.map((row, i) => row[n] / row[i]);
}
function fitH3(trainRows, offsetMu, featureIdx = [0, 1, 2]) {
  const full = h3Design(trainRows);
  const design = { ...full, x: (r) => { const v = full.x(r); return [0, 1, 2].map((j) => (featureIdx.includes(j) ? v[j] : 0)); } };
  const X = trainRows.map((r) => [1, ...design.x(r)]);
  const y = trainRows.map((r) => r.bp);
  const off = trainRows.map((r) => Math.log(offsetMu(r)));
  let beta = [0, 0, 0, 0];
  for (let it = 0; it < 50; it++) {
    const H = beta.map(() => beta.map(() => 0)), g = beta.map(() => 0);
    X.forEach((x, i) => {
      const mu = Math.exp(off[i] + x.reduce((s, v, j) => s + v * beta[j], 0));
      x.forEach((v, a) => { g[a] += (y[i] - mu) * v; x.forEach((w, b) => { H[a][b] += mu * v * w; }); });
    });
    for (let j = 0; j < 3; j++) if (!featureIdx.includes(j)) { H[j + 1] = H[j + 1].map((_, b) => (b === j + 1 ? 1 : 0)); g[j + 1] = 0; }
    const step = solve(H, g);
    beta = beta.map((b, j) => b + step[j]);
    if (Math.max(...step.map(Math.abs)) < 1e-10) break;
  }
  return { intercept: beta[0], slopes: beta.slice(1), oddsMean: design.oddsMean, means: design.means, x: design.x };
}
function h3Multiplier(row, fit) {
  return Math.exp(fit.x(row).reduce((s, v, j) => s + v * fit.slopes[j], 0));
}

// ---------- parameter selection on previous seasons only ----------
function chooseK(trainRows, forecast) {
  let best = null;
  for (const k of K_GRID) {
    const ll = trainRows.reduce((s, r) => { const f = forecast(r, k); return s + scoreRow(f.mu, f.r, r.bp).ll; }, 0);
    if (!best || ll < best.ll - 1e-12) best = { k, ll };
  }
  return best.k;
}

// ---------- inference ----------
function mulberry32(a) {
  return () => { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
// Paired cluster bootstrap: whole league-season blocks resampled within each league stratum.
function blockBootstrap(rows, key) {
  const blocks = new Map();
  for (const r of rows) {
    const id = `${r.competition}|${r.season}`;
    const b = blocks.get(id) ?? { league: r.competition, sum: 0, n: 0 };
    b.sum += r.delta[key]; b.n += 1; blocks.set(id, b);
  }
  const strata = new Map();
  for (const b of blocks.values()) (strata.get(b.league) ?? strata.set(b.league, []).get(b.league)).push(b);
  const rand = mulberry32(SEED + (key === 'br' ? 1 : 0));
  const stats = [];
  for (let i = 0; i < BOOTSTRAP; i++) {
    let s = 0, n = 0;
    for (const list of strata.values()) for (let j = 0; j < list.length; j++) {
      const b = list[Math.floor(rand() * list.length)]; s += b.sum; n += b.n;
    }
    stats.push(s / n);
  }
  stats.sort((a, b) => a - b);
  const point = rows.reduce((s, r) => s + r.delta[key], 0) / rows.length;
  const ge = stats.filter((v) => v >= 0).length / BOOTSTRAP, le = stats.filter((v) => v <= 0).length / BOOTSTRAP;
  return { delta: point, ci: [stats[Math.floor(0.025 * BOOTSTRAP)], stats[Math.ceil(0.975 * BOOTSTRAP) - 1]],
    p: Math.min(1, 2 * Math.min(ge, le)), blocks: blocks.size };
}
function holm(ps) {
  const order = ps.map((p, i) => ({ p, i })).sort((a, b) => a.p - b.p);
  const adj = new Array(ps.length); let run = 0;
  order.forEach(({ p, i }, rank) => { run = Math.max(run, Math.min(1, (ps.length - rank) * p)); adj[i] = run; });
  return adj;
}
function segment(rows, by) {
  const out = {};
  for (const r of rows) {
    const k = r[by]; const s = out[k] ?? (out[k] = { n: 0, llB: 0, llH: 0, brB: 0, brH: 0 });
    s.n += 1; s.llB += r.score.base.ll; s.llH += r.score.h.ll; s.brB += r.score.base.br; s.brH += r.score.h.br;
  }
  for (const s of Object.values(out)) {
    for (const f of ['llB', 'llH', 'brB', 'brH']) s[f] /= s.n;
    s.dLL = s.llH - s.llB; s.dBrier = s.brH - s.brB; s.dLLpct = 100 * s.dLL / s.llB;
  }
  return out;
}

// Builds per-row forecasts of one arm, refitting its parameters for each evaluated season.
function runArm(name, estimationRows, evalSeasons, all) {
  const params = {};
  const forecasts = new Map();
  for (const season of evalSeasons) {
    const train = estimationRows.filter((r) => r.season < season);
    const test = all.filter((r) => r.season === season);
    let fc;
    if (name === 'H1') { const k = chooseK(train, h1Forecast); params[season] = { k, kLabel: String(k), nTrain: train.length }; fc = (r) => h1Forecast(r, k); }
    else if (name === 'H2') { const k = chooseK(train, h2Forecast); params[season] = { k, kLabel: String(k), nTrain: train.length }; fc = (r) => h2Forecast(r, k); }
    else if (name === 'H3') {
      const fit = fitH3(train, (r) => r.base.mu);
      params[season] = { intercept: fit.intercept, slopes: Object.fromEntries(H3_FEATURES.map((f, j) => [f, fit.slopes[j]])),
        centring: Object.fromEntries(H3_FEATURES.map((f, j) => [f, fit.means[j]])), nTrain: train.length };
      fc = (r) => ({ mu: r.base.mu * h3Multiplier(r, fit), r: r.base.r });
    } else throw new Error(name);
    for (const r of test) forecasts.set(r.matchId, fc(r));
  }
  return { params, forecasts };
}

// Pre-specified combination rule (used only if >= 2 hypotheses pass): H1 referee mean (if passed),
// times the H2 venue multiplier (if passed), times the H3 intensity multiplier refitted with the
// combined offset (if passed). k values are those chosen for the single hypotheses, per season.
function runCombination(passed, single, estimationRows, evalSeasons, all) {
  const params = {}; const forecasts = new Map();
  for (const season of evalSeasons) {
    const train = estimationRows.filter((r) => r.season < season);
    const k1 = single.H1?.params[season]?.k, k2 = single.H2?.params[season]?.k;
    const partial = (r) => {
      let { mu, r: disp } = passed.includes('H1') ? h1Forecast(r, k1) : { mu: r.base.mu, r: r.base.r };
      if (passed.includes('H2')) mu *= h2Multiplier(r, k2);
      return { mu, r: disp };
    };
    let fit = null;
    if (passed.includes('H3')) fit = fitH3(train, (r) => partial(r).mu);
    params[season] = { k1, k2, h3: fit ? { slopes: fit.slopes } : null };
    for (const r of all.filter((x) => x.season === season)) {
      const p = partial(r);
      forecasts.set(r.matchId, { mu: fit ? p.mu * h3Multiplier(r, fit) : p.mu, r: p.r });
    }
  }
  return { params, forecasts };
}

// Post-hoc diagnostics of H3 (descriptive only, never used for the decision): a level-neutral version
// whose multiplier averages exactly 1 on the estimation rows, and single-feature refits.
function h3Diagnostics(estimationRows, evalSeasons, all) {
  const variants = { levelNeutral: [0, 1, 2], onlyOddsGap: [0], onlyDerby: [1], onlyStakes: [2] };
  const out = {};
  for (const [name, idx] of Object.entries(variants)) {
    const forecasts = new Map();
    for (const season of evalSeasons) {
      const train = estimationRows.filter((r) => r.season < season);
      const fit = fitH3(train, (r) => r.base.mu, idx);
      const norm = name === 'levelNeutral' ? train.reduce((s, r) => s + h3Multiplier(r, fit), 0) / train.length : 1;
      for (const r of all.filter((x) => x.season === season)) forecasts.set(r.matchId, { mu: r.base.mu * h3Multiplier(r, fit) / norm, r: r.base.r });
    }
    out[name] = forecasts;
  }
  return out;
}

function compare(evalRows, forecasts) {
  const rows = evalRows.map((r) => {
    const f = forecasts.get(r.matchId);
    const h = scoreRow(f.mu, f.r, r.bp);
    return { ...r, score: { base: r.baseScore, h }, delta: { ll: h.ll - r.baseScore.ll, br: h.br - r.baseScore.br } };
  });
  const changed = rows.filter((r) => Math.abs(r.delta.ll) > 1e-12).length;
  const ll = blockBootstrap(rows, 'll'), br = blockBootstrap(rows, 'br');
  const llBase = rows.reduce((s, r) => s + r.baseScore.ll, 0) / rows.length;
  return { n: rows.length, changed, llBase, ll, br, dLLpct: 100 * ll.delta / llBase,
    byLeague: segment(rows, 'competition'), bySeason: segment(rows, 'season') };
}

module.exports = { K_GRID, BOOTSTRAP, SEED, H3_FEATURES, scoreRow, runArm, runCombination, h3Diagnostics, compare, holm };
