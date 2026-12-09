const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {
  GOAL_PLATT_KEYS, GOAL_PLATT_RECIPE_SHA256, applyGoalPlatt, goalPlattProbabilities,
} = require('../dist-model-a/services/ModelAGoalPlatt');

const sporting = {
  homeWin: 0.559, draw: 0.239, awayWin: 0.202,
  over05: 0.933, under05: 0.067, over15: 0.766, under15: 0.234, over25: 0.523, under25: 0.477,
  over35: 0.301, under35: 0.699, over45: 0.148, under45: 0.852, btts: 0.523, bttsNo: 0.477,
};

test('corrected A loads exactly the frozen and validated goal Platt recipe', () => {
  const overlay = require('../model-a-runtime/services/model-a-goal-platt.json');
  const frozen = require(path.join(__dirname, '../experiments/a-prospective-variants/frozen-goals.json'));
  assert.deepEqual(overlay, frozen);
  assert.equal(GOAL_PLATT_RECIPE_SHA256, '962f7367ed6b0daaab82797f34bf7d6a217d61dca0a06121d1b4599233b94fc2');
  assert.deepEqual([...GOAL_PLATT_KEYS], frozen.scoreKeys);
});

test('goal Platt output is coherent and derives double chance and draw no bet from the calibrated 1X2', () => {
  const p = goalPlattProbabilities(sporting);
  assert.ok(Math.abs(p.homeWin + p.draw + p.awayWin - 1) < 1e-12);
  for (const line of ['05', '15', '25', '35', '45']) assert.ok(Math.abs(p[`over${line}`] + p[`under${line}`] - 1) < 1e-12);
  assert.ok(p.over05 >= p.over15 && p.over15 >= p.over25 && p.over25 >= p.over35 && p.over35 >= p.over45);
  assert.ok(Math.abs(p.btts + p.bttsNo - 1) < 1e-12);
  assert.ok(Math.abs(p.double_chance_1x - (p.homeWin + p.draw)) < 1e-12);
  assert.ok(Math.abs(p.dnb_home - p.homeWin / (p.homeWin + p.awayWin)) < 1e-12);
  // The frozen recipe removes A's goal over-estimation on the development sample.
  assert.ok(p.over25 < sporting.over25 && p.btts < sporting.btts);
});

test('only goal keys present in the vector change; other markets and incomplete vectors keep isotonic values', () => {
  const isotonic = { ...sporting, homeWin: 0.5, shotsOver205: 0.61, yellowOver45: 0.4 };
  const result = applyGoalPlatt(sporting, isotonic);
  assert.equal(result.shotsOver205, 0.61);
  assert.equal(result.yellowOver45, 0.4);
  assert.equal(result.double_chance_1x, undefined);
  assert.equal(result.homeWin, goalPlattProbabilities(sporting).homeWin);
  const incomplete = { ...sporting };
  delete incomplete.under45;
  assert.equal(goalPlattProbabilities(incomplete), null);
  assert.equal(applyGoalPlatt(incomplete, isotonic), isotonic);
  assert.equal(goalPlattProbabilities({ ...sporting, draw: Number.NaN }), null);
});

test('corrected market analysis uses Platt for goals while the incumbent keeps the isotonic profile', () => {
  const analyze = (runtime) => {
    const { ValueBettingEngine } = require(`../${runtime}/models/value/ValueBettingEngine.js`);
    const { analyzeMarketsEnhanced, applyCalibrationToFlatProbabilities } = require(`../${runtime}/models/value/EnhancedMarketAnalysis.js`);
    const engine = new ValueBettingEngine();
    const flat = { ...sporting, double_chance_1x: 0.8, shotsOver205: 0.6 };
    const points = [{ x: 0.2, y: 0.25 }, { x: 0.5, y: 0.52 }, { x: 0.8, y: 0.78 }];
    let observed;
    analyzeMarketsEnhanced({
      flatProbabilities: flat, marketGroups: engine.buildMarketGroups({ homeWin: 2.1, draw: 3.5, awayWin: 4.4 }),
      marketNames: { homeWin: '1', draw: 'X', awayWin: '2' }, matchId: 'm', richnessScore: 0.7,
      calibrationPoints: points, nCalibrationObs: 200, engine,
      onFullCalibratedProbabilities: (value) => { observed = value; },
    });
    return { observed, isotonic: applyCalibrationToFlatProbabilities(flat, points, 200, engine) };
  };
  const corrected = analyze('dist-model-a');
  const expected = goalPlattProbabilities(sporting);
  for (const key of [...GOAL_PLATT_KEYS, 'double_chance_1x']) assert.equal(corrected.observed[key], expected[key]);
  assert.equal(corrected.observed.shotsOver205, corrected.isotonic.shotsOver205);
  const incumbentEnhanced = require('../dist/models/value/EnhancedMarketAnalysis.js');
  assert.equal(typeof incumbentEnhanced.analyzeMarketsEnhanced, 'function');
  assert.doesNotThrow(() => require('../dist/services/PredictionService'));
  assert.throws(() => require.resolve('../dist/services/ModelAGoalPlatt'));
});
