const test = require('node:test');
const assert = require('node:assert/strict');
const { ValueBettingEngine: Corrected } = require('../dist-model-a/models/value/ValueBettingEngine');
const { ValueBettingEngine: Incumbent } = require('../dist/models/value/ValueBettingEngine');
const { learnBlendWeights: learnCorrected } = require('../dist-model-a/services/MarketBlendLearningService');
const { learnBlendWeights: learnIncumbent } = require('../dist/services/MarketBlendLearningService');
const { predictionEngineConfig } = require('../dist-model-a/config/PredictionEngineConfig');

const blend = (Engine, hasCompanions, context = {}) => new Engine()
  .blendWithMarketProbability(0.60, 0.45, 'goal_1x2', { enableMarketBlending: true, ...context }, hasCompanions, 0.2);

test('corrected A anchors the decision probability on the market with a small configurable model weight', () => {
  assert.equal(predictionEngineConfig.marketBlending.marketFirstModelWeight, 0.05);
  const result = blend(Corrected, true);
  assert.equal(result.modelWeight, 0.05);
  assert.equal(result.marketAnchored, true);
  assert.ok(Math.abs(result.probability - (0.05 * 0.60 + 0.95 * 0.45)) < 1e-9);
  // The incumbent runtime keeps the previous heuristic floor.
  assert.ok(blend(Incumbent, true).modelWeight >= 0.40);
});

test('learned weights may move the model weight down to zero but only within the configured shift', () => {
  const low = blend(Corrected, true, { learnedBlendWeights: { goal_1x2: { modelWeight: 0, sampleSize: 500 } } });
  assert.equal(low.modelWeight, 0);
  assert.equal(low.probability, 0.45);
  const high = blend(Corrected, true, { learnedBlendWeights: { goal_1x2: { modelWeight: 0.9, sampleSize: 500 } } });
  assert.ok(Math.abs(high.modelWeight - (0.05 + predictionEngineConfig.marketBlending.learnedBlendMaxShift)) < 1e-9);
});

test('without complementary prices there is no market probability and no qualifying opportunity', () => {
  const result = blend(Corrected, false);
  assert.equal(result.marketAnchored, false);
  const analyze = (Engine, sheet) => {
    const engine = new Engine();
    return engine.analyzeMarketsWithVigRemoval({ homeWin: 0.7, draw: 0.2, awayWin: 0.1 }, engine.buildMarketGroups(sheet),
      { homeWin: '1', draw: 'X', awayWin: '2' }, { enableMarketBlending: true }).filter((bet) => bet.selection === 'homeWin');
  };
  // A lone price: the incumbent still falls back to the model, corrected A claims no value.
  assert.ok(analyze(Incumbent, { homeWin: 2.6 }).length > 0);
  assert.deepEqual(analyze(Corrected, { homeWin: 2.6 }), []);
  // A complete sheet: the probability is the market's, so a fair price shows no value either.
  assert.deepEqual(analyze(Corrected, { homeWin: 2.6, draw: 3.3, awayWin: 2.9 }), []);
});

test('blend weight learning searches the whole 0-1 range in corrected A only', () => {
  const samples = [];
  for (let i = 0; i < 400; i++) {
    const market = 0.2 + (i % 50) / 100;
    samples.push({ category: 'goal_1x2', modelProb: i % 2 ? 0.9 : 0.1, marketProbNoVig: market, outcome: (i * 37) % 100 < market * 100 ? 1 : 0 });
  }
  assert.ok(learnCorrected(samples).goal_1x2.modelWeight < 0.40);
  assert.ok(learnIncumbent(samples).goal_1x2.modelWeight >= 0.40);
});
