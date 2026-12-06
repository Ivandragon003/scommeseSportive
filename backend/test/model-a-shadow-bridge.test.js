'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { extractCorrectedSporting, validateBlendEvidence } = require('../scripts/model-a-shadow-bridge/capture');
const { hashCanonical } = require('../scripts/model-a-shadow-dedup');

function capturedFixture() {
  const forecastAt = '2026-12-01T10:00:00.000Z';
  const model = { source: 'PredictionService', version: 'APP-A-abc', codeHash: 'a'.repeat(64),
    configHash: 'b'.repeat(64), stateHash: 'c'.repeat(64) };
  const rawProbabilities = { homeWin: .41, draw: .27, awayWin: .32, btts: .51, bttsNo: .49 };
  for (const [line, p] of [['05', .9], ['15', .72], ['25', .51], ['35', .29], ['45', .18]]) {
    rawProbabilities[`over${line}`] = p;
    rawProbabilities[`under${line}`] = 1 - p;
  }
  const matchId = 'match-1';
  const rawWithProps = { ...rawProbabilities, 'player_goals_example': .16 };
  const calibrationProfile = { calibrationPoints: [{ x: 0, y: 0 }, { x: 1, y: 1 }], nObservations: 120,
    byFamily: {}, learnedBlendWeights: { goal_1x2: { modelWeight: .71191, sampleSize: 95 } } };
  const correctedSporting = { schema: 'a-observed-corrected-sporting-v1', model: { ...model }, matchId, forecastAt,
    rawProbabilities, shotMeans: { home: 13.123, away: 9.842 }, calibrationProfile,
    calibratedProbabilities: { ...rawWithProps, over25: .503 },
    targetTeams: { homeTeamId: 'H', awayTeamId: 'A' },
    parameterUse: { producerId: 'PredictionService.fitModelForCompetition.raw-v1',
      parameterRecordSha256: 'd'.repeat(64), homeAdvantageEncoding: 'raw', rawOrStored: .5, effectiveLoaded: .25, appliedScale: .5 } };
  const board = { kind: 'aggregate', asOf: forecastAt, model, correctedSporting };
  const packet = { family: 'A', matchId, boards: [board] };
  const snapshot = { match: { matchId }, forecasts: { A: { model, asOf: forecastAt, probabilities: { raw: rawWithProps } } } };
  return { snapshot, packet, board, correctedSporting };
}

test('exports corrected fixture stages only from matching native capture and hashes full precision', () => {
  const { snapshot, packet, board, correctedSporting } = capturedFixture();
  correctedSporting.unrelatedPayload = 'ignored';
  correctedSporting.targetTeams.unrelatedPayload = 'ignored';
  const result = extractCorrectedSporting(snapshot, packet, board);
  assert.equal(result.rawProbabilitySha256, hashCanonical(correctedSporting.rawProbabilities));
  assert.equal(result.calibrationProfileSha256, hashCanonical(correctedSporting.calibrationProfile));
  assert.equal(result.calibratedProbabilitySha256, hashCanonical(correctedSporting.calibratedProbabilities));
  assert.notStrictEqual(result.rawProbabilities, correctedSporting.rawProbabilities);
  assert.deepEqual(result.targetTeams, { homeTeamId: 'H', awayTeamId: 'A' });
  assert.equal(result.unrelatedPayload, undefined);
  delete board.correctedSporting;
  assert.equal(extractCorrectedSporting(snapshot, packet, board), null);
});

test('distinguishes marked raw and attested effective fits and rejects a second scale', () => {
  const { snapshot, packet, board, correctedSporting } = capturedFixture();
  const use = correctedSporting.parameterUse;
  use.rawOrStored = 4;
  use.effectiveLoaded = 1.2;
  assert.equal(extractCorrectedSporting(snapshot, packet, board).parameterUse.effectiveLoaded, 1.2);
  Object.assign(use, { producerId: 'verified-historical-fit-writer-4cc7089610-scheduler-798',
    homeAdvantageEncoding: 'effective', rawOrStored: .21, effectiveLoaded: .21, appliedScale: 1 });
  assert.equal(extractCorrectedSporting(snapshot, packet, board).parameterUse.effectiveLoaded, .21);
  use.appliedScale = .5;
  use.effectiveLoaded = .105;
  assert.throws(() => extractCorrectedSporting(snapshot, packet, board), { code: 'corrected_sporting_parameters_unverified' });
  use.appliedScale = 1;
  use.effectiveLoaded = .21;
  use.producerId = 'unregistered-writer';
  assert.throws(() => extractCorrectedSporting(snapshot, packet, board), { code: 'corrected_sporting_parameters_unverified' });
});

test('declines cross-fixture, altered raw and partial calibrated evidence', () => {
  const { snapshot, packet, board, correctedSporting } = capturedFixture();
  correctedSporting.model.stateHash = 'f'.repeat(64);
  assert.throws(() => extractCorrectedSporting(snapshot, packet, board), { code: 'corrected_sporting_identity_unverified' });
  correctedSporting.model.stateHash = board.model.stateHash;
  correctedSporting.rawProbabilities.homeWin += .00001;
  assert.throws(() => extractCorrectedSporting(snapshot, packet, board), { code: 'corrected_sporting_vector_invalid' });
  correctedSporting.rawProbabilities.homeWin = .41;
  delete correctedSporting.calibratedProbabilities.player_goals_example;
  assert.throws(() => extractCorrectedSporting(snapshot, packet, board), { code: 'corrected_sporting_calibration_invalid' });
});

test('exact blending binds the native numeric inputs, rounded rows and provider odds', () => {
  const odds = 2.3;
  const companionOdds = [1.73];
  const modelProbability = .512347;
  const marketProbabilityNoVig = (1 / odds) / (1 / odds + 1 / companionOdds[0]);
  const modelWeight = .71191;
  const marketWeight = 1 - modelWeight;
  const outputProbability = Number((modelProbability * modelWeight + marketProbabilityNoVig * marketWeight).toFixed(6));
  const rounded = value => Number((value * 100).toFixed(2)) / 100;
  const blendEvidence = { schema: 'a-observed-native-blend-v1', rawProbabilitySha256: 'b'.repeat(64), odds, companionOdds,
    category: 'goal_over', calibrationInput: modelProbability, calibrationStatus: 'none',
    modelProbability, marketProbabilityNoVig, modelWeight, marketWeight, outputProbability,
    applied: true, learnedWeightApplied: true, hasCompanionOdds: true, uncertaintyFactor: .31, dataQuality: .68 };
  const row = { stagePath: 'operational_opportunity', marketCategory: 'goal_over', quote: { odds },
    calibrationInput: rounded(modelProbability), marketNoVigObserved: rounded(marketProbabilityNoVig),
    probabilities: { calibrated: rounded(modelProbability), blended: rounded(outputProbability) }, blendEvidence };
  assert.equal(validateBlendEvidence(row).modelWeight, .71191);
  blendEvidence.modelWeight = Number(modelWeight.toFixed(3));
  assert.throws(() => validateBlendEvidence(row), { code: 'corrected_blend_evidence_invalid' });
  blendEvidence.modelWeight = modelWeight;
  row.quote.odds += .01;
  assert.throws(() => validateBlendEvidence(row), { code: 'corrected_blend_evidence_invalid' });
  delete row.blendEvidence;
  assert.equal(validateBlendEvidence(row), null);
});
