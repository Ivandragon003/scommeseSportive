const test = require('node:test');
const assert = require('node:assert/strict');
const { ResearchRecommendationRuntime } = require('../dist/research/ResearchRecommendationRuntime');
const { buildChallengerRecommendation, challengerTechnicalReason } = require('../dist/research/ChallengerRecommendation');
const { RECOMMENDATION_MODEL_C, RECOMMENDATION_BASELINE_C } = require('../dist/research/ResearchRecommendationPolicy');
const { buildProbabilityConfiguration } = require('../dist/research/ProbabilityConfiguration');
const { coherentProbabilityPipelineHash, COHERENT_PROBABILITY_PROTOCOL } = require('../dist/research/CoherentProbabilityPipeline');
const { scoreMatrixMarkets } = require('../dist/research/GoalSettlement');
const { quoteForecast } = require('../dist/research/ResearchEvaluation');
const { researchHash } = require('../dist/research/ResearchStore');
const { ValueBettingEngine } = require('../dist/models/value/ValueBettingEngine');
const { CANONICAL_RECOMMENDATION_POLICY, pickCanonicalBetRecommendation } = require('../dist/services/CanonicalBetRecommendation');

const at = '2026-10-30T10:00:00.000Z';
const matrix = [[.2, .2, 0], [.6, 0, 0], [0, 0, 0]];
const quote = (selection, side, odds, overrides = {}) => ({ selection, side, odds, market: '1x2', bookmaker: 'Real Book',
  source: 'odds_api', priceType: 'prematch', capturedAt: at, updatedAt: at, ...overrides });
const quotes = () => [quote('homeWin', 'home', 2), quote('draw', 'draw', 4), quote('awayWin', 'away', 4)];
function challenger(overrides = {}) {
  const configuration = buildProbabilityConfiguration({ family: 'C', baselineVersion: RECOMMENDATION_BASELINE_C,
    pipelineHashV2: coherentProbabilityPipelineHash(), mode: 'identity' });
  return { family: 'C', modelVersion: RECOMMENDATION_MODEL_C, validated: true, action: 'ABSTAIN',
    reason: '{"insufficient_validation_calibration":3}', probabilityProtocol: COHERENT_PROBABILITY_PROTOCOL,
    calibrationPipelineHash: coherentProbabilityPipelineHash(), calibrationAvailableAt: '2026-10-27T00:00:00Z',
    probabilityConfiguration: configuration.descriptor, probabilityConfigurationHash: configuration.hash,
    prospectiveMatrix: matrix, probabilityStages: { raw: scoreMatrixMarkets(matrix), decision: scoreMatrixMarkets(matrix) },
    forecastAt: at, ...overrides };
}
const opportunity = (overrides = {}) => ({ selection: 'homeWin', marketName: 'Vittoria casa', marketCategory: 'goal_1x2',
  marketTier: 'CORE', bookmakerOdds: 2, confidence: 'MEDIUM', ourProbability: 60, expectedValue: 20,
  edge: 10, edgeNoVig: 10, kellyFraction: 5, suggestedStakePercent: 2.34, isValueBet: true, ...overrides });
function fixture(options = {}) {
  let now = Date.parse(at);
  const calls = { prepare: 0, predict: [], registered: [], marketWrites: [], cohort: [], odds: 0, modelChecks: [], appOdds: 0 };
  const model = { source: 'PredictionService', version: `APP-A-${'a'.repeat(20)}`, codeHash: '1'.repeat(64),
    configHash: '2'.repeat(64), stateHash: '3'.repeat(64) };
  const selected = options.selected === undefined ? opportunity() : options.selected;
  const packet = { policyVersion: CANONICAL_RECOMMENDATION_POLICY, selected, ranked: selected ? [selected] : [],
    decisionStatus: selected ? 'RECOMMENDED' : 'NO_BET', asOf: at, model,
    odds: { source: 'odds_api', capturedAt: at, bookmakerBySelection: Object.fromEntries((options.appQuotes ?? options.quotes ?? quotes()).map((value) => [value.selection, value.bookmaker])) },
    probabilities: { raw: { homeWin: .61 }, decision: { homeWin: .6 } } };
  const row = { match_id: 'm1', home_team_id: 'h', away_team_id: 'a', home_team_name: 'Home', away_team_name: 'Away',
    competition: 'Serie A', season: '2026/2027', date: '2026-10-30T19:00:00Z', home_goals: null, away_goals: null };
  const job = { id: 'v2-job', leaseToken: 'owned-lease', matchId: 'm1', kickoffAt: row.date,
    windowStartAt: '2026-10-30T02:07:00Z', windowEndAt: '2026-10-31T02:07:00Z', runId: 'real-run',
    policyHash: '4'.repeat(64), originInputId: 'immutable-input-v1', originDecisionIds: { A: 'origin-A', C: 'origin-C' } };
  const prepared = { job, status: 'upcoming', kickoffAt: row.date, quotes: options.quotes ?? quotes(),
    inputSnapshot: { observedAt: at, match: { matchId: 'm1' }, providerEventId: 'odds-real-fixture' },
    decisions: [{ family: 'A', modelVersion: RECOMMENDATION_BASELINE_C, action: 'ABSTAIN', validated: true },
      options.challenger ?? challenger()] };
  const markets = ['1x2', 'asian_handicap'].map((market) => ({ family: 'C', market, state: 'EXPERIMENTAL' }));
  const db = { getMatchById: async () => row, saveSchedulerRun: async (run) => { calls.modelChecks.push(run); }, research: {
    listMarkets: async ({ family }) => markets.filter((market) => market.family === family),
    saveModel: async (value) => { calls.registered.push(value); now += 10; return value; },
    setMarketState: async (value) => { calls.marketWrites.push(value); markets.push(value); now += 10; },
  } };
  const researchRuntime = { prepareNightly: async () => { calls.prepare++; if (options.prepareFailure) throw options.prepareFailure; return prepared; },
    beginNightlyCohort: (id) => calls.cohort.push(id), getQuotaStatus: () => ({ remaining: 205 }) };
  const predictionService = { predict: async (request, settings) => {
    calls.predict.push({ request, settings }); if (options.predictionFailure) throw Error('private-url-sentinel');
    now += options.advanceDuringPrediction ?? 0;
    return { canonicalRecommendation: packet };
  } };
  const odds = { getQuotaStatus: () => ({ remaining: 205 }), getOdds: async () => {
    calls.odds++; return [{ matchId: 'odds-real-fixture', homeTeam: 'Home', awayTeam: 'Away', commenceTime: row.date,
      capturedAt: at, provider: 'odds_api', bookmakers: [{ bookmakerName: 'Real Book', bookmakerKey: 'real', updatedAt: at,
        markets: [{ marketKey: 'h2h', outcomes: [{ name: 'Home', price: 2 }, { name: 'Draw', price: 4 }, { name: 'Away', price: 4 }] }] }] }];
  } };
  const appOdds = { getQuotaStatus: () => ({ remaining: 205 }), load: async () => {
    calls.appOdds++;
    if (options.appOddsFailure) throw options.appOddsFailure;
    const sheet = (options.appQuotes ?? options.quotes ?? quotes()).filter((value) =>
      !require('../dist/research/ResearchRecommendationPolicy').recommendationQuoteReason(value, new Date(now), 'A'));
    return { quotes: sheet, sharedOdds: { odds: Object.fromEntries(sheet.map((value) => [value.selection, value.odds])),
      bookmakerBySelection: Object.fromEntries(sheet.map((value) => [value.selection, value.bookmaker])),
      source: 'odds_api', capturedAt: at }, metadata: { providerEventId: 'app-full-fixture' } };
  } };
  // The injected forecast uses identity calibration, independently of the real release configuration.
  const deploymentC = { source: 'fallback', revision: 'synthetic-fixture', deployment: {
    modelVersion: RECOMMENDATION_MODEL_C, baselineVersion: RECOMMENDATION_BASELINE_C, selectorPolicy: 'canonical-binary-v1',
    probabilityConfigurationHash: challenger().probabilityConfigurationHash, artifactHash: null } };
  const runtime = new ResearchRecommendationRuntime(db, { clock: () => new Date(now), researchRuntime, predictionService, odds, appOdds,
    deploymentC });
  return { runtime, job, packet, prepared, row, calls, db, researchRuntime, predictionService, odds, appOdds, clock: () => new Date(now),
    setTime: (value) => { now = Date.parse(value); } };
}

test('runtime preserves the ordinary A predictor advice and stake with its full quote sheet independent of C', async () => {
  const { PredictionService } = require('../dist/services/PredictionService');
  const { DixonColesModel } = require('../dist/models/core/DixonColesModel');
  const sheet = [quote('homeWin', 'home', 3.6), quote('draw', 'draw', 3.9), quote('awayWin', 'away', 2.1)];
  const appSheet = [...sheet,
    quote('cards_total_over_4.5', 'over', 2, { market: 'cards_total', line: 4.5 }),
    quote('cards_total_under_4.5', 'under', 1.9, { market: 'cards_total', line: 4.5 })];
  const f = fixture({ quotes: sheet, appQuotes: appSheet });
  f.row.home_team_id = 'home'; f.row.away_team_id = 'away'; f.row.competition = 'Test League';
  const params = new DixonColesModel().getParams();
  params.attackParams = { home: .4, away: -.4 }; params.defenceParams = { home: 0, away: 0 };
  Object.assign(f.db, {
    getLatestModelParams: async () => ({ params }),
    getTeamsByIds: async (ids) => ids.map((team_id) => ({ team_id, name: team_id, competition: 'Test League' })),
    getTeamHistoricalCoverageBatch: async () => ({}), getTeamScheduleInsightsBatch: async () => ({}),
    appendPredictions: async () => assert.fail('Preview must not duplicate app prediction audit'),
  });
  const predictor = new PredictionService(f.db, { getMatchDetails: async () => assert.fail('Unexpected provider request') });
  predictor.applyAdaptiveTuning = async () => null;
  // Preserve real DC/Poisson/engine inference; isolate only expensive calibration fitting with truthful zero observations.
  predictor.getCalibrationProfile = async () => ({ calibrationPoints: [{ x: 0, y: 0 }, { x: 1, y: 1 }],
    nObservations: 0, byFamily: {}, learnedBlendWeights: {} });
  const ordinary = await predictor.predict({ homeTeamId: f.row.home_team_id, awayTeamId: f.row.away_team_id,
    matchId: f.job.matchId, competition: f.row.competition, season: f.row.season },
  { asOf: at, recordAudit: false, sharedOdds: (await f.appOdds.load(f.row)).sharedOdds });
  const runtime = new ResearchRecommendationRuntime(f.db, { clock: f.clock, researchRuntime: f.researchRuntime,
    predictionService: predictor, odds: f.odds, appOdds: f.appOdds });
  const result = await runtime.prepare(f.job);
  const packet = result.inputSnapshot.forecasts.A;
  assert.deepEqual(packet.selected, ordinary.canonicalRecommendation.selected);
  assert.deepEqual(packet.ranked, ordinary.canonicalRecommendation.ranked);
  assert.ok(Object.hasOwn(packet.odds.bookmakerBySelection, 'cardsTotalOver45'));
  assert.ok(result.inputSnapshot.quoteSnapshots.C.some((value) => value.market === 'cards_total'));
  assert.equal(result.decisions[1].action, 'ABSTAIN', 'a catalog price cannot replace a valid C forecast');
  assert.ok(Object.hasOwn(packet.odds.bookmakerBySelection, 'homewin'));
  assert.ok(Object.hasOwn(packet.odds.bookmakerBySelection, 'awaywin'));
  assert.equal(packet.selected.selection, 'homeWin');
  assert.equal(result.decisions[0].action, 'BET'); assert.equal(result.decisions[0].selection, packet.selected.selection);
  assert.equal(result.decisions[0].quote, sheet[0]); assert.equal(result.decisions[0].quote.odds, packet.selected.bookmakerOdds);
  assert.equal(result.decisions[0].suggestedStakePercent, packet.selected.suggestedStakePercent);
  const check = f.calls.modelChecks.find((run) => run.summary.source === 'PredictionService');
  assert.equal(check.success, true); assert.equal(check.summary.checks.sharedSnapshot, true);
});

test('C uses the canonical picker and existing engine units: probability .6 at odds2 remains EV20%, without double calibration', () => {
  const decision = challenger();
  assert.equal(challengerTechnicalReason(decision, at), null);
  const result = buildChallengerRecommendation({ decision, quotes: quotes(), observedAt: at,
    competition: 'Serie A', allowedMarkets: ['1x2'] });
  const home = result.opportunities.find((value) => value.selection === 'homeWin');
  assert.ok(home); assert.equal(home.ourProbability, 60); assert.equal(home.expectedValue, 20);
  assert.equal(home.calibratedProbability, 60); assert.equal(home.blendedProbability, 60);
  const expected = new ValueBettingEngine().analyzeMarketsWithVigRemoval({ homeWin: .6, draw: .2, awayWin: .2 }, {
    homeWin: { selection: 'homeWin', odds: 2, companions: [4, 4] },
    draw: { selection: 'draw', odds: 4, companions: [2, 4] }, awayWin: { selection: 'awayWin', odds: 4, companions: [2, 4] },
  }, { homeWin: 'homeWin', draw: 'draw', awayWin: 'awayWin' }, {
    competition: 'Serie A', enableMarketCalibration: false, enableMarketBlending: false,
  });
  const withoutPolicyStake = (value) => {
    const { engineSuggestedStakePercent, ...original } = value;
    return { ...original, suggestedStakePercent: engineSuggestedStakePercent };
  };
  assert.deepEqual(result.opportunities.map(withoutPolicyStake), expected);
  assert.deepEqual(result.ranked.map(withoutPolicyStake), pickCanonicalBetRecommendation({ valueOpportunities: expected }).ranked);
  assert.equal(result.selected.selection, 'homeWin');
  assert.equal(result.selected.suggestedStakePercent, 1);
});

test('quarter stakes keep their existing payout EV but cannot acquire an invented binary confidence; supported alternatives remain eligible', () => {
  const quarter = quote('ahcp_-0.25', 'home', 2, { market: 'asian_handicap', line: -.25 });
  const opposite = quote('ahcp_away_0.25', 'away', 2, { market: 'asian_handicap', line: .25 });
  const frozen = JSON.stringify(matrix);
  const payout = quoteForecast(matrix, quarter, scoreMatrixMarkets(matrix));
  assert.ok(payout.activeStake < 1);
  const result = buildChallengerRecommendation({ decision: challenger(), quotes: [...quotes(), quarter, opposite],
    observedAt: at, allowedMarkets: ['1x2', 'asian_handicap'] });
  assert.equal(result.exclusions.non_binary_payout_not_supported_by_canonical_engine, 2);
  assert.equal(result.selected.selection, 'homeWin');
  assert.ok(result.opportunities.every((value) => value.selection !== quarter.selection));
  assert.equal(JSON.stringify(matrix), frozen);
});

test('market companions never cross bookmakers, lines or incompatible challenger identities', () => {
  const mixed = quotes(); mixed[1] = { ...mixed[1], bookmaker: 'Other Book' };
  const result = buildChallengerRecommendation({ decision: challenger(), quotes: mixed, observedAt: at, allowedMarkets: ['1x2'] });
  assert.equal(result.selected, null); assert.equal(result.exclusions.complete_bookmaker_market_required, 3);
  for (const bad of [challenger({ validated: false }), challenger({ modelVersion: 'C-other' }),
    challenger({ calibrationPipelineHash: '0'.repeat(64) }), challenger({ probabilityConfigurationHash: '0'.repeat(64) }),
    challenger({ calibrationAvailableAt: '2026-11-01T00:00:00Z' }), challenger({ prospectiveMatrix: [[NaN]] }),
    challenger({ probabilityStages: { decision: { homeWin: .99 } } })]) {
    const reason = challengerTechnicalReason(bad, at);
    assert.ok(reason);
    const refused = buildChallengerRecommendation({ decision: bad, quotes: quotes(), observedAt: at, allowedMarkets: ['1x2'] });
    assert.equal(refused.selected, null); assert.equal(refused.exclusions[reason], 1);
  }
});

test('runtime preserves each model advice and stake with independent quote snapshots and origin lineage', async () => {
  const f = fixture(); f.runtime.beginCohort('real-run');
  const result = await f.runtime.prepare(f.job);
  assert.equal(f.calls.prepare, 1); assert.equal(f.calls.odds, 0); assert.deepEqual(f.calls.cohort, ['real-run']);
  assert.equal(f.calls.predict.length, 1);
  assert.equal(f.calls.predict[0].settings.recordAudit, false);
  assert.deepEqual(f.calls.predict[0].settings.sharedOdds.odds, { homeWin: 2, draw: 4, awayWin: 4 });
  assert.equal(result.originInputId, f.job.originInputId);
  assert.equal(result.inputSnapshot.match.matchId, f.job.matchId);
  assert.equal(result.inputSnapshot.forecasts.A, f.packet);
  assert.equal(result.inputSnapshot.forecasts.C.decision, f.prepared.decisions[1]);
  assert.deepEqual(result.decisions.map((value) => [value.family, value.action, value.originDecisionId]),
    [['A', 'BET', 'origin-A'], ['C', 'BET', 'origin-C']]);
  assert.equal(result.decisions[0].modelVersion, f.packet.model.version);
  assert.equal(result.decisions[0].suggestedStakePercent, 2.34); assert.equal(result.decisions[1].suggestedStakePercent, 1);
  assert.equal(result.inputSnapshot.forecasts.C.recommendation.selected.suggestedStakePercent, result.decisions[1].suggestedStakePercent);
  assert.ok(Number.isFinite(result.inputSnapshot.forecasts.C.recommendation.selected.engineSuggestedStakePercent));
  assert.equal(result.decisions[0].ev, .2); assert.equal(result.decisions[1].ev, .2);
  assert.equal(result.decisions[0].probability, .6); assert.equal(result.decisions[1].probability, .6);
  assert.equal(result.inputSnapshot.forecasts.A.asOf, at); assert.equal(result.inputSnapshot.forecasts.C.decision.forecastAt, at);
  assert.ok(Date.parse(result.inputSnapshot.observedAt) > Date.parse(at));
  assert.equal(f.calls.registered.length, 1); assert.equal(f.calls.registered[0].family, 'A');
  assert.deepEqual(f.calls.registered[0].artifact, result.inputSnapshot.modelDescriptorA);
  assert.equal('stateHash' in f.calls.registered[0].artifact, false);
  assert.ok(f.calls.marketWrites.every((value) => value.family === 'A' && value.state === 'EXPERIMENTAL'));
  assert.equal(result.decisions[0].probabilityConfigurationHash, researchHash(result.decisions[0].probabilityConfiguration));
});

test('technical C failure and zero independent residuals cannot silently veto exact app A; API failures do not retry', async () => {
  const f = fixture({ challenger: challenger({ validated: false }) });
  const result = await f.runtime.prepare(f.job);
  assert.equal(result.decisions[0].action, 'BET'); assert.equal(result.decisions[1].action, 'ABSTAIN');
  assert.equal(result.decisions[1].reason, 'challenger_technical_validation_failed');
  const unavailable = fixture({ prepareFailure: Error('private-history-failure') });
  const recovered = await unavailable.runtime.prepare(unavailable.job);
  assert.equal(unavailable.calls.odds, 0); assert.equal(unavailable.calls.appOdds, 1); assert.equal(recovered.decisions[0].action, 'BET');
  assert.equal(recovered.decisions[1].reason, 'research_forecast_unavailable');
  assert.doesNotMatch(JSON.stringify(recovered), /private-history/);
  const blocked = fixture({ prepareFailure: Object.assign(Error('private-request'), { code: 'odds_credit_budget_exhausted' }) });
  const independent = await blocked.runtime.prepare(blocked.job);
  assert.equal(independent.decisions[0].action, 'BET');
  assert.equal(independent.decisions[1].reason, 'odds_credit_budget_exhausted');
  assert.equal(blocked.calls.odds, 0); assert.equal(blocked.calls.predict.length, 1);
});

test('an unknown C fixture with unchanged kickoff is unavailable C evidence and preserves the exact independent A packet', async () => {
  const unknown = fixture(), thrown = fixture({ prepareFailure: Error('private C preparation failure') });
  unknown.prepared.status = 'unknown';
  unknown.prepared.inputSnapshot.untrustedMarker = 'discarded-c-only-payload';
  const before = JSON.stringify(unknown.packet); Object.freeze(unknown.packet);
  const actual = await unknown.runtime.prepare(unknown.job), expected = await thrown.runtime.prepare(thrown.job);
  assert.equal(actual.inputSnapshot.forecasts.A, unknown.packet);
  assert.equal(JSON.stringify(unknown.packet), before);
  assert.deepEqual(actual, expected);
  assert.deepEqual(unknown.calls.predict, thrown.calls.predict);
  assert.equal(actual.decisions[0].action, 'BET'); assert.equal(actual.decisions[1].action, 'ABSTAIN');
  assert.equal(actual.decisions[1].reason, 'research_forecast_unavailable');
  assert.deepEqual(actual.inputSnapshot.quoteSnapshots.C, []);
  assert.equal(actual.inputSnapshot.forecasts.C.decision, null);
  assert.doesNotMatch(JSON.stringify(actual), /discarded-c-only-payload/);
});

test('a changed C kickoff or known non-upcoming fixture still fails closed before A prediction', async () => {
  for (const [status, changedKickoff] of [['unknown', true], ['upcoming', true], ['started', false],
    ['finished', false], ['postponed', false], ['cancelled', false]]) {
    const f = fixture(); f.prepared.status = status;
    if (changedKickoff) f.prepared.kickoffAt = '2026-10-30T20:00:00Z';
    await assert.rejects(f.runtime.prepare(f.job), /recommendation_fixture_changed/);
    assert.equal(f.calls.predict.length, 0); assert.equal(f.calls.appOdds, 0);
  }
});

test('the actual recommendation preparer pins the current C release and keeps app A available when only a newer candidate exists', async () => {
  const f = fixture(); const exactReads = [], registry = [{ family: 'C', version: 'C-weekly-next' }];
  f.db.getMatches = async () => Array.from({ length: 45 }, (_, index) => ({ ...f.row, match_id: `history-${index}`,
    date: new Date(Date.parse(at) - (index + 2) * 86400000).toISOString(), home_goals: index % 3, away_goals: index % 2,
    home_xg: 1.4, away_xg: 1.1 }));
  Object.assign(f.db.research, {
    getModelByVersion: async (family, version) => {
      exactReads.push({ family, version }); return registry.find((model) => model.family === family && model.version === version) ?? null;
    },
    getModels: async () => assert.fail('Pinned preparation must not list weekly candidate artifacts'),
    getChampion: async () => assert.fail('Pinned preparation must not follow the champion'),
    getLatestBenchmark: async () => null, listProspectiveCalibrationSamples: async () => [],
  });
  const runtime = new ResearchRecommendationRuntime(f.db, { clock: f.clock, predictionService: f.predictionService, odds: f.odds, appOdds: f.appOdds });
  const result = await runtime.prepare(f.job);
  assert.deepEqual(exactReads, [{ family: 'C', version: RECOMMENDATION_MODEL_C }]);
  assert.equal(result.decisions[0].action, 'BET'); assert.equal(result.decisions[0].modelVersion, f.packet.model.version);
  assert.equal(result.decisions[1].action, 'ABSTAIN'); assert.equal(result.decisions[1].reason, 'challenger_technical_validation_failed');
});

test('app NO_BET and app technical error remain distinct, without forcing a replacement app pick', async () => {
  for (const options of [{ selected: null }, { predictionFailure: true }]) {
    const f = fixture(options); const result = await f.runtime.prepare(f.job);
    assert.equal(result.decisions[0].action, 'ABSTAIN');
    assert.equal(result.decisions[0].reason, options.predictionFailure ? 'app_prediction_unavailable' : 'app_no_recommendation');
    assert.equal(result.decisions[1].action, 'BET');
    const check = f.calls.modelChecks.find((run) => run.summary.source === 'PredictionService');
    assert.ok(check); assert.equal(check.schedulerName, 'research_model_check');
    assert.equal(check.success, !options.predictionFailure);
    assert.equal(check.summary.modelVersion, options.predictionFailure ? 'APP-A-unavailable' : f.packet.model.version);
    if (options.predictionFailure) assert.equal(check.summary.errorCode, 'app_prediction_unavailable');
    else assert.equal(check.summary.errorCode, undefined);
    assert.doesNotMatch(JSON.stringify(check), /private-url/);
  }
});

test('actual app A model monitoring identifies preview context and real positive checks independently of diagnostic A80', async () => {
  const f = fixture(); f.job.preview = true;
  await f.runtime.prepare(f.job);
  assert.equal(f.calls.modelChecks.length, 1);
  const check = f.calls.modelChecks[0];
  assert.equal(check.success, true); assert.equal(check.summary.executionContext, 'recommendations-preview');
  assert.equal(check.summary.source, 'PredictionService'); assert.equal(check.summary.modelVersion, f.packet.model.version);
  assert.equal(check.summary.jobId, f.job.id); assert.equal(check.startedAt, at);
  assert.ok(Object.values(check.summary.checks).every(Boolean));
});

test('malformed app packet provenance or nonfinite probabilities produce a failed actual-A check without blocking C', async () => {
  for (const corrupt of [(packet) => { packet.odds.source = 'model_completion'; },
    (packet) => { packet.odds.bookmakerBySelection.homeWin = 'Different Book'; },
    (packet) => { packet.selected.selection = 'homewin'; packet.odds.bookmakerBySelection.homewin = 'Real Book'; },
    (packet) => { packet.probabilities.raw.homeWin = NaN; },
    (packet) => { packet.policyVersion = 'unexpected-policy'; }]) {
    const f = fixture(); corrupt(f.packet);
    const result = await f.runtime.prepare(f.job);
    assert.equal(result.decisions[0].action, 'ABSTAIN'); assert.equal(result.decisions[1].action, 'BET');
    assert.equal(f.calls.registered.length, 0);
    assert.equal(f.calls.modelChecks[0].success, false);
    assert.equal(f.calls.modelChecks[0].summary.errorCode, 'invalid_app_recommendation_packet');
  }
});

test('app A quarter-line recommendation retains its original stake while C explicitly excludes that unsupported confidence path', async () => {
  const quarter = quote('ahcp_-0.25', 'home', 2, { market: 'asian_handicap', line: -.25 });
  const opposite = quote('ahcp_away_0.25', 'away', 2, { market: 'asian_handicap', line: .25 });
  const f = fixture({ quotes: [...quotes(), quarter, opposite], selected: opportunity({ selection: quarter.selection, marketCategory: 'handicap' }) });
  const result = await f.runtime.prepare(f.job);
  assert.equal(result.decisions[0].action, 'BET'); assert.equal(result.decisions[0].selection, quarter.selection);
  assert.equal(result.decisions[0].suggestedStakePercent, f.packet.selected.suggestedStakePercent);
  assert.equal(result.inputSnapshot.forecasts.A.selected, f.packet.selected);
  assert.equal(result.inputSnapshot.forecasts.C.recommendation.exclusions.non_binary_payout_not_supported_by_canonical_engine, 2);
  assert.equal(result.decisions[1].selection, 'homeWin');
});

test('a long app calculation cannot retimestamp old quotes or bypass the final kickoff check', async () => {
  const expired = fixture({ advanceDuringPrediction: 301000 });
  const result = await expired.runtime.prepare(expired.job);
  assert.ok(result.decisions.every((value) => value.action === 'ABSTAIN'));
  assert.equal(result.inputSnapshot.forecasts.A.asOf, at);
  assert.equal(result.inputSnapshot.forecasts.C.decision.forecastAt, at);
  assert.equal(result.inputSnapshot.quotes[0].capturedAt, at);
  const afterKickoff = fixture({ advanceDuringPrediction: 10 * 3600000 });
  await assert.rejects(afterKickoff.runtime.prepare(afterKickoff.job), /fixture_not_eligible/);
});

test('pre-kickoff/window and quote truth guards stop synthetic, stale or unavailable execution', async () => {
  const started = fixture(); started.setTime(started.row.date);
  await assert.rejects(started.runtime.prepare(started.job), /fixture_not_eligible/);
  assert.equal(started.calls.prepare, 0); assert.equal(started.calls.predict.length, 0);
  for (const patch of [{ source: 'model_completion' }, { priceType: 'closing' }, { updatedAt: '2026-10-30T09:54:00Z' }]) {
    const f = fixture({ quotes: quotes().map((value) => ({ ...value, ...patch })) });
    const result = await f.runtime.prepare(f.job);
    assert.equal(f.calls.predict.length, 0); assert.ok(result.decisions.every((value) => value.action === 'ABSTAIN'));
    assert.equal(result.decisions[0].reason, 'real_fresh_quotes_unavailable');
  }
});


test('A keeps its own cards and shots advice and stake outside C goal-only quote universe', async () => {
  for (const [selection, market, category, line] of [
    ['cards_total_over_4.5', 'cards_total', 'yellow_cards', 4.5],
    ['shots_total_over_23.5', 'shots', 'shots', 23.5],
    ['sot_total_under_9.5', 'shots_on_target', 'shots_ot', 9.5],
    ['btts', 'btts', 'goal_btts', undefined],
  ]) {
    const appQuote = quote(selection, selection.includes('under') ? 'under' : selection === 'btts' ? 'yes' : 'over', 2,
      { market, ...(line === undefined ? {} : { line }) });
    const selected = opportunity({ selection, marketCategory: category, suggestedStakePercent: 1.87 });
    const f = fixture({ appQuotes: [...quotes(), appQuote], selected });
    const result = await f.runtime.prepare(f.job);
    assert.equal(result.decisions[0].action, 'BET', selection);
    assert.equal(result.decisions[0].selection, selection);
    assert.equal(result.decisions[0].suggestedStakePercent, 1.87);
    assert.equal(result.inputSnapshot.forecasts.A.selected, selected);
    assert.equal(f.calls.predict[0].settings.sharedOdds.odds[selection], 2);
    assert.ok(!result.inputSnapshot.quoteSnapshots.C.some((value) => value.selection === selection));
    assert.equal(result.decisions[1].selection, 'homeWin');
    assert.equal(result.decisions[1].suggestedStakePercent, 1);
    assert.ok(f.calls.marketWrites.some((value) => value.family === 'A' && value.market === market));
  }
});

test('A odds failure does not block the independent C engine or trigger a replacement A pick', async () => {
  const f = fixture({ appOddsFailure: Object.assign(Error('private provider URL'), { code: 'odds_cache_only' }) });
  const result = await f.runtime.prepare(f.job);
  assert.equal(result.decisions[0].action, 'ABSTAIN');
  assert.equal(result.decisions[0].reason, 'odds_cache_only');
  assert.equal(result.decisions[1].action, 'BET');
  assert.equal(f.calls.predict.length, 0);
  assert.doesNotMatch(JSON.stringify(result), /private provider/);
});

test('C refuses app statistical markets even if accidentally supplied in its quote sheet and registry', () => {
  const stat = quote('cards_total_over_4.5', 'over', 2, { market: 'cards_total', line: 4.5 });
  const result = buildChallengerRecommendation({ decision: challenger(), quotes: [...quotes(), stat], observedAt: at,
    allowedMarkets: ['1x2', 'cards_total'] });
  assert.equal(result.selected.selection, 'homeWin');
  assert.ok(!result.opportunities.some((value) => value.selection === stat.selection));
  assert.equal(result.exclusions.unsupported_quote_settlement, 1);
});

test('the canonical binary selector remains the default; the payout-aware selector requires an explicit opt-in', () => {
  const input = { decision: challenger(), quotes: quotes(), observedAt: at, allowedMarkets: ['1x2'] };
  const previous = buildChallengerRecommendation(input);
  assert.deepEqual(buildChallengerRecommendation({ ...input, selectionPolicy: 'legacy-c906' }), previous);
  assert.equal(previous.policyVersion, CANONICAL_RECOMMENDATION_POLICY);
  assert.equal('abstentionReason' in previous, false);
  const independent = buildChallengerRecommendation({ ...input, selectionPolicy: 'payout-aware-v1' });
  assert.equal(independent.policyVersion, 'challenger-payout-selection-v1');
  assert.equal(independent.selected.selection, 'homeWin');
  assert.equal(independent.selected.confidence, null);
  assert.equal(independent.selected.suggestedStakePercent, 1);
  assert.equal(independent.selected.quality.parameterUncertainty, null);
  assert.equal(independent.selected.quality.prospectiveResidualSamples, null);
  assert.equal(independent.abstentionReason, null);
});

test('the opt-in C policy evaluates quarter payouts without the legacy non-binary exclusion or an invented confidence', () => {
  const quarter = quote('ahcp_-0.25', 'home', 2, { market: 'asian_handicap', line: -.25 });
  const opposite = quote('ahcp_away_0.25', 'away', 2, { market: 'asian_handicap', line: .25 });
  const input = { decision: challenger({ prudentialSamplesAvailable: 17 }), quotes: [...quotes(), quarter, opposite],
    observedAt: at, allowedMarkets: ['1x2', 'asian_handicap'] };
  const legacy = buildChallengerRecommendation(input);
  const result = buildChallengerRecommendation({ ...input, selectionPolicy: 'payout-aware-v1' });
  assert.equal(legacy.exclusions.non_binary_payout_not_supported_by_canonical_engine, 2);
  assert.equal(result.exclusions.non_binary_payout_not_supported_by_canonical_engine, undefined);
  assert.equal(result.selected.selection, quarter.selection);
  assert.ok(Math.abs(result.selected.expectedValue - quoteForecast(matrix, quarter).expectedValue * 100) < 1e-10);
  assert.equal(result.selected.confidence, null);
  assert.equal(result.selected.quality.prospectiveResidualSamples, 17);
  assert.equal(result.selected.quality.calibrationAvailableAt, input.decision.calibrationAvailableAt);
  assert.equal(result.selected.suggestedStakePercent, 1);
});

test('the opt-in C policy preserves the precise technical failure instead of substituting an economic diagnosis', () => {
  const result = buildChallengerRecommendation({ decision: challenger({ validated: false }), quotes: quotes(),
    observedAt: at, allowedMarkets: ['1x2'], selectionPolicy: 'payout-aware-v1' });
  assert.equal(result.selected, null);
  assert.equal(result.abstentionReason, 'challenger_technical_validation_failed');
  assert.deepEqual(result.exclusions, { challenger_technical_validation_failed: 1 });
});

test('an adopted C identity is exact and explicit while the default remains pinned to the current release', () => {
  const adopted = challenger({ modelVersion: 'C-approved-fixture' });
  const expectedIdentity = { modelVersion: adopted.modelVersion, baselineVersion: RECOMMENDATION_BASELINE_C,
    probabilityConfigurationHash: adopted.probabilityConfigurationHash };
  assert.equal(challengerTechnicalReason(adopted, at), 'challenger_model_version_mismatch');
  assert.equal(challengerTechnicalReason(adopted, at, expectedIdentity), null);
  assert.equal(challengerTechnicalReason(adopted, at, { ...expectedIdentity, probabilityConfigurationHash: '0'.repeat(64) }),
    'challenger_configuration_mismatch');
  assert.equal(challengerTechnicalReason(adopted, at, { ...expectedIdentity, baselineVersion: 'A-other' }),
    'challenger_configuration_mismatch');
  const input = { decision: adopted, quotes: quotes(), observedAt: at, allowedMarkets: ['1x2'], selectionPolicy: 'payout-aware-v1' };
  assert.equal(buildChallengerRecommendation(input).selected, null);
  assert.equal(buildChallengerRecommendation({ ...input, expectedIdentity }).selected.selection, 'homeWin');
});

test('the opted-in C builder consumes actual forecast quality and rejects future data while legacy output stays unchanged', () => {
  const observed = { homeHistorySample: 25, awayHistorySample: 31, homeXgCoverage: .8, awayXgCoverage: 1,
    historyAvailableThrough: '2026-10-29T22:00:00Z', modelFitAt: '2026-10-29T12:00:00Z' };
  const decision = challenger({ challengerQuality: observed });
  const input = { decision, quotes: quotes(), observedAt: at, allowedMarkets: ['1x2'] };
  const packet = buildChallengerRecommendation({ ...input, selectionPolicy: 'payout-aware-v1' });
  assert.equal(packet.selected.quality.homeHistorySample, 25);
  assert.equal(packet.selected.quality.awayXgCoverage, 1);
  assert.deepEqual(packet.selected.quality.dataQualityMissingFields, []);
  const future = { ...decision, challengerQuality: { ...observed, historyAvailableThrough: '2026-10-30T10:00:01Z' } };
  const refused = buildChallengerRecommendation({ ...input, decision: future, selectionPolicy: 'payout-aware-v1' });
  assert.equal(refused.selected, null);
  assert.equal(refused.abstentionReason, 'future_challenger_quality_evidence');
  assert.deepEqual(buildChallengerRecommendation({ ...input, decision: future }), buildChallengerRecommendation(input));
});

test('C data-quality provenance is retained without changing the exact A packet or its execution advice', async () => {
  const { CHALLENGER_DATA_QUALITY_POLICY_HASH } = require('../dist/research/ChallengerDataQuality');
  const evidence = { history: { inputRows: 45, retainedRows: 44, excludedRows: 1, excludedMatchIds: ['understat_22621'] } };
  const legacy = fixture(), clean = fixture({ challenger: challenger({ dataQualityPolicyHash: CHALLENGER_DATA_QUALITY_POLICY_HASH,
    dataQualityBaselineClean: true, dataQualityEvidence: evidence }) });
  const before = JSON.stringify(clean.packet); Object.freeze(clean.packet);
  const oldResult = await legacy.runtime.prepare(legacy.job), newResult = await clean.runtime.prepare(clean.job);
  assert.equal(newResult.inputSnapshot.forecasts.A, clean.packet); assert.equal(JSON.stringify(clean.packet), before);
  assert.deepEqual(newResult.decisions[0], oldResult.decisions[0]);
  assert.deepEqual(clean.calls.predict, legacy.calls.predict);
  assert.equal(newResult.decisions[1].action, 'BET');
  assert.equal(newResult.decisions[1].dataQualityPolicyHash, CHALLENGER_DATA_QUALITY_POLICY_HASH);
  assert.deepEqual(newResult.inputSnapshot.forecasts.C.recommendation.dataQuality,
    { policyHash: CHALLENGER_DATA_QUALITY_POLICY_HASH, baselineClean: true, evidence });
  assert.equal(oldResult.inputSnapshot.forecasts.C.recommendation.dataQuality, undefined);
});

test('incompatible or unclean quality-tagged C fails closed while A retains its original recommendation', async () => {
  const { CHALLENGER_DATA_QUALITY_POLICY_HASH } = require('../dist/research/ChallengerDataQuality');
  for (const [metadata, reason] of [
    [{ dataQualityPolicyHash: '0'.repeat(64), dataQualityBaselineClean: true }, 'challenger_data_quality_policy_mismatch'],
    [{ dataQualityPolicyHash: CHALLENGER_DATA_QUALITY_POLICY_HASH, dataQualityBaselineClean: false }, 'challenger_data_quality_baseline_not_clean'],
  ]) {
    const f = fixture({ challenger: challenger(metadata) }), before = JSON.stringify(f.packet);
    const result = await f.runtime.prepare(f.job);
    assert.equal(result.inputSnapshot.forecasts.A, f.packet); assert.equal(JSON.stringify(f.packet), before);
    assert.equal(result.decisions[0].action, 'BET'); assert.equal(result.decisions[1].action, 'ABSTAIN');
    assert.equal(result.decisions[1].reason, reason); assert.equal(result.inputSnapshot.forecasts.C.recommendation, null);
  }
});

function parityFixture(paperMode = false, executionOptions = {}, Runtime = ResearchRecommendationRuntime) {
  const { CURRENT_CHALLENGER_RELEASE } = require('../dist/research/CurrentChallengerRelease');
  const { buildJointHeadProbabilityConfiguration } = require('../dist/research/JointHeadConfiguration');
  const artifact = require('../current-models/challenger.json');
  const row = require('./fixtures/c-opportunity-guard-2026.json').cases.find(item => item.expected);
  const configuration = buildJointHeadProbabilityConfiguration({ family: 'C', baselineVersion: artifact.baselineVersion,
    pipelineHashV2: artifact.pipelineHashV2, mode: artifact.probabilityCalibrationMode, profile: artifact.calibrationProfilesV2.C },
  artifact.jointHeadIdentity.classifierHash);
  const goalQuotes = row.quotes.map(q => quote(q.selection, q.side, q.odds, { market: q.market, line: q.line, team: q.team }));
  const count = ['over', 'under'].map(side => quote(`cards_total_${side}_4.5`, side, side === 'over' ? 2.5 : 1.8,
    { market: 'cards_total', line: 4.5 }));
  const selected = opportunity({ selection: count[0].selection, marketCategory: 'yellow_cards', bookmakerOdds: 2.5,
    expectedValue: 50, evReason: 'computed', suggestedStakePercent: 2 });
  const f = fixture({ quotes: goalQuotes, appQuotes: [...goalQuotes, ...count], selected, challenger: challenger({
    probabilityConfiguration: configuration.descriptor, probabilityConfigurationHash: configuration.hash,
    prospectiveMatrix: row.matrix, probabilityStages: { raw: scoreMatrixMarkets(row.matrix), decision: scoreMatrixMarkets(row.matrix) },
    opportunityGuard: structuredClone(artifact.opportunityGuard), opportunityGuardQuality: structuredClone(row.quality) }) });
  f.packet.probabilities.decision[selected.selection] = .6;
  const predict = f.predictionService.predict;
  f.predictionService.predict = async (...args) => ({ ...await predict(...args), valueOpportunities: [selected] });
  f.setTime(at);
  const deploymentC = { source: 'fallback', revision: 'current-release-fixture', deployment: { ...CURRENT_CHALLENGER_RELEASE,
    probabilityConfigurationHash: configuration.hash } };
  f.runtime = new Runtime(f.db, { clock: f.clock, researchRuntime: f.researchRuntime,
    predictionService: f.predictionService, appOdds: f.appOdds, deploymentC, paperMode, ...executionOptions });
  f.goalCase = row;
  return f;
}

test('corrected A leaves the production C opportunity-guard packet, decisions, prices and configuration identical', async () => {
  const { ResearchRecommendationRuntime: CorrectedRuntime } = require('../dist-model-a/research/ResearchRecommendationRuntime');
  const legacy = parityFixture(false, { dynamicMode: true });
  const corrected = parityFixture(false, { dynamicMode: true }, CorrectedRuntime);
  corrected.packet.model = { ...corrected.packet.model, codeHash: 'f'.repeat(64), version: 'APP-A-abcdef' };
  const before = await legacy.runtime.prepare(legacy.job), after = await corrected.runtime.prepare(corrected.job);
  assert.notDeepEqual(before.inputSnapshot.forecasts.A.model, after.inputSnapshot.forecasts.A.model);
  assert.deepEqual(after.inputSnapshot.forecasts.C, before.inputSnapshot.forecasts.C);
  assert.deepEqual(after.decisions[1], before.decisions[1]);
  assert.deepEqual(after.inputSnapshot.quoteSnapshots.C, before.inputSnapshot.quoteSnapshots.C);
  assert.equal(corrected.calls.predict.length, legacy.calls.predict.length);
});

test('legacy C specialist remains bound to its own model while corrected A fails independently', async t => {
  const { ResearchRecommendationRuntime: CorrectedRuntime } = require('../dist-model-a/research/ResearchRecommendationRuntime');
  const { NightlyAppPredictionService: LegacySpecialist } = require('../dist/research/NightlyAppPredictionService');
  const coverage = require('../dist/research/ChallengerMarketCoverage');
  t.mock.method(coverage, 'usesChallengerTeamMarkets', () => true);
  const cards = ['over', 'under'].map(side => quote(`cards_total_${side}_4.5`, side, 2, { market: 'cards_total', line: 4.5 }));
  const f = fixture({ appQuotes: [...quotes(), ...cards] });
  const deploymentC = f.runtime.deploymentC;
  const expected = await f.runtime.prepare(f.job);
  f.setTime(at);
  const opts = { clock: f.clock, researchRuntime: f.researchRuntime, appOdds: f.appOdds, deploymentC,
    predictionService: { predict: async () => { throw Error('A calibration unavailable'); } } };
  const instance = new CorrectedRuntime(f.db, opts);
  assert.ok(instance.legacySpecialist instanceof LegacySpecialist);
  t.mock.method(instance.legacySpecialist, 'predictWithTuningScope', (_scope, ...args) => f.predictionService.predict(...args));
  const actual = await instance.prepare(f.job);
  assert.equal(actual.decisions[0].action, 'ABSTAIN');
  assert.deepEqual(actual.inputSnapshot.forecasts.C, expected.inputSnapshot.forecasts.C);
  assert.deepEqual(actual.decisions[1], expected.decisions[1]);
  assert.equal(actual.inputSnapshot.forecasts.C.recommendation.probabilityConfiguration.sharedSpecialistModel.version, f.packet.model.version);
});

test('current C excludes statistical markets while preserving the exact independent A specialist recommendation', async () => {
  for (const paper of [false, true]) {
    const f = parityFixture(paper), result = await f.runtime.prepare(f.job);
    const [a, c] = result.decisions;
    assert.equal(a.action, 'BET'); assert.equal(a.market, 'cards_total');
    assert.equal(a.suggestedStakePercent, f.packet.selected.suggestedStakePercent);
    assert.equal(c.action, 'BET'); assert.equal(c.market, 'asian_handicap');
    assert.equal(c.selection, f.goalCase.expected.selection);
    if (paper) assert.equal(c.selections.length, 1);
    assert.equal(c.qualificationEvidence.source, 'C_goal');
    assert.equal(c.probabilityConfigurationHash, researchHash(c.probabilityConfiguration));
    assert.equal(c.probabilityConfiguration.goalConfigurationHash, f.prepared.decisions[1].probabilityConfigurationHash);
    assert.equal(result.inputSnapshot.forecasts.A, f.packet);
    assert.ok(result.inputSnapshot.forecasts.C.recommendation.opportunities.every(op => op.quote.market !== 'cards_total'));
    assert.equal(f.calls.predict.length, paper ? 2 : 1);
  }
});

test('current C still requires its own valid forecast before any goal recommendation', async () => {
  const invalid = parityFixture(); invalid.prepared.decisions[1].validated = false;
  const result = await invalid.runtime.prepare(invalid.job);
  assert.equal(result.decisions[0].action, 'BET'); assert.equal(result.decisions[0].market, 'cards_total');
  assert.equal(result.decisions[1].action, 'ABSTAIN');
  assert.equal(result.decisions[1].reason, 'challenger_technical_validation_failed');
});

test('current C compares complete bookmaker sheets and keeps the archived principal price', async () => {
  for (const paper of [false, true]) for (const sameBook of [false, true]) {
    const f = parityFixture(paper), original = await f.appOdds.load(f.row), selected = f.goalCase.expected;
    const sheets = ['First Book', sameBook ? 'First Book' : 'Second Book'].map((book, i) => {
      const qs = original.quotes.filter(q => q.market !== 'cards_total').map(q => ({ ...q, bookmaker: book,
        odds: q.selection === selected.selection ? q.odds + i * .1 : q.odds }));
      return { quotes: qs, sharedOdds: { odds: Object.fromEntries(qs.map(q => [q.selection, q.odds])),
        bookmakerBySelection: Object.fromEntries(qs.map(q => [q.selection, book])), source: 'odds_api', capturedAt: at } };
    });
    f.appOdds.load = async () => ({ ...original, sheets });
    const result = await f.runtime.prepare(f.job), c = result.decisions[1];
    assert.equal(c.action, 'BET'); assert.equal(c.quote.bookmaker, sameBook ? 'First Book' : 'Second Book');
    assert.equal(c.quote.odds, selected.odds + .1);
    assert.deepEqual(c.quote, result.inputSnapshot.forecasts.C.recommendation.selected.quote);
    if (paper) assert.equal(c.selections.length, 1);
  }
});

test('current C uses its archived principal in dynamic and fixed-confidence execution', async () => {
  for (const mode of ['fundedMode', 'dynamicMode']) {
    const f = parityFixture(false, { [mode]: true }), result = await f.runtime.prepare(f.job), c = result.decisions[1];
    const packet = result.inputSnapshot.forecasts.C.recommendation;
    assert.ok(packet.opportunities.length >= 1);
    assert.equal(c.action, 'BET'); assert.equal(c.selections.length, 1);
    assert.equal(c.selection, packet.selected.selection);
    assert.equal(c.suggestedStakePercent, packet.selected.engineSuggestedStakePercent);
    assert.deepEqual(c.quote, packet.selected.quote);
  }
});

function executionModeFixture(mode, settings = {}) {
  const f = fixture(settings);
  const deploymentC = { source: 'fallback', revision: 'primary-selection-fixture', deployment: {
    modelVersion: RECOMMENDATION_MODEL_C, baselineVersion: RECOMMENDATION_BASELINE_C,
    selectorPolicy: 'canonical-binary-v1', probabilityConfigurationHash: challenger().probabilityConfigurationHash, artifactHash: null,
  } };
  f.runtime = new ResearchRecommendationRuntime(f.db, { clock: f.clock, researchRuntime: f.researchRuntime,
    predictionService: f.predictionService, appOdds: f.appOdds, deploymentC, [mode]: true });
  return f;
}

for (const mode of ['paperMode', 'fundedMode', 'dynamicMode']) {
  test(`${mode}: C executes only the archived principal while A retains all qualified opportunities`, async t => {
    const secondary = opportunity({ selection: 'draw', marketName: 'Pareggio', bookmakerOdds: 4, expectedValue: 10 });
    const principal = opportunity({ expectedValue: 50 });
    t.mock.method(ValueBettingEngine.prototype, 'analyzeMarketsWithVigRemoval', () => [secondary, principal]);
    const f = executionModeFixture(mode), predict = f.predictionService.predict;
    f.predictionService.predict = async (...args) => ({ ...await predict(...args), valueOpportunities: [secondary, principal] });
    const result = await f.runtime.prepare(f.job), [a, c] = result.decisions;
    const packet = result.inputSnapshot.forecasts.C.recommendation;
    assert.equal(packet.opportunities[0].selection, secondary.selection);
    assert.equal(packet.selected.selection, principal.selection);
    assert.equal(c.action, 'BET'); assert.equal(c.selections.length, 1);
    assert.equal(c.selection, packet.selected.selection);
    assert.equal(c.selections[0].selection, packet.selected.selection);
    assert.equal(c.suggestedStakePercent, packet.selected.engineSuggestedStakePercent);
    assert.deepEqual(a.selections.map(item => item.selection).sort(), ['draw', 'homeWin']);
  });
}

test('C never promotes a secondary opportunity when the principal has an invalid dynamic stake', async t => {
  const secondary = opportunity({ selection: 'draw', marketName: 'Pareggio', bookmakerOdds: 4, expectedValue: 10 });
  for (const suggestedStakePercent of [undefined, 0, NaN, 1.531, 5.01]) {
    const principal = opportunity({ expectedValue: 50, suggestedStakePercent });
    t.mock.method(ValueBettingEngine.prototype, 'analyzeMarketsWithVigRemoval', () => [secondary, principal]);
    const f = executionModeFixture('dynamicMode'), result = await f.runtime.prepare(f.job), c = result.decisions[1];
    assert.equal(result.inputSnapshot.forecasts.C.recommendation.selected.selection, 'homeWin');
    assert.equal(c.action, 'ABSTAIN'); assert.equal(c.reason, 'dynamic_stake_unavailable');
    assert.equal(c.selections, undefined);
    t.mock.restoreAll();
  }
});

test('dynamic preparation passes a worthwhile Low to the archive even if its stake percentage cannot be placed', async t => {
  const principal = opportunity({ confidence: 'LOW', expectedValue: 50, suggestedStakePercent: 1.531 });
  const secondary = opportunity({ selection: 'draw', marketName: 'Pareggio', bookmakerOdds: 4, confidence: 'LOW', expectedValue: 10 });
  t.mock.method(ValueBettingEngine.prototype, 'analyzeMarketsWithVigRemoval', () => [secondary, principal]);
  const f = executionModeFixture('dynamicMode', { selected: principal }), predict = f.predictionService.predict;
  f.predictionService.predict = async (...args) => ({ ...await predict(...args), valueOpportunities: [principal] });
  const { decisions, inputSnapshot } = await f.runtime.prepare(f.job);
  assert.equal(inputSnapshot.forecasts.C.recommendation.selected.selection, 'homeWin');
  for (const decision of decisions) {
    assert.deepEqual(decision.selections.map(({ selection, confidence }) => [selection, confidence]), [['homeWin', 'LOW']]);
  }
});

test('C never promotes a secondary opportunity when the archived principal quote mismatches', async t => {
  const secondary = opportunity({ selection: 'draw', marketName: 'Pareggio', bookmakerOdds: 4, expectedValue: 10 });
  const principal = opportunity({ expectedValue: 50, bookmakerOdds: 3 });
  t.mock.method(ValueBettingEngine.prototype, 'analyzeMarketsWithVigRemoval', () => [secondary, principal]);
  const f = executionModeFixture('dynamicMode'), result = await f.runtime.prepare(f.job), c = result.decisions[1];
  assert.equal(result.inputSnapshot.forecasts.C.recommendation.selected.selection, 'homeWin');
  assert.equal(c.action, 'ABSTAIN'); assert.equal(c.selections, undefined);
});

test('C abstains when its principal quote expires during preparation even if the secondary quote remains fresh', async t => {
  const secondary = opportunity({ selection: 'draw', marketName: 'Pareggio', bookmakerOdds: 4, expectedValue: 10 });
  t.mock.method(ValueBettingEngine.prototype, 'analyzeMarketsWithVigRemoval', () => [secondary, opportunity({ expectedValue: 50 })]);
  const sheet = quotes(); sheet[0].updatedAt = new Date(Date.parse(at) - 299995).toISOString();
  const f = executionModeFixture('dynamicMode', { quotes: sheet }), result = await f.runtime.prepare(f.job), c = result.decisions[1];
  assert.equal(result.inputSnapshot.forecasts.C.recommendation.selected.selection, 'homeWin');
  assert.equal(c.action, 'ABSTAIN'); assert.equal(c.reason, 'real_fresh_quotes_unavailable');
  assert.equal(c.selections, undefined);
});

test('the opportunity-guard deployment never performs extra A specialist predictions', async t => {
  const coverage = require('../dist/research/ChallengerMarketCoverage');
  const { C_OPPORTUNITY_GUARD_POLICY } = require('../dist/research/COpportunityGuardRecommendation');
  const guardFixture = require('./fixtures/c-opportunity-guard-2026.json');
  t.mock.method(coverage, 'usesChallengerTeamMarkets', () => true);
  const cards = ['over', 'under'].map(side => quote(`cards_total_${side}_4.5`, side, 2,
    { market: 'cards_total', line: 4.5 }));
  const f = fixture({ appQuotes: [...quotes(), ...cards] }), predict = f.predictionService.predict;
  f.predictionService.predict = async (...args) => ({ ...await predict(...args), valueOpportunities: [opportunity()] });
  f.prepared.decisions[1].opportunityGuard = structuredClone(guardFixture.guard);
  f.prepared.decisions[1].opportunityGuardQuality = structuredClone(guardFixture.cases[0].quality);
  const deploymentC = { source: 'fallback', revision: 'guard-invariance-fixture', deployment: {
    modelVersion: RECOMMENDATION_MODEL_C, baselineVersion: RECOMMENDATION_BASELINE_C,
    selectorPolicy: C_OPPORTUNITY_GUARD_POLICY, probabilityConfigurationHash: challenger().probabilityConfigurationHash, artifactHash: null } };
  const runtime = new ResearchRecommendationRuntime(f.db, { clock: f.clock, researchRuntime: f.researchRuntime,
    predictionService: f.predictionService, appOdds: f.appOdds, deploymentC, dynamicMode: true });
  const result = await runtime.prepare(f.job);
  assert.equal(f.calls.predict.length, 2, 'only the original A packet and A paper sheet prediction run');
  assert.equal(result.inputSnapshot.forecasts.A, f.packet);
  assert.equal(result.decisions[0].selection, f.packet.selected.selection);
  assert.equal(result.decisions[0].suggestedStakePercent, f.packet.selected.suggestedStakePercent);
});

test('the real app predictor keeps one tuning identity across the price sheets of a fixture', async () => {
  const { NightlyAppPredictionService } = require('../dist/research/NightlyAppPredictionService');
  const { DixonColesModel } = require('../dist/models/core/DixonColesModel');
  const f = fixture();
  f.row.home_team_id = 'home'; f.row.away_team_id = 'away'; f.row.competition = 'Test League';
  const params = new DixonColesModel().getParams();
  params.attackParams = { home: .4, away: -.4 }; params.defenceParams = { home: 0, away: 0 };
  Object.assign(f.db, {
    getLatestModelParams: async () => ({ params }),
    getTeamsByIds: async ids => ids.map(team_id => ({ team_id, name: team_id, competition: 'Test League' })),
    getTeamHistoricalCoverageBatch: async () => ({}), getTeamScheduleInsightsBatch: async () => ({}),
    appendPredictions: async () => assert.fail('Nightly must not write app audit'),
  });
  const predictor = new NightlyAppPredictionService(f.db, { getMatchDetails: async () => assert.fail('Unexpected provider request') });
  let tuningLoads = 0;
  predictor.loadAdaptiveTuningProfile = async () => {
    tuningLoads++;
    return { ...predictor.buildEmptyAdaptiveTuningProfile(), generatedAt: at };
  };
  predictor.getCalibrationProfile = async () => ({ calibrationPoints: [{ x: 0, y: 0 }, { x: 1, y: 1 }],
    nObservations: 0, byFamily: {}, learnedBlendWeights: {} });
  const makeSheet = (name, prices) => {
    const quotes = ['homeWin', 'draw', 'awayWin'].map((selection, i) =>
      quote(selection, ['home', 'draw', 'away'][i], prices[i], { bookmaker: name, timestampEvidence: 'provider_update' }));
    return { quotes, sharedOdds: { odds: Object.fromEntries(quotes.map(q => [q.selection, q.odds])),
      bookmakerBySelection: Object.fromEntries(quotes.map(q => [q.selection, q.bookmaker])),
      source: 'odds_api', capturedAt: at } };
  };
  const first = makeSheet('First book', [3.6, 3.9, 2.1]);
  const second = makeSheet('Second book', [3.5, 3.8, 2.15]);
  let loads = 0;
  const appOdds = { load: async () => { loads++;
    return { ...first, metadata: {}, sheets: [first, second] };
  }, getQuotaStatus: () => null };
  const runtimeOptions = { clock: f.clock, researchRuntime: f.researchRuntime, predictionService: predictor, appOdds, paperMode: true };
  let inferenceCalls = 0;
  const originalPredict = predictor.predict.bind(predictor);
  predictor.predict = (...args) => { inferenceCalls++; return originalPredict(...args); };
  const runtime = new ResearchRecommendationRuntime(f.db, { ...runtimeOptions, captureNightlyAStages: false });
  const result = await runtime.prepare(f.job);
  assert.equal(tuningLoads, 1);
  assert.equal(loads, 1);
  assert.equal(result.inputSnapshot.forecasts.A.model.source, 'PredictionService');
  assert.equal(f.calls.modelChecks.find(run => run.summary.source === 'PredictionService').success, true);
  assert.equal(result.inputSnapshot.metadata.nightlyAStages, undefined);
  const baselineCalls = inferenceCalls;
  f.setTime(at);
  const instrumented = new ResearchRecommendationRuntime(f.db, { ...runtimeOptions, captureNightlyAStages: true });
  const observed = await instrumented.prepare(f.job);
  assert.equal(tuningLoads, 2, 'a different preparation gets a fresh scope');
  assert.equal(loads, 2, 'one existing odds load in each preparation');
  assert.equal(inferenceCalls - baselineCalls, baselineCalls, 'capture adds no model pass');
  assert.deepEqual(observed.decisions, result.decisions, 'A and C decisions keep their original values');
  const withoutInvocationHash = ({ model: { stateHash: _stateHash, ...identity }, ...packet }) => ({ ...packet, model: identity });
  assert.deepEqual(withoutInvocationHash(observed.inputSnapshot.forecasts.A), withoutInvocationHash(result.inputSnapshot.forecasts.A));
  assert.deepEqual(observed.inputSnapshot.forecasts.C, result.inputSnapshot.forecasts.C);
  const envelope = observed.inputSnapshot.metadata.nightlyAStages;
  const { gunzipSync } = require('node:zlib');
  const { createHash } = require('node:crypto');
  const payload = gunzipSync(Buffer.from(envelope.payload, 'base64'));
  assert.equal(envelope.schemaVersion, 'nightly-a-stages-envelope-v1');
  assert.equal(envelope.codec, 'gzip+base64');
  assert.equal(envelope.byteLength, payload.length);
  assert.equal(envelope.payloadSha256, createHash('sha256').update(payload).digest('hex'));
  const evidence = JSON.parse(payload);
  assert.equal(evidence.family, 'A');
  assert.equal(evidence.inputAvailableThrough, null);
  assert.equal(evidence.coverage.captureFailures, 0);
  assert.equal(evidence.boards.length, 3);
  assert.deepEqual(evidence.boards[0].model, observed.inputSnapshot.forecasts.A.model, 'observation binds the exact invocation hash');
  assert.ok(evidence.boards.every(board => board.prefilterBoardObserved && board.quotesSupplied === 3));
  const [book1, book2] = evidence.boards.filter(board => board.kind === 'bookmaker');
  assert.ok(book1.rows.every(row => row.quote.bookmaker === 'First book'));
  assert.ok(book2.rows.every(row => row.quote.bookmaker === 'Second book'));
  assert.notEqual(book1.rows.find(row => row.selection === 'homeWin').probabilities.marketNoVig,
    book2.rows.find(row => row.selection === 'homeWin').probabilities.marketNoVig);
  assert.ok(evidence.boards.some(board => board.rows.some(row => row.stagePath === 'prefilter_board'
    && row.probabilities.calibrated !== null && row.probabilities.decision === null)));
  const quoteRow = book1.rows.find(row => row.selection === 'homeWin');
  assert.equal(quoteRow.quote.odds, 3.6);
  assert.ok(quoteRow.probabilities.marketNoVig > 0);
});
