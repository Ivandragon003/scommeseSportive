'use strict';
// Baseline = current Model A cards model, read (not modified) from the backend sources via ts-node:
//   BacktestingEngine.buildAsOfPredictionContext  -> as-of team/referee inputs, competitiveness, context
//   DixonColesModel.computeFullProbabilities      -> SpecializedModels.computeCardsDistribution
//     + yellowCardMultiplier block + D1 fouls_drawn block -> flatProbabilities.cardsTotalOver{35,45,55,65}
// Hypotheses reuse mu/r of this baseline and only rescale the booking-points mean.
const path = require('node:path');
const { ROOT } = require('./db.cjs');

const BACKEND = path.join(ROOT, 'backend');
require(path.join(BACKEND, 'node_modules/ts-node')).register({
  transpileOnly: true, project: path.join(BACKEND, 'tsconfig.json'),
});
const { BacktestingEngine } = require(path.join(BACKEND, 'src/models/backtesting/BacktestingEngine.ts'));
const { DixonColesModel } = require(path.join(BACKEND, 'src/models/core/DixonColesModel.ts'));
const { SpecializedModels } = require(path.join(BACKEND, 'src/models/markets/SpecializedModels.ts'));

const LINES = [3.5, 4.5, 5.5, 6.5];
const engine = new BacktestingEngine();
const model = new DixonColesModel();
const specialized = new SpecializedModels();

const overProbs = (mu, r) => LINES.map((line) => specialized.negBinOver(line, mu, r));

function cardsOf(full) {
  const c = full.cards;
  const home = c.expectedHomeYellow + 2 * c.expectedHomeRed;
  const away = c.expectedAwayYellow + 2 * c.expectedAwayRed;
  return {
    mu: c.expectedTotalCards,
    r: Math.max(3, c.negBinParams.r * 0.82), // rCardPoints, as in computeCardsDistribution and DixonColesModel
    homeShare: home + away > 0 ? home / (home + away) : 0.5,
    flat: LINES.map((line) => full.flatProbabilities[`cardsTotalOver${String(line).replace('.', '')}`]),
    pHome: full.flatProbabilities.homeWin, pAway: full.flatProbabilities.awayWin,
  };
}

// `history` = completed matches of the same competition (as BacktestingEngine.loadBacktestMatches).
function baselineForecast(match, history) {
  const ctx = engine.buildAsOfPredictionContext(match, history);
  const supp = ctx.supplementaryData;
  const base = cardsOf(model.computeFullProbabilities(match.homeTeamId, match.awayTeamId, ctx.homeXG, ctx.awayXG, supp));
  const hasRefereeStats = Boolean(supp?.refereeStats);
  const noRef = hasRefereeStats
    ? cardsOf(model.computeFullProbabilities(match.homeTeamId, match.awayTeamId, ctx.homeXG, ctx.awayXG,
      { ...supp, refereeStats: undefined }))
    : base;
  return {
    mu: base.mu, r: base.r, homeShare: base.homeShare, flat: base.flat,
    // 1X2 of the same unfitted DixonColesModel used by the as-of replay (lambda = 0.6*default + 0.4*as-of xG).
    pHome: base.pHome, pAway: base.pAway,
    muNoRef: noRef.mu, rNoRef: noRef.r, homeShareNoRef: noRef.homeShare,
    hasRefereeStats,
    homeYellowN: supp?.homeTeamStats?.sampleSizeYellow ?? 0,
    awayYellowN: supp?.awayTeamStats?.sampleSizeYellow ?? 0,
  };
}

module.exports = { LINES, overProbs, baselineForecast };
