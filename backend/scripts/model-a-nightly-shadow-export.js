#!/usr/bin/env node
'use strict';

// Local, SELECT-only exports from committed Nightly evidence. No model or provider imports.
const { createHash, randomUUID } = require('node:crypto');
const { linkSync, mkdirSync, rmSync, writeFileSync } = require('node:fs');
const { dirname, join, resolve } = require('node:path');
const { gunzipSync } = require('node:zlib');
const { readOnlyClient } = require('./recover-recommendation-technical');

const STAGES = 'nightly-a-stages-v1';
const STAGE_ENVELOPE = 'nightly-a-stages-envelope-v1';
const AUDIT = 'model-a-nightly-stage-audit-export-v1';
const SHADOW = 'a-confidence-shadow-v1';
const QUOTE_MAX_AGE_MS = 300_000;
const JOB_PAGE_SIZE = 50;
const MAX_STAGE_BYTES = 16 * 1024 * 1024;
const HASH = /^[a-f0-9]{64}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const CONFIDENCE = ['HIGH', 'MEDIUM', 'LOW'];
const QUOTE_FIELDS = ['market', 'selection', 'side', 'line', 'team', 'odds', 'bookmaker', 'source',
  'capturedAt', 'updatedAt', 'timestampEvidence', 'priceType', 'usedSyntheticOdds'];
const QUALITY_FIELDS = ['dataQuality', 'dataWarnings', 'uncertaintyFactor', 'calibrationSampleSize',
  'calibrationReliability', 'categoryCalibrationStatus', 'companionOddsAvailable', 'edgeNoVig'];

const sha256 = value => createHash('sha256').update(value).digest('hex');
const canonical = value => Array.isArray(value) ? value.map(canonical) : record(value)
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const hash = value => sha256(JSON.stringify(canonical(value)));
const record = value => !!value && typeof value === 'object' && !Array.isArray(value);
const pick = (value, fields) => Object.fromEntries(fields.filter(key => value[key] !== undefined).map(key => [key, value[key]]));
const fail = code => { const error = new Error(code); error.code = code; throw error; };
const count = (counts, key) => { counts[key] = (counts[key] ?? 0) + 1; };
const id = value => typeof value === 'string' && ID.test(value);
const hashId = value => typeof value === 'string' && HASH.test(value);
const score = value => Number.isSafeInteger(value) && value >= 0;
const iso = value => new Date(value).toISOString();
const parse = value => {
  try { const parsed = JSON.parse(value); return record(parsed) ? parsed : null; } catch { return null; }
};

function utc(value, sqlite = false) {
  if (typeof value !== 'string') return NaN;
  const normalized = sqlite && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value) ? value.replace(' ', 'T') + 'Z' : value;
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d{1,3})?Z$/.exec(normalized);
  const time = match && Date.parse(normalized);
  return Number.isFinite(time) && iso(time).slice(0, 19) === match[1] ? time : NaN;
}

function modelIdentity(value) {
  return record(value) && /^APP-A-[a-f0-9]+$/.test(value.version ?? '')
    && value.source === 'PredictionService' && [value.codeHash, value.configHash, value.stateHash].every(hashId);
}

function decodeStages(envelope) {
  if (envelope?.schemaVersion === STAGES && Array.isArray(envelope.boards) && envelope.boards.length === 0
    && envelope.coverage?.capturedBoards === 0
    && ['capture_size_limit', 'capture_serialization_failed'].includes(envelope.coverage?.omission)) return envelope;
  if (!record(envelope) || envelope.schemaVersion !== STAGE_ENVELOPE || envelope.codec !== 'gzip+base64'
    || !hashId(envelope.payloadSha256) || !Number.isSafeInteger(envelope.byteLength)
    || envelope.byteLength <= 0 || envelope.byteLength > MAX_STAGE_BYTES || typeof envelope.payload !== 'string'
    || envelope.payload.length > 4 * Math.ceil(MAX_STAGE_BYTES / 3)) return null;
  try {
    const compressed = Buffer.from(envelope.payload, 'base64');
    if (!compressed.length || compressed.length > MAX_STAGE_BYTES || compressed.toString('base64') !== envelope.payload) return null;
    const bytes = gunzipSync(compressed, { maxOutputLength: MAX_STAGE_BYTES });
    if (bytes.length !== envelope.byteLength || sha256(bytes) !== envelope.payloadSha256) return null;
    return parse(bytes.toString('utf8'));
  } catch { return null; }
}

function validatedObservation(row, cutoff) {
  if (row.status !== 'COMPLETED' || !row.input_id || !row.decision_id) return { reason: 'missing_committed_a_execution' };
  const snapshot = parse(row.snapshot_json), decision = parse(row.decision_json);
  if (!snapshot || !decision || !hashId(row.input_hash) || hash(snapshot) !== row.input_hash
    || !hashId(row.policy_hash) || !record(snapshot.metadata?.policy) || hash(snapshot.metadata.policy) !== row.policy_hash) {
    return { reason: 'execution_snapshot_hash_mismatch' };
  }
  const packet = decodeStages(snapshot.metadata?.nightlyAStages);
  if (!packet) return { reason: 'stage_observation_envelope_invalid' };
  const kickoff = utc(row.kickoff_at), claimed = utc(row.claimed_at), observed = utc(snapshot.observedAt);
  const captured = utc(row.captured_at), completed = utc(packet.captureCompletedAt), decided = utc(row.decision_at);
  if (![kickoff, claimed, observed, completed, captured, decided].every(Number.isFinite)
    || !(claimed <= observed && observed <= completed && completed <= captured && captured <= decided && decided < kickoff)
    || !(decided <= cutoff)) return { reason: 'execution_timeline_unverified' };
  if (![row.match_id, row.run_id, row.job_id, row.input_id, row.origin_input_id, row.decision_id, row.origin_decision_id].every(id)
    || packet.schemaVersion !== STAGES || packet.family !== 'A' || packet.jobId !== row.job_id || packet.runId !== row.run_id
    || packet.matchId !== row.match_id || packet.originInputId !== row.origin_input_id
    || utc(packet.kickoffAt) !== kickoff || utc(row.input_kickoff_at) !== kickoff || utc(snapshot.match?.kickoffAt) !== kickoff
    || snapshot.match?.matchId !== row.match_id || snapshot.metadata.originInputId !== row.origin_input_id
    || decision.family !== 'A' || decision.matchId !== row.match_id || utc(decision.kickoffAt) !== kickoff || decision.runId !== row.run_id
    || decision.inputId !== row.input_id || decision.inputHash !== row.input_hash || decision.policyHash !== row.policy_hash
    || decision.originInputId !== row.origin_input_id || decision.effectiveExecutionDecisionId !== row.decision_id
    || decision.originDecisionId !== row.origin_decision_id || decision.modelVersion !== row.model_version
    || !Array.isArray(packet.boards)) return { reason: 'execution_identity_mismatch' };
  return { row, snapshot, packet, kickoff, observed, captured, decided, provenance: {
    matchId: row.match_id, kickoffAt: iso(kickoff), inputId: row.input_id, inputHash: row.input_hash,
    packetHash: hash(packet), envelopePayloadHash: snapshot.metadata.nightlyAStages.payloadSha256 ?? null,
    capturedAt: iso(captured), decisionAt: iso(decided),
    executionDecisionId: row.decision_id, runId: row.run_id, policyHash: row.policy_hash,
  } };
}

async function loadObservations(client, runId, cutoff, { candidateSnapshots = false } = {}) {
  if (!id(runId) || !Number.isFinite(cutoff)) fail('invalid_run_or_cutoff');
  const db = readOnlyClient(client);
  const observations = [], excludedFixtures = {}, matches = new Set();
  let cursor = '', policyHash;
  for (;;) {
    const { rows } = await db.execute({ sql: `SELECT j.id AS job_id,j.match_id,j.run_id,j.policy_hash,j.status,
      j.kickoff_at,j.claimed_at,i.id AS input_id,i.origin_input_id,i.input_hash,i.captured_at,i.kickoff_at AS input_kickoff_at,
      CASE WHEN json_valid(i.snapshot_json) THEN COALESCE(json_type(i.snapshot_json,'$.metadata.nightlyAStages'),'absent')
        ELSE 'invalid' END AS stage_type,
      a.id AS decision_id,a.origin_decision_id,a.model_version,a.created_at AS decision_at,m.date AS current_kickoff_at,
      (m.home_goals IS NULL AND m.away_goals IS NULL) AS fixture_unplayed FROM research_execution_jobs j
      LEFT JOIN research_execution_inputs i ON i.job_id=j.id
      LEFT JOIN research_execution_decisions a ON a.input_id=i.id AND a.family='A' AND a.portfolio_id='shadow_A'
      LEFT JOIN matches m ON m.match_id=j.match_id WHERE j.run_id=? AND j.id>? ORDER BY j.id LIMIT ?`,
    args: [runId, cursor, JOB_PAGE_SIZE] });
    for (const row of rows) {
      policyHash ??= row.policy_hash;
      if (row.policy_hash !== policyHash || matches.has(row.match_id)) fail('ambiguous_nightly_run_scope');
      matches.add(row.match_id);
      if (row.status !== 'COMPLETED' || !row.input_id || !row.decision_id) { count(excludedFixtures, 'missing_committed_a_execution'); continue; }
      if (row.stage_type === 'absent') { count(excludedFixtures, 'stage_observation_absent'); continue; }
      if (row.stage_type !== 'object') { count(excludedFixtures, 'execution_snapshot_hash_mismatch'); continue; }
      // Transport sees one immutable packet per request even for large bookmaker-board exports.
      const payload = (await db.execute({ sql: `SELECT i.snapshot_json,d.snapshot_json AS decision_json
        FROM research_execution_inputs i JOIN research_execution_decisions d ON d.input_id=i.id
        WHERE i.id=? AND d.id=? AND i.input_hash=?`, args: [row.input_id, row.decision_id, row.input_hash] })).rows;
      const observation = validatedObservation({ ...row, ...(payload.length === 1 ? payload[0] : {}) }, cutoff);
      if (observation.reason) count(excludedFixtures, observation.reason);
      else {
        const { snapshot } = observation;
        observation.snapshot = candidateSnapshots ? { forecasts: { A: snapshot.forecasts?.A },
          quoteSnapshots: { A: snapshot.quoteSnapshots?.A } } : undefined;
        observations.push(observation);
      }
    }
    if (rows.length < JOB_PAGE_SIZE) break;
    cursor = rows.at(-1).job_id;
  }
  if (!matches.size) fail('nightly_run_not_found');
  observations.sort((a, b) => a.row.match_id.localeCompare(b.row.match_id));
  return { runId, fixtures: matches.size, observations, excludedFixtures };
}

function verifiedFinalGoals(observation, locks, cutoff) {
  const { row, kickoff, decided } = observation;
  if (utc(row.current_kickoff_at) !== kickoff) return { reason: 'fixture_kickoff_changed' };
  if (locks.length !== 2) return { reason: 'both_preregistered_goal_locks_required' };
  const verified = {};
  let publishedAt = 0, matchHash;
  for (const lock of locks) {
    const evidence = parse(lock.evidence_json), match = evidence?.match, side = lock.field === 'home_goals' ? 'h' : 'a';
    const recorded = utc(lock.recorded_at, true), resultTime = utc(match?.datetime, true);
    const value = typeof evidence?.sourceValue === 'string' && /^(0|[1-9]\d*)$/.test(evidence.sourceValue)
      ? Number(evidence.sourceValue) : evidence?.sourceValue;
    if (lock.source !== 'understat' || evidence?.provider !== lock.source || lock.match_id !== row.match_id
      || evidence?.field !== lock.field || !match || match.isResult !== true || resultTime !== kickoff
      || row.match_id !== `understat_${evidence.matchId}` || String(evidence.matchId) !== String(match.id)
      || !hashId(lock.evidence_sha256) || sha256(lock.evidence_json) !== lock.evidence_sha256
      || !score(lock.value) || value !== lock.value || String(match.goals?.[side]) !== String(value)
      || !(kickoff < recorded && decided < recorded)) {
      return { reason: 'goal_lock_provenance_unverified' };
    }
    if (recorded > cutoff) return { reason: 'goal_lock_after_cutoff' };
    const currentMatchHash = hash(match);
    if (matchHash && matchHash !== currentMatchHash) return { reason: 'goal_locks_source_payload_mismatch' };
    matchHash = currentMatchHash;
    verified[lock.field] = lock;
    publishedAt = Math.max(publishedAt, recorded);
  }
  if (!verified.home_goals || !verified.away_goals) return { reason: 'both_preregistered_goal_locks_required' };
  const evidenceHashes = [verified.home_goals.evidence_sha256, verified.away_goals.evidence_sha256];
  return { outcome: { id: hash(evidenceHashes), matchId: row.match_id, kickoffAt: iso(kickoff), source: 'understat',
    observedAt: iso(publishedAt), recordedAt: iso(publishedAt), availabilityBasis: 'final_observations.recorded_at',
    evidenceHashes, homeGoals: verified.home_goals.value, awayGoals: verified.away_goals.value } };
}

async function exportAudit(client, scope, cutoff, resultSource) {
  if (resultSource !== 'understat') fail('explicit_understat_result_source_required');
  const observations = scope.observations, outcomes = [], excludedOutcomes = {};
  if (observations.length) {
    const matchIds = observations.map(item => item.row.match_id);
    const db = readOnlyClient(client);
    const { rows } = await db.execute({ sql: `SELECT match_id,field,value,source,evidence_json,evidence_sha256,recorded_at
      FROM final_observations WHERE match_id IN (SELECT value FROM json_each(?))
      AND field IN ('home_goals','away_goals') AND source=? ORDER BY match_id,field`, args: [JSON.stringify(matchIds), resultSource] });
    const byMatch = new Map();
    for (const row of rows) {
      const locks = byMatch.get(row.match_id) ?? [];
      locks.push(row); byMatch.set(row.match_id, locks);
    }
    for (const observation of observations) {
      const result = verifiedFinalGoals(observation, byMatch.get(observation.row.match_id) ?? [], cutoff);
      if (result.reason) count(excludedOutcomes, result.reason);
      else outcomes.push(result.outcome);
    }
  }
  return { schemaVersion: AUDIT, runId: scope.runId, cutoff: iso(cutoff), resultSource, readOnly: true,
    observations: observations.map(item => item.packet), provenance: observations.map(item => item.provenance), outcomes,
    coverage: { fixtures: scope.fixtures, excludedFixtures: scope.excludedFixtures, excludedOutcomes } };
}

const semanticKey = quote => JSON.stringify([quote.market, quote.side, quote.line ?? null, quote.team ?? null, quote.playerId ?? null]);
const equalNumber = (a, b) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= 1e-10;
const exactQuote = (q, item) => record(q) && record(item)
  && q.selection === item.selection && q.bookmaker === item.bookmakerName && q.odds === item.bookmakerOdds;

function freshCandidate(row, now) {
  return now < utc(row.kickoffAt) && now - utc(row.quote.updatedAt) <= QUOTE_MAX_AGE_MS;
}

function decisionWeek(row) {
  const date = new Date(row.decisionAt);
  date.setUTCDate(date.getUTCDate() - (date.getUTCDay() + 6) % 7);
  return date.toISOString().slice(0, 10);
}

function candidateRows(observation, at, excludedRows, diagnosticOnlyRows) {
  const { row, snapshot, packet, kickoff, observed, captured, decided } = observation;
  const forecast = snapshot.forecasts?.A;
  for (const board of packet.boards) {
    if (!Array.isArray(board?.rows)) continue;
    for (const stage of board.rows) {
      if (board.kind !== 'aggregate') count(diagnosticOnlyRows, 'bookmaker_board');
      else if (!Number.isSafeInteger(stage?.canonicalRank)) {
        const status = ['prefilter_only', 'not_evaluated', 'eligible_opportunity', 'emitted_opportunity', 'canonical_selected'];
        count(diagnosticOnlyRows, status.includes(stage?.status) ? stage.status : 'unrecognized_stage_row');
      }
    }
  }
  const aggregate = packet.boards.filter(board => board?.kind === 'aggregate');
  if (!Array.isArray(forecast?.ranked)) { count(excludedRows, 'ranked_forecast_absent'); return []; }
  const board = aggregate[0], forecastAt = utc(forecast.asOf);
  if (aggregate.length !== 1 || !Array.isArray(board.rows) || !modelIdentity(board.model) || !modelIdentity(forecast.model)
    || !['version', 'codeHash', 'configHash', 'stateHash'].every(key => board.model[key] === forecast.model[key])
    || board.model.version !== row.model_version || utc(board.asOf) !== forecastAt
    || !(forecastAt <= utc(board.inferredAt) && utc(board.inferredAt) <= observed)) {
    for (const _ of forecast.ranked) count(excludedRows, 'aggregate_ranked_identity_unverified');
    return [];
  }
  const ranked = [], used = new Set(), shared = snapshot.quoteSnapshots?.A;
  for (const [rank, item] of forecast.ranked.entries()) {
    let reason;
    if (!record(item)) { count(excludedRows, 'ranked_candidate_invalid'); continue; }
    const candidates = board.rows.filter(stage => exactQuote(stage?.quote, item));
    const stage = candidates[0], quote = stage?.quote, warnings = item.dataWarnings;
    const probability = item.ourProbability / 100, ev = item.expectedValue / 100;
    const updated = utc(quote?.updatedAt), quoteCaptured = utc(quote?.capturedAt);
    const selectionKey = quote && semanticKey(quote);
    if (!(at < kickoff) || Number(row.fixture_unplayed) !== 1) reason = 'fixture_started_or_result_present';
    else if (utc(row.current_kickoff_at) !== kickoff) reason = 'fixture_kickoff_changed';
    else if (candidates.length !== 1 || stage.market !== quote.market || stage.selection !== item.selection || stage.canonicalRank !== rank + 1
      || !['canonical_selected', 'eligible_opportunity'].includes(stage.status)
      || !equalNumber(stage.probabilities?.decision, probability)) reason = 'ranked_stage_binding_unverified';
    else if (!Array.isArray(shared) || !shared.some(other => exactQuote(other, item)
      && hash(pick(other, QUOTE_FIELDS)) === hash(pick(quote, QUOTE_FIELDS)))) reason = 'shared_bookmaker_quote_unverified';
    else if (quote.source !== 'odds_api' || quote.priceType !== 'prematch' || quote.timestampEvidence !== 'provider_update'
      || quote.usedSyntheticOdds === true || typeof quote.bookmaker !== 'string' || !quote.bookmaker.trim()
      || !Number.isFinite(quote.odds) || quote.odds <= 1 || !id(quote.market) || !id(quote.selection) || !id(quote.side)
      || ![null, undefined, 'home', 'away'].includes(quote.team) || quote.playerId != null
      || quote.line != null && !Number.isFinite(quote.line)) reason = 'real_prematch_quote_required';
    else if (!(updated <= quoteCaptured && quoteCaptured <= forecastAt && decided <= at)) reason = 'ranked_quote_timeline_unverified';
    else if (at - updated > QUOTE_MAX_AGE_MS) reason = 'provider_quote_expired';
    else if (!Number.isFinite(item.ourProbability) || !(probability > 0 && probability < 1)
      || !Number.isFinite(item.expectedValue) || !(ev > 0) || !CONFIDENCE.includes(item.confidence)
      || !Array.isArray(warnings) || !warnings.every(warning => typeof warning === 'string')) reason = 'ranked_evidence_incomplete';
    else if (used.has(selectionKey)) reason = 'duplicate_semantic_selection';
    if (reason) { count(excludedRows, reason); continue; }
    used.add(selectionKey);
    ranked.push({ ...observation.provenance, rowId: `candidate:${row.input_id}:${selectionKey}`,
      family: 'A', cohort: 'ranked_candidate', originInputId: row.origin_input_id, originDecisionId: row.origin_decision_id,
      modelVersion: row.model_version, forecastAt: iso(forecastAt), observedAt: iso(observed), inputCapturedAt: iso(captured),
      market: quote.market, selection: item.selection, selectionKey, rank: rank + 1, probability, ev, confidence: item.confidence,
      qualityEvidence: pick(item, QUALITY_FIELDS), quote: pick(quote, QUOTE_FIELDS),
      flags: ['verified_goal_outcome_unavailable'], currentRuntimeQuotePolicyReasonAtDecision: null });
  }
  return ranked;
}

function exportCandidates(scope, extractedAt) {
  const excludedRows = {}, diagnosticOnlyRows = {};
  const rows = scope.observations.flatMap(item => candidateRows(item, extractedAt, excludedRows, diagnosticOnlyRows));
  if (new Set(rows.map(decisionWeek)).size > 1) fail('ranked_candidates_cross_utc_weeks');
  const candidates = { schemaVersion: SHADOW, family: 'A', extractedAt: iso(extractedAt), probabilityUnit: 'fraction_0_1',
    evUnit: 'return_fraction', runId: scope.runId, readOnly: true, rows,
    coverage: { fixtures: scope.fixtures, excludedFixtures: scope.excludedFixtures, excludedRows, diagnosticOnlyRows } };
  return candidates;
}

function writeExclusive(output, document, validate) {
  const target = resolve(output), directory = dirname(target);
  mkdirSync(directory, { recursive: true });
  const pending = join(directory, `.nightly-shadow-${randomUUID()}.tmp`);
  try {
    writeFileSync(pending, JSON.stringify(document, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    validate?.();
    linkSync(pending, target);
  } catch (error) {
    if (error.code === 'EEXIST') fail('export_output_exists');
    throw error;
  } finally { rmSync(pending, { force: true }); }
}

function parseArgs(argv) {
  const [mode, ...flags] = argv, values = new Map();
  if (!['candidates', 'audit'].includes(mode)) fail('export_mode_required');
  const allowed = ['--run-id', '--out', ...(mode === 'audit' ? ['--cutoff', '--result-source'] : [])];
  for (let index = 0; index < flags.length; index += 2) {
    const [key, value] = flags.slice(index, index + 2);
    if (!allowed.includes(key) || values.has(key) || typeof value !== 'string' || !value.trim() || value.startsWith('--')) {
      fail('invalid_export_arguments');
    }
    values.set(key, value);
  }
  const runId = values.get('--run-id'), out = values.get('--out'), cutoff = utc(values.get('--cutoff'));
  const resultSource = values.get('--result-source');
  if (!id(runId) || !out || mode === 'audit' && (!Number.isFinite(cutoff) || resultSource !== 'understat')) fail('invalid_export_arguments');
  return { mode, runId, out, cutoff, resultSource };
}

async function main(argv = process.argv.slice(2), options = {}) {
  const { mode, runId, out, cutoff, resultSource } = parseArgs(argv);
  const env = options.env ?? process.env, clock = options.clock ?? Date.now, log = options.log ?? console.log;
  if (mode === 'audit' && cutoff > clock()) fail('audit_cutoff_in_future');
  let client = options.client;
  if (!client) {
    if (!env.TURSO_DATABASE_URL?.trim() || !env.TURSO_WATCHDOG_READONLY_TOKEN?.trim()) fail('read_only_database_configuration_required');
    client = require('@libsql/client').createClient({ url: env.TURSO_DATABASE_URL.trim(), authToken: env.TURSO_WATCHDOG_READONLY_TOKEN.trim() });
  }
  try {
    const scope = await loadObservations(client, runId, mode === 'audit' ? cutoff : clock(), { candidateSnapshots: mode === 'candidates' });
    const document = mode === 'audit' ? await exportAudit(client, scope, cutoff, resultSource) : exportCandidates(scope, clock());
    const report = { mode, runId, rows: document.rows?.length ?? document.observations.length,
      ...(document.outcomes ? { outcomes: document.outcomes.length } : {}), coverage: document.coverage };
    if (mode === 'candidates' && !document.rows.length) {
      log(JSON.stringify(report));
      fail('no_fresh_ranked_candidates');
    }
    writeExclusive(out, document, mode === 'candidates' ? () => {
      const now = clock();
      if (now < utc(document.extractedAt) || !document.rows.every(row => freshCandidate(row, now))) fail('candidate_expired_before_publication');
    } : undefined);
    log(JSON.stringify(report));
    return document;
  } finally { if (!options.client) await client.close(); }
}

module.exports = { main, loadObservations, exportAudit, exportCandidates };
if (require.main === module) main().catch(error => {
  console.error(JSON.stringify({ ok: false, code: /^[a-z][a-z0-9_]{0,80}$/.test(error.code ?? '') ? error.code : 'nightly_shadow_export_failed' }));
  process.exitCode = 1;
});
