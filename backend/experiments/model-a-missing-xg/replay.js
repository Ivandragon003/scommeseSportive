'use strict';
// Chronological replay of Model A (Dixon-Coles + Poisson-xG ensemble + as-of xG context) with xG hidden
// exactly as the code treats a NULL xG: pseudo-goal falls back to goals, Poisson-xG skips the match,
// the as-of context average skips the match. Uses the compiled core shared by both A runtimes (backend/dist).
// Usage: node replay.js <input.json> <outDir> [--from 2025-07-01] [--to 2026-11-05] [--window all|production]
const fs = require('node:fs');
const path = require('node:path');
const D = path.resolve(__dirname, '../../dist');
const { DixonColesModel } = require(path.join(D, 'models/core/DixonColesModel'));
const { PoissonXgModel } = require(path.join(D, 'models/core/PoissonXgModel'));
const { BacktestingEngine } = require(path.join(D, 'models/backtesting/BacktestingEngine'));
const { blendGoalProbabilities } = require(path.join(D, 'services/ProbabilityEnsembleService'));
const { predictionEngineConfig } = require(path.join(D, 'config/PredictionEngineConfig'));
const { predictionConfig } = require(path.join(D, 'config/PredictionConfig'));

const DELAY = 2 * 3600 * 1000, WEEK = 7 * 86400000, MIN_TRAIN = 300;
const arg = (name, fallback) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : fallback; };
const FROM = Date.parse(arg('--from', '2025-07-01')), TO = Date.parse(arg('--to', '2026-11-05T00:00:00Z'));
// --window production: training window of the nightly refit (routes.ts trainingWindowFor); default: all prior history.
const PROD_WINDOW = arg('--window', 'all') === 'production';
function windowStart(rows, t) {
  if (!PROD_WINDOW) return -Infinity;
  const d = new Date(t), y = d.getUTCMonth() >= 6 ? d.getUTCFullYear() : d.getUTCFullYear() - 1;
  const current = rows.filter(x => Date.parse(x.date) >= Date.UTC(y, 6, 1)).length;
  return current < 8 ? Date.UTC(y - 1, 6, 1) : current <= 15 ? Date.UTC(y, 0, 1) : Date.UTC(y, 6, 1);
}
const input = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const outDir = process.argv[3];
const ensemble = predictionEngineConfig.ensemble;

// Arms. mask(t_fit) returns the instant after which training/context xG is hidden (null = never hidden).
// frozen arms keep the parameters fitted at the outage start (current production behaviour in verified-alternatives).
const ARMS = [
  { name: 'full', maskFrom: () => null },
  { name: 'goals_only', maskFrom: () => -Infinity },
  ...[4, 8, 16].map(n => ({ name: `mask${n}w`, maskFrom: t => t - n * WEEK })),
  ...[4, 8, 16].map(n => ({ name: `frozen${n}w`, maskFrom: t => t - n * WEEK, frozen: true })),
];

const toMatch = (r, hideAfter) => {
  const hidden = hideAfter !== null && Date.parse(r.date) > hideAfter;
  const ok = !hidden && Number.isFinite(r.hx) && Number.isFinite(r.ax);
  return { matchId: r.id, homeTeamId: r.home, awayTeamId: r.away, date: new Date(r.date), homeGoals: r.hg, awayGoals: r.ag,
    homeXG: ok ? r.hx : null, awayXG: ok ? r.ax : null, season: r.season, competition: r.competition };
};

function fit(train, referenceDate) {
  const dc = new DixonColesModel();
  const teams = [...new Set(train.flatMap(m => [m.homeTeamId, m.awayTeamId]))];
  const params = dc.fitModel(train, teams, 280, 0.04, { referenceDate });
  dc.setParams({ ...params, homeAdvantage: Math.max(-0.8, Math.min(1.2, params.homeAdvantage * predictionConfig.model.homeAdvantageScale)) });
  const px = new PoissonXgModel(); px.fit(train);
  const xgTrain = train.filter(m => m.homeXG != null).length;
  return { dc, px, xgTrain, n: train.length };
}

function predict(model, target, history, bt) {
  const t = { ...target }; delete t.homeGoals; delete t.awayGoals; t.homeXG = undefined; t.awayXG = undefined;
  const ctx = bt.buildAsOfPredictionContext(t, history);
  const full = model.dc.computeFullProbabilities(t.homeTeamId, t.awayTeamId, ctx.homeXG, ctx.awayXG, ctx.supplementaryData).flatProbabilities;
  const partner = model.px.computeGoalProbabilities(t.homeTeamId, t.awayTeamId);
  const blended = blendGoalProbabilities(full, partner, ensemble);
  const pick = f => { const s = f.homeWin + f.draw + f.awayWin; return { h: f.homeWin / s, d: f.draw / s, a: f.awayWin / s, o25: f.over25 }; };
  // "dcOnly" = persisted path when the partner has no rates (buildPoissonModel returns null).
  return { ens: pick(blended), dcOnly: pick(full), ctxXg: Number.isFinite(ctx.homeXG) && Number.isFinite(ctx.awayXG) };
}

const bt = new BacktestingEngine();
fs.mkdirSync(outDir, { recursive: true });
const out = fs.createWriteStream(path.join(outDir, 'predictions.jsonl'));
const started = Date.now();
for (const league of [...new Set(input.map(r => r.competition))]) {
  const rows = input.filter(r => r.competition === league).sort((a, b) => Date.parse(a.date) - Date.parse(b.date) || a.id.localeCompare(b.id));
  const state = Object.fromEntries(ARMS.map(a => [a.name, { model: null, fittedAt: -Infinity }]));
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i], t = Date.parse(r.date);
    if (t < FROM || t >= TO) continue;
    const trainRows = rows.slice(0, i).filter(x => Date.parse(x.date) + DELAY <= t);
    if (trainRows.length < MIN_TRAIN) continue;
    const rec = { id: r.id, competition: league, season: r.season, date: r.date, hg: r.hg, ag: r.ag, arms: {} };
    for (const arm of ARMS) {
      const st = state[arm.name];
      if (t - st.fittedAt >= WEEK) { // weekly refit, as ChronologicalForecastService
        const hide = arm.maskFrom(t);
        st.hide = hide;
        const cutoff = arm.frozen ? hide : t;
        const eligible = trainRows.filter(x => Date.parse(x.date) + DELAY <= cutoff);
        const from = windowStart(eligible, cutoff);
        const train = eligible.filter(x => Date.parse(x.date) >= from).map(x => toMatch(x, hide));
        st.model = fit(train, new Date(cutoff)); st.fittedAt = t;
      }
      const history = trainRows.map(x => toMatch(x, st.hide));
      const p = predict(st.model, toMatch(r, st.hide), history, bt);
      rec.arms[arm.name] = { ...p, trainN: st.model.n, trainXg: st.model.xgTrain };
    }
    out.write(JSON.stringify(rec) + '\n');
  }
  console.error(`${league} done in ${((Date.now() - started) / 1000).toFixed(0)}s`);
}
out.end();
