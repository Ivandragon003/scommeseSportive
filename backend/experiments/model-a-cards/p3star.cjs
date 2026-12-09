'use strict';
// Final pre-registered arm P3* (2026-12-09), fixed before any result was seen:
//   mu* = mu * L * exp(b_gap*(gapFitA - c_gap) + b_derby*(derby - c_derby)), r unchanged.
//   L as in P2/P3; GLM on the L-corrected offset, centred slopes, no intercept, walk-forward by season.
//   gapFitA = |homeWin - awayWin| of the raw ensemble 1X2 (Dixon-Coles blended with Poisson-xG, before
//   calibration/Platt/market blend) of the archived strict corrected Model A replay:
//   goalComponents.ensemble.probabilities, verified equal to w*DC + (1-w)*Poisson-xG on every row.
//   NOT probabilities.flatProbabilities: there 1X2 was replaced afterwards by applyModelAOneXTwoForm
//   (recent-form adjustment) in 4,335/5,407 rows. Top-level probabilities.homeWin is DC-only or form-adjusted.
// Matches without a replay row are excluded from both arms. No Holm (single arm).
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const readline = require('node:readline');
const { ROOT } = require('./db.cjs');
const { LINES } = require('./baseline.cjs');
const { DERBIES } = require('./features.cjs');
const { BOOTSTRAP, SEED, compare } = require('./evaluate.cjs');
const { TOP5, CUTOFF, MIN_TEAM_CARD_MATCHES, buildDataset } = require('./dataset.cjs');
const { fitGlm, attachLevel, levelAsOf, walkForward, glmArm, means, strip, LEVEL_WINDOW, LEVEL_MIN } = require('./porting.cjs');

const OUT_DIR = path.join(ROOT, 'artifacts/model-a-cards');
const STRICT_A = path.join(ROOT, 'artifacts/a-followup/baseline/strict-corrected-predictions.jsonl');
const FEATURES = [['gapFitA', (r) => r.gapFitA], ['derby', (r) => r.feat.derby]];

async function loadReplay() {
  const out = new Map(); let mismatch = 0, checked = 0, formReplaced = 0;
  const rl = readline.createInterface({ input: fs.createReadStream(STRICT_A) });
  for await (const line of rl) {
    const r = JSON.parse(line);
    const g = r.goalComponents; const ens = g?.ensemble?.probabilities;
    if (!ens || !Number.isFinite(ens.homeWin) || !Number.isFinite(ens.awayWin)) continue;
    // Integrity: the field must be the raw blend of the DC and Poisson-xG components.
    const w = g.ensemble.weights?.weights?.oneXTwo;
    checked += 1;
    if (!(Math.abs(ens.homeWin - (w * g.dc.probabilities.homeWin + (1 - w) * g.poisson.probabilities.homeWin)) < 1e-12
      && Math.abs(ens.awayWin - (w * g.dc.probabilities.awayWin + (1 - w) * g.poisson.probabilities.awayWin)) < 1e-12)) mismatch += 1;
    const flat = r.probabilities?.flatProbabilities;
    if (flat && Math.abs(flat.homeWin - ens.homeWin) > 1e-12) formReplaced += 1;
    out.set(r.matchId, { gap: Math.abs(ens.homeWin - ens.awayWin), stage: r.stage });
  }
  return { out, checked, mismatch, formReplaced };
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const { rows, cardRows } = await buildDataset();
  attachLevel(cardRows); // L uses all card matches of the league, as in P2/P3
  const replay = await loadReplay();
  const paired = rows.filter((r) => replay.out.has(r.matchId));
  for (const r of paired) r.gapFitA = replay.out.get(r.matchId).gap;
  const seasons = [...new Set(paired.map((r) => r.season))].sort();
  const evalSeasons = seasons.slice(1);
  const evalRows = paired.filter((r) => evalSeasons.includes(r.season));
  const muL = (r) => r.base.mu * r.L;

  const arm = walkForward(paired, evalSeasons, glmArm(FEATURES, muL));
  const result = { params: arm.params, ...strip(compare(evalRows, arm.forecasts)), means: means(evalRows, arm.forecasts) };
  const baselineMeans = means(evalRows, null);
  const leaguesNotWorse = Object.values(result.byLeague).filter((s) => s.dLL <= 0).length;
  const seasonsImproved = Object.values(result.bySeason).filter((s) => s.dLL < 0).length;
  result.criteria = {
    dLLNegativeCI: result.ll.delta < 0 && result.ll.ci[1] < 0 && result.ll.p < 0.05,
    leaguesNotWorse: leaguesNotWorse >= 4,
    seasons: seasonsImproved === evalSeasons.length,
    level: Math.abs(result.means.all.biasPct) <= 2 && TOP5.every((l) => Math.abs(result.means[l].biasPct) <= 5),
  };
  result.leaguesNotWorse = leaguesNotWorse; result.seasonsImproved = seasonsImproved;
  result.pass = Object.values(result.criteria).every(Boolean);

  // Frozen runtime parameters: slopes on all replay rows with L applied; L per league at the cutoff.
  const fit = fitGlm(paired, muL, FEATURES);
  const frozen = {
    schema: 'model-a-cards-p3star-v1', cutoff: CUTOFF, createdFrom: 'backend/experiments/model-a-cards/p3star.cjs',
    glm: { slopes: Object.fromEntries(fit.names.map((n, j) => [n, fit.slopes[j]])),
      centring: Object.fromEntries(fit.names.map((n, j) => [n, fit.means[j]])), discardedIntercept: fit.intercept,
      estimationRows: paired.length, estimationSeasons: seasons },
    level: Object.fromEntries(TOP5.map((l) => [l, levelAsOf(cardRows, l, Date.parse(CUTOFF))])),
    derbies: DERBIES,
    definitions: {
      target: 'booking points = (home+away yellows) + 2*(home+away reds); bookingPoints in backend/src/utils/dataHelpers.ts',
      mu: 'full.cards.expectedTotalCards of DixonColesModel.computeFullProbabilities(...), i.e. after computeCardsDistribution, the yellowCardMultiplier block and the D1 fouls_drawn block',
      r: 'max(3, full.cards.negBinParams.r * 0.82) (rCardPoints; negBinParams.r is the yellow dispersion, unchanged by both blocks)',
      over: 'P(Over line) = SpecializedModels.negBinOver(line, mu*, r) for lines 3.5, 4.5, 5.5, 6.5 (and any other card-points line)',
      gapFitA: '|homeWin - awayWin| of the raw ensemble flat probabilities returned by blendGoalProbabilities in finishSharedForecast (Dixon-Coles blended with Poisson-xG, before the recent-form 1X2 replacement, calibration, Platt and market blend); replay field goalComponents.ensemble.probabilities',
      derby: '1 if the unordered pair {homeTeamId, awayTeamId} is in derbies[competition], else 0',
      level: `L[league] = sum(observed booking points) / sum(baseline mu) over the last ${LEVEL_WINDOW} completed card matches of the league with kickoff + 2h <= kickoff; L = 1 with fewer than ${LEVEL_MIN}. Frozen values computed at the cutoff with the replayed baseline mu.`,
      formula: 'mu* = mu * L[league] * exp(slope_gapFitA*(gapFitA - centring_gapFitA) + slope_derby*(derby - centring_derby)); r unchanged',
      minTeamCardMatches: MIN_TEAM_CARD_MATCHES, lines: LINES,
    },
  };
  const body = JSON.stringify(frozen, null, 2);
  const sha256 = crypto.createHash('sha256').update(body).digest('hex');
  fs.writeFileSync(path.join(OUT_DIR, 'frozen-p3star.json'), body);
  fs.writeFileSync(path.join(OUT_DIR, 'frozen-p3star.json.sha256'), `${sha256}  frozen-p3star.json\n`);

  const summary = { createdAt: new Date().toISOString(), field: 'goalComponents.ensemble.probabilities (raw DC + Poisson-xG blend)',
    replayRows: replay.out.size, ensembleCheck: { checked: replay.checked, notRawBlend: replay.mismatch, flat1x2FormReplaced: replay.formReplaced },
    eligibleRows: rows.length, pairedRows: paired.length, excludedNoReplay: rows.length - paired.length,
    evalSeasons, evalRows: evalRows.length, bootstrap: BOOTSTRAP, seed: SEED, baselineMeans, result, frozenSha256: sha256 };
  fs.writeFileSync(path.join(OUT_DIR, 'p3star-summary.json'), JSON.stringify(summary, null, 2));
  fs.writeFileSync(path.join(OUT_DIR, 'p3star-matches.jsonl'), evalRows.map((r) => JSON.stringify({
    matchId: r.matchId, competition: r.competition, season: r.season, bp: r.bp, muBase: r.base.mu, L: r.L,
    gapFitA: r.gapFitA, derby: r.feat.derby, muP3star: arm.forecasts.get(r.matchId).mu })).join('\n') + '\n');
  console.log(JSON.stringify({ ...summary, frozen: { ...frozen, derbies: '(see file)' } }, null, 1));
}

module.exports = { main };
