const test = require('node:test');
const assert = require('node:assert/strict');
const { negBinOver } = require('../dist/models/utils/MathUtils');
const {
  CARDS_P3STAR_SOURCE_SHA256, applyCardsP3Star, cardsP3StarMultiplier, isCardsDerby,
} = require('../dist-model-a/services/ModelACardsIntensity');
const corrected = require('../dist-model-a/services/SharedForecastCalculator');
const incumbent = require('../dist/services/SharedForecastCalculator');
const params = require('../model-a-runtime/services/model-a-cards-p3star.json');

const ensemble = { enabled: false, weights: { default: 0.5 } };
function prepared(homeTeamId = 'inter', awayTeamId = 'milan') {
  const cards = { expectedTotalCards: 4, negBinParams: { r: 10 }, overUnderTotal: {} };
  const flatProbabilities = { homeWin: 0.5, draw: 0.3, awayWin: 0.2 };
  for (const line of ['3.5', '4.5', '5.5']) {
    const over = negBinOver(Number(line), 4, Math.max(3, 10 * 0.82));
    cards.overUnderTotal[line] = { over, under: 1 - over };
    flatProbabilities[`cardsTotalOver${line.replace('.', '')}`] = over;
    flatProbabilities[`cardsTotalUnder${line.replace('.', '')}`] = 1 - over;
  }
  return { homeTeamId, awayTeamId, full: { cards, flatProbabilities }, matrix: { probabilities: [[1]] } };
}

test('corrected A carries exactly the frozen P3* parameters', () => {
  assert.equal(CARDS_P3STAR_SOURCE_SHA256, '3bec0256568cf6d3767439127ac5ad2b751144231c4d02a9180b80ad256e509e');
  assert.equal(params.schema, 'model-a-cards-p3star-v1');
  assert.ok(params.slopes.gapFitA < 0 && params.slopes.derby > 0);
  assert.deepEqual(Object.keys(params.level).sort(), ['Bundesliga', 'La Liga', 'Ligue 1', 'Premier League', 'Serie A']);
  assert.throws(() => require.resolve('../dist/services/ModelACardsIntensity'));
});

test('the P3* multiplier follows the frozen formula, with symmetric derbies and a league level', () => {
  assert.equal(isCardsDerby('Serie A', 'milan', 'inter'), true);
  assert.equal(isCardsDerby('Premier League', 'milan', 'inter'), false);
  const expected = (gap, derby, league) => params.level[league]
    * Math.exp(params.slopes.gapFitA * (gap - params.centring.gapFitA) + params.slopes.derby * (derby - params.centring.derby));
  const derby = cardsP3StarMultiplier({ competition: 'Serie A', homeTeamId: 'inter', awayTeamId: 'milan', homeWin: 0.5, awayWin: 0.2 });
  assert.ok(Math.abs(derby - expected(0.3, 1, 'Serie A')) < 1e-12);
  const plain = cardsP3StarMultiplier({ competition: 'Premier League', homeTeamId: 'a', awayTeamId: 'b', homeWin: 0.7, awayWin: 0.1 });
  assert.ok(Math.abs(plain - expected(0.6, 0, 'Premier League')) < 1e-12);
  // Unbalanced matches get fewer booking points than balanced ones in the same league.
  const balanced = cardsP3StarMultiplier({ competition: 'Premier League', homeTeamId: 'a', awayTeamId: 'b', homeWin: 0.35, awayWin: 0.35 });
  assert.ok(balanced > plain);
  // Unknown league keeps the level at 1; unusable 1X2 leaves the forecast unchanged.
  assert.ok(Math.abs(cardsP3StarMultiplier({ competition: 'Eredivisie', homeTeamId: 'a', awayTeamId: 'b', homeWin: 0.35, awayWin: 0.35 })
    - expected(0, 0, 'Serie A') / params.level['Serie A']) < 1e-12);
  assert.equal(cardsP3StarMultiplier({ competition: 'Serie A', homeTeamId: 'a', awayTeamId: 'b', homeWin: undefined, awayWin: 0.2 }), 1);
});

test('only the corrected shared forecast rescales booking-point lines, keeping dispersion and coherence', () => {
  const base = prepared();
  const before = { ...base.full.flatProbabilities };
  const result = corrected.finishSharedForecast(base, null, ensemble, false, { competition: 'Serie A' });
  const m = cardsP3StarMultiplier({ competition: 'Serie A', homeTeamId: 'inter', awayTeamId: 'milan', homeWin: 0.5, awayWin: 0.2 });
  assert.ok(Math.abs(base.full.cards.expectedTotalCards - Number((4 * m).toFixed(4))) < 1e-12);
  for (const line of ['35', '45', '55']) {
    const over = negBinOver(Number(`${line[0]}.${line[1]}`), 4 * m, 8.2);
    assert.ok(Math.abs(result.flatProbabilities[`cardsTotalOver${line}`] - Number(over.toFixed(6))) < 1e-12);
    assert.ok(Math.abs(result.flatProbabilities[`cardsTotalOver${line}`] + result.flatProbabilities[`cardsTotalUnder${line}`] - 1) < 1e-6);
  }
  assert.equal(result.flatProbabilities.homeWin, before.homeWin);
  // Without a cards context (C research path) and in the incumbent build nothing changes.
  const untouched = corrected.finishSharedForecast(prepared(), null, ensemble);
  assert.equal(untouched.flatProbabilities.cardsTotalOver45, before.cardsTotalOver45);
  const legacy = incumbent.finishSharedForecast(prepared(), null, ensemble, false, { competition: 'Serie A' });
  assert.equal(legacy.flatProbabilities.cardsTotalOver45, before.cardsTotalOver45);
});

test('missing card distributions are left alone', () => {
  const flat = { homeWin: 0.5, awayWin: 0.2 };
  assert.equal(applyCardsP3Star(undefined, flat, { competition: 'Serie A', homeTeamId: 'a', awayTeamId: 'b' }), 1);
  assert.deepEqual(flat, { homeWin: 0.5, awayWin: 0.2 });
});

test('a request isDerby flag cannot add to the fixed derby list in corrected A', () => {
  const team = { avg_yellow_cards: 2, avg_red_cards: 0.1 };
  const cardsFor = (dist, isDerby) => {
    const { PredictionContextBuilder } = require(`../${dist}/services/PredictionContextBuilder`);
    const { DixonColesModel } = require(`../${dist}/models/core/DixonColesModel`);
    const { prepareSharedForecast, finishSharedForecast } = require(`../${dist}/services/SharedForecastCalculator`);
    const context = new PredictionContextBuilder().build({ request: { isDerby }, homeTeam: team, awayTeam: team,
      referee: null, homePlayers: [], awayPlayers: [] });
    const forecast = prepareSharedForecast(new DixonColesModel(), 'inter', 'milan', 1.4, 1.2, context.supplementaryData);
    const { flatProbabilities } = finishSharedForecast(forecast, null, ensemble, false, { competition: 'Serie A' });
    return { mu: forecast.full.cards.expectedTotalCards, over45: flatProbabilities.cardsTotalOver45 };
  };
  assert.deepEqual(cardsFor('dist-model-a', true), cardsFor('dist-model-a', false));
  // The incumbent keeps its own request-driven boost and is not modified.
  assert.ok(cardsFor('dist', true).mu > cardsFor('dist', false).mu * 1.2);
});
