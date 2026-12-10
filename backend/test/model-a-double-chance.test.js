const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const load = (dist) => ({ ...require(`../${dist}/services/OddsApiService`), ...require(`../${dist}/models/value/ValueBettingEngine`) });
const corrected = load('dist-model-a'), incumbent = load('dist');
const read = (build, homeTeam, awayTeam, outcomes) => new build.OddsApiService('mapping-only').compareBookmakers({ homeTeam, awayTeam,
  bookmakers: [{ bookmakerKey: 'b', bookmakerName: 'B', markets: [{ marketKey: 'double_chance', outcomes }] }] }).B ?? {};
const odds = { homeWin: 1.95, draw: 3.6, awayWin: 4.1 };
const doubleChance = { double_chance_1x: 1.25, double_chance_x2: 1.9, double_chance_12: 1.3 };

test('corrected A reads the provider double chance names in any order and never guesses a team', () => {
  const prices = [{ name: 'Paris Saint Germain or Draw', price: 1.2 }, { name: 'Draw or Le Havre', price: 3.1 }, { name: 'Le Havre or Paris Saint Germain', price: 1.15 }];
  assert.deepEqual(read(corrected, 'Le Havre', 'Paris Saint Germain', prices), { double_chance_x2: 1.2, double_chance_1x: 3.1, double_chance_12: 1.15 });
  // One team name contained in the other must not be confused.
  assert.deepEqual(read(corrected, 'Inter', 'Inter Miami', [{ name: 'Inter Miami or Draw', price: 1.5 }, { name: 'Inter or Draw', price: 1.4 }]),
    { double_chance_x2: 1.5, double_chance_1x: 1.4 });
  assert.deepEqual(read(corrected, 'Inter', 'Milan', [{ name: 'Torino or Draw', price: 1.5 }]), {});
  assert.deepEqual(read(corrected, 'Inter', 'Milan', [{ name: '1X', price: 1.3 }]), { double_chance_1x: 1.3 });
});

test('corrected A removes the margin knowing that two of the three double chances always win', () => {
  const engine = new corrected.ValueBettingEngine(), groups = engine.buildMarketGroups(doubleChance);
  const fair = Object.keys(doubleChance).map((key) => engine.impliedProbabilityNoVig(groups[key].odds,
    [groups[key].odds, ...groups[key].companions], engine.fairProbabilityTotal(key)));
  assert.ok(Math.abs(fair.reduce((a, b) => a + b) - 2) < 1e-9);
  assert.ok(fair[0] > 0.75 && fair[0] < 0.8);
  // With one price missing the margin cannot be measured, so there is no market probability to anchor on.
  const partial = engine.buildMarketGroups({ double_chance_1x: 1.25, double_chance_x2: 1.9 });
  assert.deepEqual(partial.double_chance_1x.companions, []);
  assert.equal(engine.impliedProbabilityNoVig(2, [2, 2]), 0.5); // every other market is unchanged
});

test('double chance prices do not raise the threshold of 1X2 bets in corrected A', () => {
  const threshold = (build, prices) => { const engine = new build.ValueBettingEngine();
    return engine.minEvForCategory('goal_1x2', engine.computeCategoryMarginsFromGroups(engine.buildMarketGroups(prices)).goal_1x2, 'homeWin'); };
  assert.ok(Math.abs(threshold(corrected, { ...odds, ...doubleChance }) - threshold(corrected, odds)) < 0.01);
  // Why the previous build must not receive them: its threshold would more than double.
  assert.ok(threshold(incumbent, { ...odds, ...doubleChance }) > 2 * threshold(incumbent, odds));
});

test('a generous double chance price qualifies in corrected A and a fair one does not', () => {
  const engine = new corrected.ValueBettingEngine();
  const context = { enableMarketBlending: true, richnessScore: 0.85, homeSampleSize: 40, awaySampleSize: 40 };
  const run = (prices) => engine.analyzeMarketsWithVigRemoval({ double_chance_1x: 0.78, double_chance_x2: 0.5, double_chance_12: 0.72 },
    engine.buildMarketGroups(prices), {}, context).map((bet) => bet.selection);
  assert.deepEqual(run(doubleChance), []);
  assert.ok(run({ double_chance_1x: 1.55, double_chance_x2: 2.05, double_chance_12: 1.6 }).length > 0);
});

test('the previous build and the Nightly wiring keep double chance out of the incumbent engine', () => {
  assert.deepEqual(read(incumbent, 'Inter', 'Milan', [{ name: 'Inter or Draw', price: 1.3 }]), {});
  const runtime = readFileSync(join(__dirname, '../dist-model-a/research/ResearchRecommendationRuntime.js'), 'utf8');
  assert.match(runtime, /require\("\.\.\/services\/AppPredictionOddsService"\)/);
  assert.match(runtime, /dist\/research\/ChallengerTeamRecommendation/);
});
