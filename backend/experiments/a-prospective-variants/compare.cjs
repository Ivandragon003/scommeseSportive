'use strict';

// Offline comparison only. The only process spawned is the local, pinned
// probability applicator; no DB, odds provider or runtime service is constructed.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { hashCanonical } = require('../../scripts/model-a-shadow-dedup');
const { postBlend } = require('./post-blend.cjs');

const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const validHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const unavailable = reason => ({ status: 'unavailable', reason });
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const utc = value => typeof value === 'string' && /Z$/.test(value) ? Date.parse(value) : NaN;
const same = (left, right) => left !== undefined && right !== undefined && hashCanonical(left) === hashCanonical(right);
const finite = value => typeof value === 'number' && Number.isFinite(value);
const fail = reason => { throw new Error(reason); };
const releasePath = path.join(__dirname, 'release-20261210-cartellini.json');
const manifest = () => read(releasePath);

function verifyRelease() {
  const release = manifest();
  for (const [file, digest] of Object.entries(release.filesSha256)) {
    if (sha(fs.readFileSync(path.join(__dirname, file))) !== digest) fail('frozen_release_hash_mismatch');
  }
  for (const [file, digest] of Object.entries(release.nativeImplementationSha256)) {
    const bytes = fs.readFileSync(path.resolve(__dirname, '../../dist', file));
    if (sha(bytes) !== digest && sha(bytes.toString('utf8').replace(/\r\n/g, '\n')) !== digest)
      fail('native_calibration_implementation_drift');
  }
  const { runtimeManifest } = require('../../scripts/calibration-preflight');
  const paired = read(path.resolve(__dirname, '../../dist-model-a/.generated-model-a'));
  if (!same(paired, release.pairedBuild) ||
      runtimeManifest(path.resolve(__dirname,'../../dist-model-a')).codeRevision !== paired.candidate ||
      runtimeManifest(path.resolve(__dirname,'../../dist')).codeRevision !== paired.incumbent)
    fail('paired_runtime_identity_drift');
  return sha(fs.readFileSync(releasePath));
}

function verifyDocument(document) {
  if (!record(document) || document.schemaVersion !== 'model-a-nightly-shadow-observations-v1' ||
      document.family !== 'A' || document.readOnly !== true || typeof document.runId !== 'string' ||
      !document.runId || !Array.isArray(document.fixtures) || !Number.isFinite(utc(document.extractedAt)))
    fail('invalid_stage_input');
  const { contentSha256, ...unsigned } = document;
  if (hashCanonical(unsigned) !== contentSha256 ||
      hashCanonical({ runId: document.runId, fixtures: document.fixtures }) !== document.captureBindingSha256)
    fail('invalid_stage_input_hash');
  const seen = new Set();
  for (const fixture of document.fixtures) {
    if (typeof fixture.matchId !== 'string' || !fixture.matchId || seen.has(fixture.matchId))
      fail('duplicate_or_missing_fixture');
    seen.add(fixture.matchId);
  }
  const forbidden = new Set(['outcome','outcomes','settlements','results','settledAt','homeGoals','awayGoals','returnMultiplier']);
  function hasTargetOutcome(value) {
    return value !== null && typeof value === 'object' &&
      Object.entries(value).some(([key, child]) => forbidden.has(key) || hasTargetOutcome(child));
  }
  if (hasTargetOutcome(document)) fail('prospective_outcome_present');
}

function loadFeatures(document, features, timestamp) {
  const rows = new Map();
  if (!features) return rows;
  const { contentSha256, ...unsigned } = features;
  if (features.schemaVersion !== 'a-prospective-a1-means-v1' ||
      features.sourceStageInputContentSha256 !== document.contentSha256 ||
      !Array.isArray(features.fixtures) || hashCanonical(unsigned) !== contentSha256 ||
      !(utc(features.createdAt) <= timestamp) || features.runId !== document.runId ||
      features.readOnly !== true || features.rigorousEligible !== false) fail('invalid_feature_document_binding');
  for (const f of features.fixtures) {
    const source = document.fixtures.find(row => row.matchId === f.matchId);
    if (!source || rows.has(f.matchId) ||
        ['inputId', 'inputHash', 'kickoffAt', 'forecastAt', 'competition'].some(k => f[k] !== source[k]) ||
        f.prematchSnapshotSha256 !== source.inputHash ||
        ![f.homeTeamId, f.awayTeamId].every(v => typeof v === 'string' && v) ||
        f.homeTeamId === f.awayTeamId) fail('feature_fixture_identity_mismatch');
    rows.set(f.matchId, f);
  }
  return rows;
}

function verifyMean(f, row, controls, stageHash) {
  if (!row) fail('a1_monthly_features_missing');
  const input = row.a1CountMeans, sum = input?.fitSummary, mean = input?.shots;
  const config = controls.shotRecipe.featureConfigurationHash;
  if (!sum || !mean || !validHash(input.fitHash) || hashCanonical(sum) !== input.fitHash ||
      sum.schemaVersion !== 'a1-monthly-fit-summary-v1' || !same(sum.means?.shots, mean) ||
      ![sum.configurationHash, input.configurationHash, mean.configurationHash].every(h => h === config) ||
      input.inputHash !== f.inputHash || mean.inputHash !== f.inputHash || !validHash(mean.fitHash) ||
      !validHash(sum.trainingIdsSha256) || !validHash(sum.trainingDatasetSha256) ||
      sum.competition !== f.competition || sum.homeTeamId !== row.homeTeamId || sum.awayTeamId !== row.awayTeamId ||
      sum.sourceStageInputContentSha256 !== stageHash ||
      !same(f.correctedSporting?.targetTeams, row.sourceTargetTeams ?? {homeTeamId:row.homeTeamId,awayTeamId:row.awayTeamId}))
    fail('a1_monthly_fit_binding_invalid');
  for (const field of ['trainingIdsSha256','trainingPrefixSha256']) {
    const familyHashes = Object.fromEntries(Object.entries(sum.means).map(([k,v]) => [k,v[field]]));
    if (!Object.values(familyHashes).every(validHash) || hashCanonical(familyHashes) !== sum[field])
      fail('a1_monthly_prefix_binding_invalid');
  }
  const kickoff = new Date(f.kickoffAt);
  const cutoff = Date.UTC(kickoff.getUTCFullYear(), kickoff.getUTCMonth(), 1);
  if (!(utc(mean.trainingAvailableThrough) <= utc(input.trainingAvailableThrough) &&
      utc(input.trainingAvailableThrough) < cutoff && utc(input.fitCutoffAt) === cutoff &&
      cutoff <= utc(f.forecastAt)) || sum.trainingAvailableThrough !== input.trainingAvailableThrough ||
      sum.fitCutoffAt !== input.fitCutoffAt) fail('a1_monthly_fit_cutoff_invalid');
  if (![mean.home, mean.away, mean.total].every(v => finite(v) && v >= 0) || mean.total <= 0 ||
      Math.abs(mean.total - mean.home - mean.away) > 1e-8 ||
      ![mean.nLeague, mean.nHome, mean.nAway].every(Number.isSafeInteger) ||
      mean.nLeague < 300 || Math.min(mean.nHome, mean.nAway) < 3) fail('a1_monthly_fit_support_invalid');
  return { meanNB: mean.total, fitHash: input.fitHash };
}

function correctedInput(f, document, timestamp, release) {
  if (f.runId !== document.runId || !validHash(f.inputHash) || !validHash(f.packetHash) ||
      typeof f.inputId !== 'string' || !f.inputId) fail('fixture_binding_invalid');
  if (!(utc(f.forecastAt) <= utc(f.observedAt) && utc(f.observedAt) <= utc(f.inputCapturedAt) &&
      utc(f.inputCapturedAt) <= utc(f.decisionAt) && utc(f.decisionAt) <= utc(document.extractedAt) &&
      utc(document.extractedAt) <= timestamp && timestamp < utc(f.kickoffAt))) fail('fixture_outside_prematch_window');
  if (!release.competitions.includes(f.competition)) fail('unsupported_competition');
  const observed = f.correctedSporting;
  if (!observed) fail('corrected_sporting_observation_missing');
  if (observed.schema !== 'a-observed-corrected-sporting-v1' || observed.matchId !== f.matchId ||
      observed.forecastAt !== f.forecastAt || !same(observed.model, f.model) ||
      f.model?.source !== 'PredictionService' || !/^APP-A-[a-f0-9]+$/.test(f.model.version ?? '') ||
      ![f.model.codeHash, f.model.configHash, f.model.stateHash].every(validHash) ||
      !release.correctedAppIdentities.some(v => v.codeHash === f.model.codeHash && v.configHash === f.model.configHash))
    fail('corrected_sporting_identity_mismatch');
  const use = observed.parameterUse;
  const contract = release.parameterProducers[use?.producerId];
  if (!contract || !validHash(use.parameterRecordSha256) || use.homeAdvantageEncoding !== contract.encoding ||
      ![use.rawOrStored, use.effectiveLoaded, use.appliedScale].every(finite) ||
      use.appliedScale < contract.minScale || use.appliedScale > contract.maxScale ||
      use.effectiveLoaded < -.8 || use.effectiveLoaded > 1.2 ||
      Math.abs(Math.max(-.8, Math.min(1.2, use.rawOrStored * use.appliedScale)) - use.effectiveLoaded) > 1e-12 ||
      (contract.encoding === 'effective' && use.rawOrStored !== use.effectiveLoaded))
    fail('corrected_parameter_use_unverified');
  if (!record(observed.rawProbabilities) || !record(f.rawProbabilities) ||
      hashCanonical(observed.rawProbabilities) !== observed.rawProbabilitySha256 ||
      hashCanonical(f.rawProbabilities) !== f.rawProbabilitySha256 ||
      Object.entries(observed.rawProbabilities).some(([k,p]) => !finite(p) || p < 0 || p > 1 || f.rawProbabilities[k] !== p))
    fail('corrected_sporting_vector_binding_invalid');
  return observed;
}

function operationalIsotonic(observed) {
  const profile = observed.calibrationProfile, vector = observed.calibratedProbabilities;
  if (!profile || !vector || !Array.isArray(profile.calibrationPoints) ||
      !Number.isSafeInteger(profile.nObservations) || profile.nObservations < 0 ||
      hashCanonical(profile) !== observed.calibrationProfileSha256 ||
      hashCanonical(vector) !== observed.calibratedProbabilitySha256) return null;
  const { ValueBettingEngine } = require('../../dist/models/value/ValueBettingEngine');
  const { applyCalibrationToFlatProbabilities } = require('../../dist/models/value/EnhancedMarketAnalysis');
  const replay = applyCalibrationToFlatProbabilities(observed.rawProbabilities, profile.calibrationPoints,
    profile.nObservations, new ValueBettingEngine(), profile.byFamily);
  if (Object.entries(replay).some(([key,p]) => !finite(vector[key]) || Math.abs(vector[key]-p) > 1e-12)) return null;
  return replay;
}

function nativeIsotonic(raw, league, controls) {
  const { ValueBettingEngine } = require('../../dist/models/value/ValueBettingEngine');
  const { applyCalibrationToFlatProbabilities } = require('../../dist/models/value/EnhancedMarketAnalysis');
  const profile = controls.goalIsotonic[league];
  return applyCalibrationToFlatProbabilities(raw, profile.global.points, profile.global.nObservations,
    new ValueBettingEngine(), profile.byFamily);
}

function pythonBatch(items, args = []) {
  if (!items.length) return [];
  const result = spawnSync(process.env.A_SHADOW_PYTHON || 'python', ['-B', path.join(__dirname, 'evaluate.py'), ...args],
    { input: JSON.stringify(items), encoding: 'utf8', windowsHide: true, timeout: 180000, maxBuffer: 128 * 1024 * 1024 });
  if (result.status !== 0) fail('local_probability_applicator_failed');
  const predictions = JSON.parse(result.stdout);
  if (!Array.isArray(predictions) || predictions.length !== items.length) fail('invalid_probability_batch');
  return predictions;
}

function compare(document, features = null, now = Date.now) {
  const releaseManifestSha256 = verifyRelease(), release = manifest();
  verifyDocument(document);
  const featureRows = loadFeatures(document, features, now());
  const featureRejections = new Map((features?.rejected ?? []).map(r => [r.matchId, r.reason]));
  const controls = read(path.join(__dirname, 'frozen-controls.json'));
  const batch = [], pending = [];
  const fixtures = document.fixtures.map(f => {
    const row = Object.fromEntries(['matchId', 'inputId', 'inputHash', 'packetHash', 'forecastAt', 'kickoffAt',
      'competition'].map(k => [k, f[k] ?? null]));
    try {
      const observed = correctedInput(f, document, now(), release);
      const raw = observed.rawProbabilities;
      const point = observed.shotMeans;
      const meanA0 = [point?.home, point?.away].every(v => finite(v) && v >= 0) ? point.home + point.away : null;
      let feature;
      try {
        const reason = featureRejections.get(f.matchId);
        if (!featureRows.has(f.matchId) && typeof reason === 'string' && /^[a-z0-9_]{1,90}$/.test(reason)) fail(reason);
        feature = verifyMean(f, featureRows.get(f.matchId), controls, document.contentSha256);
      }
      catch (e) { feature = { featureError: e.message }; }
      batch.push({ raw, nativeIsotonic: nativeIsotonic(raw, f.competition, controls),
        operationalIsotonic: operationalIsotonic(observed),
        competition: f.competition, meanA0, ...feature });
      pending.push({ f, row, observed });
      row.sourceModel = observed.model;
      row.correctedSportingSha256 = hashCanonical(observed);
      row.rawSportingSha256 = hashCanonical(raw);
      row.observedCalibrationProfileSha256 = observed.calibrationProfileSha256 ?? null;
      row.parameterUse = observed.parameterUse;
    } catch (e) {
      row.goals = unavailable(e.message);
      row.shots = unavailable(e.message);
    }
    return row;
  });
  const results = pythonBatch(batch);
  pending.forEach(({ row }, index) => Object.assign(row, results[index]));
  for (const [i, row] of fixtures.entries())
    row.postBlend = postBlend(document.fixtures[i], row);
  const boards = new Map();
  for (const f of fixtures) for (const item of f.postBlend) {
    if (item.status !== 'predicted') continue;
    const key = JSON.stringify([f.inputHash, item.boardId, item.quote.market === 'shots' ? 'shots' : 'goals']);
    if (!boards.has(key)) boards.set(key, []);
    boards.get(key).push(item);
  }
  const groups = [...boards.values()];
  pythonBatch(groups.map(group => group.map(({ selection, quote, probabilities }) => ({ selection, quote, probabilities }))),
    ['--quote-reconcile']).forEach((results, index) => {
    results.forEach((result, i) => {
      const item = groups[index][i];
      item.nativeSelectionProbabilities = item.probabilities;
      if (result.probabilities) item.probabilities = result.probabilities;
      else { delete item.probabilities; Object.assign(item, unavailable(result.reason)); }
    });
  });
  const recordedAt = new Date(now()).toISOString();
  for (const row of fixtures) {
    if (utc(recordedAt) >= utc(row.kickoffAt)) {
      row.goals = unavailable('fixture_outside_prematch_window');
      row.shots = unavailable('fixture_outside_prematch_window');
      row.postBlend = row.postBlend.map(({ probabilities, nativeSelectionProbabilities, ...item }) =>
        ({ ...item, ...unavailable('fixture_outside_prematch_window') }));
    }
  }
  return { schemaVersion: 'a-prospective-variant-comparison-v1', inputAvailability: 'technical_only',
    runId: document.runId, releaseManifestSha256, recordedAt, sourceContentSha256: document.contentSha256,
    sourceFeatureContentSha256: features?.contentSha256 ?? null, fixtures,
    coverage: { fixtures: fixtures.length, goalsPredicted: fixtures.filter(r => r.goals.status === 'predicted').length,
      shotsPredicted: fixtures.filter(r => r.shots.status === 'predicted').length,
      pricedRows: fixtures.reduce((n,r) => n + r.postBlend.length, 0),
      pairedPostBlendRows: fixtures.reduce((n,r) => n + r.postBlend.filter(x => x.status === 'predicted').length, 0) } };
}

function main(argv) {
  if (argv.length === 1 && argv[0] === '--help') {
    console.log('node compare.cjs --input STAGE.json --output COMPARISON.json [--features A1_MEANS.json]');
    return;
  }
  const args = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (!['--input','--features','--output'].includes(argv[i]) || !argv[i+1] || args[argv[i]]) fail('invalid_arguments');
    args[argv[i]] = argv[i+1];
  }
  if (!args['--input'] || !args['--output']) fail('input_and_output_required');
  const document = read(args['--input']), features = args['--features'] ? read(args['--features']) : null;
  const output = path.resolve(args['--output']);
  verifyDocument(document);
  loadFeatures(document, features, Date.now());
  const releaseHash = verifyRelease();
  function existing() {
    const {contentSha256, ...body} = read(output);
    if (hashCanonical(body) !== contentSha256 || body.schemaVersion !== 'a-prospective-variant-comparison-v1' ||
        body.releaseManifestSha256 !== releaseHash || body.sourceContentSha256 !== document.contentSha256 ||
        body.sourceFeatureContentSha256 !== (features?.contentSha256 ?? null) || body.runId !== document.runId ||
        !Number.isFinite(utc(body.recordedAt)) || body.fixtures.some(f => (f.goals.status === 'predicted' ||
          f.shots.status === 'predicted') && !(utc(body.recordedAt) < utc(f.kickoffAt)))) fail('existing_comparison_conflict');
    console.log(JSON.stringify({publication:'existing', ...body.coverage}));
  }
  if (fs.existsSync(output)) { existing(); return; }
  const result = compare(document, features);
  const tmp = output + '.' + crypto.randomUUID() + '.tmp';
  fs.mkdirSync(path.dirname(output), { recursive: true });
  try {
    const bytes = JSON.stringify({...result,contentSha256:hashCanonical(result)}) + '\n';
    fs.writeFileSync(tmp, bytes, { flag: 'wx', mode: 0o600, flush: true });
    if (result.fixtures.some(f => (f.goals.status === 'predicted' || f.shots.status === 'predicted') &&
        Date.now() >= utc(f.kickoffAt))) fail('kickoff_before_receipt_publication');
    try { fs.linkSync(tmp, output); }
    catch (e) { if (e.code !== 'EEXIST') throw e; existing(); return; }
  } finally { fs.rmSync(tmp, { force: true }); }
  console.log(JSON.stringify({publication:'created', ...result.coverage}));
}

module.exports = { compare, correctedInput, nativeIsotonic, pythonBatch, verifyMean, verifyRelease, main };
if (require.main === module) {
  try { main(process.argv.slice(2)); }
  catch (e) { console.error(e.message); process.exitCode = 1; }
}
