'use strict';

const { createHash } = require('node:crypto');

const SPORTING_SCHEMA = 'a-observed-corrected-sporting-v1';
const BLEND_SCHEMA = 'a-observed-native-blend-v1';
const RAW_FIT_WRITER = 'PredictionService.fitModelForCompetition.raw-v1';
const EFFECTIVE_FIT_WRITER = 'verified-historical-fit-writer-4cc7089610-scheduler-798';
const MODEL_FIELDS = ['source', 'version', 'codeHash', 'configHash', 'stateHash'];
const CORE_HEADS = ['homeWin', 'draw', 'awayWin', 'btts', 'bttsNo', ...['05', '15', '25', '35', '45']
  .flatMap(line => [`over${line}`, `under${line}`])];

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const id = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value);
const fraction = value => Number.isFinite(value) && value >= 0 && value <= 1;
const count = value => Number.isSafeInteger(value) && value >= 0;
const price = value => Number.isFinite(value) && value > 1;
const vector = value => record(value) && Object.values(value).every(fraction);
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const canonical = value => Array.isArray(value) ? value.map(canonical) : record(value)
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const hash = value => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
const roundedFraction = value => Number((value * 100).toFixed(2)) / 100;
const invalid = code => { throw Object.assign(new Error(code), { code }); };

function validParameterUse(use) {
  if (!record(use) || !digest(use.parameterRecordSha256) || !Number.isFinite(use.rawOrStored)
    || !Number.isFinite(use.effectiveLoaded) || !Number.isFinite(use.appliedScale)) return false;
  const clamped = clamp(use.rawOrStored * use.appliedScale, -.8, 1.2);
  if (use.homeAdvantageEncoding === 'raw') {
    return use.producerId === RAW_FIT_WRITER && use.appliedScale >= .1 && use.appliedScale <= 1
      && use.effectiveLoaded === clamped;
  }
  return use.homeAdvantageEncoding === 'effective' && use.producerId === EFFECTIVE_FIT_WRITER && use.appliedScale === 1
    && use.rawOrStored === use.effectiveLoaded && use.effectiveLoaded === clamped;
}

function orderedCurve(points) {
  return Array.isArray(points) && points.length >= 2 && points.every((point, index) => record(point)
    && fraction(point.x) && fraction(point.y)
    && (index === 0 || (point.x >= points[index - 1].x && point.y >= points[index - 1].y)));
}

function validCalibrationProfile(profile) {
  return record(profile) && count(profile.nObservations) && orderedCurve(profile.calibrationPoints)
    && record(profile.byFamily) && Object.values(profile.byFamily).every(curve =>
      record(curve) && count(curve.nObservations) && orderedCurve(curve.points))
    && record(profile.learnedBlendWeights) && Object.values(profile.learnedBlendWeights).every(weight =>
      record(weight) && count(weight.sampleSize) && fraction(weight.modelWeight));
}

function copyCalibrationProfile({ calibrationPoints, nObservations, byFamily, learnedBlendWeights }) {
  const points = curve => curve.map(({ x, y }) => ({ x, y }));
  return { calibrationPoints: points(calibrationPoints), nObservations,
    byFamily: Object.fromEntries(Object.entries(byFamily).map(([key, curve]) =>
      [key, { points: points(curve.points), nObservations: curve.nObservations }])),
    learnedBlendWeights: Object.fromEntries(Object.entries(learnedBlendWeights).map(([key, weight]) =>
      [key, { modelWeight: weight.modelWeight, sampleSize: weight.sampleSize }])) };
}

/** Call only with a verified immutable execution snapshot and its unique aggregate board. */
function extractCorrectedSporting(snapshot, packet, aggregateBoard) {
  if (!Object.hasOwn(aggregateBoard ?? {}, 'correctedSporting')) return null;
  const value = aggregateBoard.correctedSporting;
  const forecast = snapshot?.forecasts?.A;
  const aggregates = Array.isArray(packet?.boards) ? packet.boards.filter(board => board?.kind === 'aggregate') : [];
  const { model, rawProbabilities: raw, calibratedProbabilities, calibrationProfile, shotMeans, parameterUse, targetTeams } = value ?? {};
  const canonicalRaw = forecast?.probabilities?.raw;
  if (!record(value) || value.schema !== SPORTING_SCHEMA || packet?.family !== 'A'
    || aggregates.length !== 1 || aggregates[0] !== aggregateBoard
    || !id(value.matchId) || value.matchId !== packet.matchId || value.matchId !== snapshot?.match?.matchId
    || typeof value.forecastAt !== 'string' || value.forecastAt !== forecast?.asOf || value.forecastAt !== aggregateBoard.asOf
    || !record(model) || model.source !== 'PredictionService' || !/^APP-A-[a-f0-9]+$/.test(model.version ?? '')
    || ![model.codeHash, model.configHash, model.stateHash].every(digest)
    || !MODEL_FIELDS.every(key => model[key] === forecast?.model?.[key] && model[key] === aggregateBoard.model?.[key])
    || (targetTeams !== undefined && (!record(targetTeams) || ![targetTeams.homeTeamId, targetTeams.awayTeamId].every(id)
      || targetTeams.homeTeamId === targetTeams.awayTeamId))) {
    invalid('corrected_sporting_identity_unverified');
  }
  if (!validParameterUse(parameterUse)) invalid('corrected_sporting_parameters_unverified');
  if (!vector(raw) || !CORE_HEADS.every(key => Object.hasOwn(raw, key)) || !vector(canonicalRaw)
    || !Object.entries(raw).every(([key, probability]) => Object.hasOwn(canonicalRaw, key) && canonicalRaw[key] === probability)
    || (shotMeans !== null && !(record(shotMeans) && [shotMeans.home, shotMeans.away].every(x => Number.isFinite(x) && x >= 0)))) {
    invalid('corrected_sporting_vector_invalid');
  }
  if ((calibrationProfile !== undefined && !validCalibrationProfile(calibrationProfile))
    || (calibratedProbabilities !== undefined && (!validCalibrationProfile(calibrationProfile)
      || !vector(calibratedProbabilities) || Object.keys(calibratedProbabilities).length !== Object.keys(canonicalRaw).length
      || !Object.keys(canonicalRaw).every(key => Object.hasOwn(calibratedProbabilities, key))))) {
    invalid('corrected_sporting_calibration_invalid');
  }
  const profile = calibrationProfile === undefined ? undefined : copyCalibrationProfile(calibrationProfile);
  const { producerId, parameterRecordSha256, homeAdvantageEncoding, rawOrStored, effectiveLoaded, appliedScale } = parameterUse;
  return { schema: SPORTING_SCHEMA, matchId: value.matchId, forecastAt: value.forecastAt,
    model: Object.fromEntries(MODEL_FIELDS.map(key => [key, model[key]])),
    ...(targetTeams ? { targetTeams: { homeTeamId: targetTeams.homeTeamId, awayTeamId: targetTeams.awayTeamId } } : {}),
    rawProbabilities: { ...raw }, rawProbabilitySha256: hash(raw),
    shotMeans: shotMeans === null ? null : { home: shotMeans.home, away: shotMeans.away },
    parameterUse: { producerId, parameterRecordSha256, homeAdvantageEncoding, rawOrStored, effectiveLoaded, appliedScale },
    ...(profile ? { calibrationProfile: profile, calibrationProfileSha256: hash(profile) } : {}),
    ...(calibratedProbabilities !== undefined ? { calibratedProbabilities: { ...calibratedProbabilities },
      calibratedProbabilitySha256: hash(calibratedProbabilities) } : {}) };
}

/** Validate exact new evidence against numeric inputs and the immutable rounded v1 row. */
function validateBlendEvidence(row) {
  if (!Object.hasOwn(row ?? {}, 'blendEvidence')) return null;
  const value = row.blendEvidence;
  const { calibrationInput, modelProbability, marketProbabilityNoVig, modelWeight, marketWeight, outputProbability,
    applied, learnedWeightApplied, calibrationStatus, rawProbabilitySha256, odds, companionOdds, category, hasCompanionOdds,
    uncertaintyFactor, dataQuality } = value ?? {};
  if (!record(value) || value.schema !== BLEND_SCHEMA || !digest(rawProbabilitySha256)
    || !['operational_opportunity', 'prefilter_board'].includes(row.stagePath)
    || typeof category !== 'string' || category !== row.marketCategory
    || !price(odds) || odds !== row.quote?.odds || !Array.isArray(companionOdds) || !companionOdds.every(price)
    || hasCompanionOdds !== (companionOdds.length > 0) || typeof applied !== 'boolean' || typeof learnedWeightApplied !== 'boolean'
    || !['none', 'applied', 'global_fallback', 'insufficient_sample'].includes(calibrationStatus)
    || ![calibrationInput, modelProbability, marketProbabilityNoVig, modelWeight, marketWeight, outputProbability,
      uncertaintyFactor, dataQuality].every(fraction)) invalid('corrected_blend_evidence_invalid');
  const marketProbability = hasCompanionOdds
    ? clamp((1 / odds) / [odds, ...companionOdds].reduce((sum, item) => sum + 1 / item, 0), .01, .99)
    : 1 / odds;
  const probability = applied
    ? Number(clamp(modelProbability * modelWeight + marketProbabilityNoVig * marketWeight, .001, .999).toFixed(6))
    : modelProbability;
  if (marketProbabilityNoVig !== marketProbability || (applied && !(modelWeight >= .4 && modelWeight <= .84))
    || (!applied && (modelWeight !== 1 || learnedWeightApplied)) || marketWeight !== 1 - modelWeight
    || probability !== outputProbability || roundedFraction(calibrationInput) !== row.calibrationInput
    || roundedFraction(modelProbability) !== row.probabilities?.calibrated
    || roundedFraction(outputProbability) !== row.probabilities?.blended
    || roundedFraction(marketProbabilityNoVig) !== row.marketNoVigObserved) invalid('corrected_blend_evidence_invalid');
  return { schema: BLEND_SCHEMA, calibrationInput, modelProbability, marketProbabilityNoVig, modelWeight, marketWeight,
    outputProbability, applied, learnedWeightApplied, calibrationStatus, rawProbabilitySha256, odds,
    companionOdds: [...companionOdds], category, hasCompanionOdds, uncertaintyFactor, dataQuality };
}

module.exports = { extractCorrectedSporting, validateBlendEvidence };
