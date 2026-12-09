'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const test = require('node:test');
const { hashCanonical } = require('../../scripts/model-a-shadow-dedup');
const { compare } = require('../a-prospective-variants/compare.cjs');
const { observedBlend } = require('../a-prospective-variants/post-blend.cjs');
const release = require('../a-prospective-variants/release-20261210-cartellini.json');

const forecastAt = '2027-01-03T08:00:00.000Z';
const kickoffAt = '2027-01-03T15:00:00.000Z';
const boardId = 'c'.repeat(64);

function syntheticStage() {
  const raw = {
    homeWin: .45, draw: .28, awayWin: .27, btts: .48, bttsNo: .52,
    over05: .91, under05: .09, over15: .73, under15: .27, over25: .5, under25: .5,
    over35: .3, under35: .7, over45: .16, under45: .84
  };
  const model = {
    ...release.correctedAppIdentities[0],
    source: 'PredictionService', version: 'APP-A-abcd', stateHash: 'a'.repeat(64)
  };
  const fixture = {
    matchId: 'synthetic-protocol-blend', runId: 'synthetic-protocol-run', jobId: 'synthetic-protocol-job',
    competition: 'Serie A', inputId: 'synthetic-protocol-input', inputHash: 'a'.repeat(64), packetHash: 'b'.repeat(64),
    kickoffAt, forecastAt, observedAt: forecastAt, inputCapturedAt: forecastAt, decisionAt: forecastAt,
    model, rawProbabilities: raw, rawProbabilitySha256: hashCanonical(raw)
  };
  fixture.correctedSporting = {
    schema: 'a-observed-corrected-sporting-v1', matchId: fixture.matchId, forecastAt, model,
    rawProbabilities: raw, rawProbabilitySha256: fixture.rawProbabilitySha256,
    parameterUse: {
      producerId: 'PredictionService.fitModelForCompetition.raw-v1', parameterRecordSha256: 'd'.repeat(64),
      homeAdvantageEncoding: 'raw', rawOrStored: .4, appliedScale: .5, effectiveLoaded: .2
    }
  };
  fixture.offers = [
    { side: 'yes', selection: 'btts', modelWeight: .4 },
    { side: 'no', selection: 'bttsNo', modelWeight: .8 }
  ].map(({ side, selection, modelWeight }) => {
    const source = {
      boardKind: 'bookmaker', boardId, rowId: hashCanonical(selection), jobId: fixture.jobId,
      runId: fixture.runId, selection, forecastAt, inferredAt: forecastAt
    };
    const quote = {
      market: 'btts', bookmaker: 'synthetic test book', side, selection, source: 'odds_api',
      priceType: 'prematch', timestampEvidence: 'provider_update', odds: 2, capturedAt: forecastAt, updatedAt: forecastAt
    };
    const blendEvidence = {
      schema: 'a-observed-native-blend-v1', modelProbability: raw[selection], calibrationInput: raw[selection],
      marketProbabilityNoVig: .5, modelWeight, marketWeight: 1 - modelWeight, applied: true,
      calibrationStatus: 'none', hasCompanionOdds: true, odds: 2, companionOdds: [2],
      rawProbabilitySha256: fixture.rawProbabilitySha256
    };
    blendEvidence.outputProbability = observedBlend(raw[selection], blendEvidence);
    return {
      matchId: fixture.matchId, kickoffAt, model, quote, provenance: [source], primary: source, blendEvidence,
      probabilities: {
        contextual: raw[selection], calibrated: raw[selection], marketNoVig: .5, blended: blendEvidence.outputProbability
      }
    };
  });
  const document = {
    schemaVersion: 'model-a-nightly-shadow-observations-v1', family: 'A', readOnly: true, runId: fixture.runId,
    extractedAt: '2027-01-03T08:40:00.000Z', fixtures: [fixture]
  };
  document.captureBindingSha256 = hashCanonical({ runId: document.runId, fixtures: document.fixtures });
  document.contentSha256 = hashCanonical(document);
  return document;
}

test('real producer projection reaches the audited evaluator without being mistaken for the native affine blend', () => {
  const receipt = compare(syntheticStage(), null, () => Date.parse('2027-01-03T08:45:00.000Z'));
  const prediction = receipt.fixtures[0];
  assert.equal(receipt.inputAvailability, 'technical_only');
  assert.equal(prediction.goals.status, 'predicted');
  const yes = prediction.postBlend.find(row => row.selection === 'btts');
  assert.equal(yes.status, 'predicted');
  assert.notEqual(yes.probabilities.raw, yes.nativeSelectionProbabilities.raw);

  const python = [
    'import json, sys',
    'from blend_diagnostics import attested_rows',
    'item = json.load(sys.stdin)',
    'evidence = {"postBlendAuditRef": "synthetic audit", "postBlendBoardIds": [item["postBlend"][0]["boardId"]]}',
    'assert not attested_rows("goals", item, {})',
    'result = attested_rows("goals", item, evidence)',
    'assert result["btts"]["reconciled"] != result["btts"]["nativeSelection"]',
    'encoded = json.dumps(result)',
    'item["postBlend"][0]["nativeSelectionProbabilities"]["raw"] += .001',
    'assert not attested_rows("goals", item, evidence)',
    'print(encoded)'
  ].join('\n');
  const report = spawnSync(process.env.PYTHON || 'python', ['-B', '-c', python], {
    cwd: __dirname, encoding: 'utf8', input: JSON.stringify(prediction)
  });
  assert.equal(report.status, 0, report.stderr);
  const found = JSON.parse(report.stdout);
  assert.deepEqual(found.btts.reconciled, yes.probabilities);
  assert.deepEqual(found.btts.nativeSelection, yes.nativeSelectionProbabilities);
});
