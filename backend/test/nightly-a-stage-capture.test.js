const test = require('node:test');
const assert = require('node:assert/strict');
const { NightlyAStageCapture } = require('../dist/research/NightlyAStageCapture');
const { ValueBettingEngine } = require('../dist/models/value/ValueBettingEngine');

const AT = '2026-12-05T05:00:00.000Z';
const KICKOFF = '2026-12-05T13:00:00.000Z';
const job = { id: 'job-1', originInputId: 'origin-1', matchId: 'fixture-1', runId: 'nightly-1', kickoffAt: KICKOFF };
const quote = (selection, side, odds, options = {}) => ({ market: '1x2', selection, side, odds, bookmaker: 'One Book',
  source: 'odds_api', priceType: 'prematch', timestampEvidence: 'provider_update', capturedAt: AT, updatedAt: AT, ...options });
const values = (selection, bookmakerOdds, probability) => ({ selection, bookmakerOdds, ourProbability: probability,
  modelProbability: 40, calibratedProbability: 45, blendedProbability: probability, marketProbabilityNoVig: 49.35,
  marketCategory: 'goal_1x2', marketTier: 'CORE', confidence: 'MEDIUM', expectedValue: 3 });

function board(kind, quotes, options = {}) {
  const odds = Object.fromEntries(quotes.map(item => [item.selection, item.odds]));
  const bookmakerBySelection = Object.fromEntries(quotes.map(item => [item.selection, item.bookmaker]));
  const candidateBoard = { groups: new ValueBettingEngine().buildMarketGroups(odds),
    values: [values('homeWin', 2, 45), values('draw', 4, 25)] };
  const sharedOdds = { source: 'odds_api', odds, bookmakerBySelection, capturedAt: AT };
  const result = { matchId: job.matchId, valueOpportunities: [values('homeWin', 2, 51)], canonicalRecommendation: {
    policyVersion: 'match-page-recommendation-v1', asOf: AT,
    model: { source: 'PredictionService', version: 'APP-A-a001', codeHash: '1'.repeat(64), configHash: '2'.repeat(64), stateHash: '3'.repeat(64) },
    selected: null, ranked: [], odds: { source: 'odds_api', bookmakerBySelection, capturedAt: AT },
    probabilities: { raw: { homeWin: .4, draw: .27 }, decision: { homeWin: .51 } },
  } };
  return { kind, sharedOdds, quotes, candidateBoard, result, asOf: AT, inferredAt: AT, ...options };
}

test('complete same-book companions give an exact no-vig reference even without a model probability', () => {
  const collector = new NightlyAStageCapture(job);
  const pass = board('bookmaker', [quote('homeWin', 'home', 2), quote('draw', 'draw', 4), quote('awayWin', 'away', 3.8)]);
  collector.observe(pass);
  collector.observe(pass);
  const snapshot = collector.snapshot(AT, 3, 1, 'provider-event');
  assert.equal(snapshot.inputAvailableThrough, null);
  assert.equal(snapshot.providerEventId, 'provider-event');
  assert.equal(snapshot.coverage.inferencePasses, 2);
  assert.equal(snapshot.boards.length, 1);
  const rows = new Map(snapshot.boards[0].rows.map(row => [row.selection, row]));
  assert.notEqual(rows.get('homeWin').rowId, rows.get('draw').rowId);
  assert.equal(rows.get('homeWin').decisionPath, 'operational_opportunity');
  assert.equal(rows.get('homeWin').probabilities.decision, .51);
  assert.equal(rows.get('draw').stagePath, 'prefilter_board');
  assert.equal(rows.get('draw').probabilities.decision, null);
  assert.equal(rows.get('draw').probabilities.calibrated, .45);
  assert.equal(rows.get('awayWin').stagePath, 'quote_only');
  assert.equal(rows.get('awayWin').probabilities.contextual, null);
  assert.equal(rows.get('awayWin').probabilities.marketNoVig, (1 / 3.8) / (.5 + .25 + 1 / 3.8));
});

test('a complete bookmaker sheet gives an independent no-vig reference when engine groups are missing or conflict', () => {
  const capture = new NightlyAStageCapture(job);
  const pass = board('bookmaker', [quote('homeWin', 'home', 2), quote('draw', 'draw', 4), quote('awayWin', 'away', 3.8)]);
  delete pass.candidateBoard.groups.awayWin;
  pass.candidateBoard.groups.homeWin.companions = [5, 5];
  capture.observe(pass);
  capture.observe({ ...pass, kind: 'aggregate' });
  const [bookmaker, aggregate] = capture.snapshot(AT, 3, 1).boards;
  const [home, away] = ['homeWin', 'awayWin'].map(selection => bookmaker.rows.find(row => row.selection === selection));
  const total = .5 + .25 + 1 / 3.8;
  assert.equal(away.stagePath, 'quote_only');
  assert.equal(away.probabilities.marketNoVig, (1 / 3.8) / total);
  assert.equal(away.marketNoVigObserved, null);
  assert.equal(home.probabilities.marketNoVig, .5 / total);
  assert.equal(home.marketNoVigObserved, .4935);
  assert.equal(aggregate.rows.find(row => row.selection === 'homeWin').probabilities.marketNoVig, null);
  assert.equal(aggregate.rows.find(row => row.selection === 'awayWin').probabilities.marketNoVig, null);
  assert.equal(aggregate.rows.find(row => row.selection === 'draw').probabilities.marketNoVig, .25 / total);
});

test('mixed bookmakers, ambiguous prices and unbound decision probabilities never provide false stage evidence', () => {
  const capture = new NightlyAStageCapture(job);
  const pass = board('aggregate', [quote('homeWin', 'home', 2), quote('draw', 'draw', 4, { bookmaker: 'Other Book' }),
    quote('awayWin', 'away', 3.8), quote('awayWin', 'away', 3.8, { updatedAt: '2026-12-05T04:59:35.000Z' })]);
  pass.result.canonicalRecommendation.probabilities.decision.homeWin = .5;
  capture.observe(pass);
  const [recorded] = capture.snapshot(AT, 4, 0).boards;
  assert.equal(recorded.quotesSupplied, 2);
  assert.equal(recorded.unmatchedQuoteCount, 2);
  assert.ok(recorded.rows.every(row => row.probabilities.marketNoVig === null && row.probabilities.decision === null));
  assert.ok(recorded.rows.every(row => row.marketNoVigObserved === .4935));
  assert.equal(recorded.rows.find(row => row.selection === 'homeWin').quote.bookmaker, 'One Book');
  assert.equal(recorded.rows.find(row => row.selection === 'draw').quote.bookmaker, 'Other Book');
});

test('observer identity failures are counted without throwing into Nightly', () => {
  const capture = new NightlyAStageCapture(job);
  const pass = board('bookmaker', [quote('homeWin', 'home', 2)]);
  pass.result.matchId = 'different-fixture';
  assert.doesNotThrow(() => capture.observe(pass));
  const snapshot = capture.snapshot(AT, 1, 1);
  assert.equal(snapshot.coverage.captureFailures, 1);
  assert.deepEqual(snapshot.boards, []);
});

test('a serialization failure leaves bounded coverage evidence instead of blocking the execution input', () => {
  const capture = new NightlyAStageCapture(job);
  const pass = board('bookmaker', [quote('homeWin', 'home', 2)]);
  const unusableWarnings = [];
  unusableWarnings.push(unusableWarnings);
  pass.result.valueOpportunities[0].dataWarnings = unusableWarnings;
  capture.observe(pass);
  const result = capture.envelope(AT, 1, 1);
  assert.equal(result.schemaVersion, 'nightly-a-stages-v1');
  assert.equal(result.coverage.omission, 'capture_serialization_failed');
  assert.equal(result.coverage.omittedBoards, 1);
  assert.deepEqual(result.boards, []);
  assert.doesNotThrow(() => JSON.stringify(result));
});
