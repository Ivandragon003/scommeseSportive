'use strict';

const { spawnSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { hashCanonical } = require('../../scripts/model-a-shadow-dedup');
const { ARCHIVE_SHA, POLICY_SHA, LEAGUES, count, fail, hash, historyGuardKey, historyRow, id, iso,
  loadTrackedAdmission, sha, utc } = require('./source.cjs');
const contract = require('./feature-contract.json');

const SCHEMA = 'a1-monthly-sufficient-statistics-v1';
const FAMILIES = ['shots', 'shots_on_target'];
const GUARD_BYTES = 16;
const PATH = join(__dirname, 'frozen-checkpoint.json');
const PIN = '2ca895b0b693f9286e48137911f6f6ad9561175470e2c648af138c8eb471851e';
const programPath = script => join(__dirname, script);
const normalizedSourceSha = script => sha(readFileSync(programPath(script), 'utf8').replace(/\r\n/g, '\n'));

function runFitProgram(script, payload, python = process.env.A_SHADOW_PYTHON || 'python', args = []) {
  const { status, stdout } = spawnSync(python, ['-B', programPath(script), ...args], {
    input: JSON.stringify(payload), encoding: 'utf8', windowsHide: true, timeout: 60000, maxBuffer: 8 * 1024 * 1024,
  });
  if (status !== 0) fail('monthly_fit_runtime_failed');
  try { return JSON.parse(stdout); } catch { fail('monthly_fit_output_invalid'); }
}

function packGuards(ids) {
  const hashes = [...ids].map(historyGuardKey).sort();
  if (new Set(hashes).size !== hashes.length) fail('archive_guard_digest_collision');
  return Buffer.from(hashes.join(''), 'hex').toString('base64');
}

function readGuards(encoded) {
  if (typeof encoded !== 'string') fail('checkpoint_archive_guards_invalid');
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.toString('base64') !== encoded || bytes.length % GUARD_BYTES !== 0) fail('checkpoint_archive_guards_invalid');
  const guards = new Set();
  let previous = '';
  for (let offset = 0; offset < bytes.length; offset += GUARD_BYTES) {
    const key = bytes.subarray(offset, offset + GUARD_BYTES).toString('hex');
    if (key <= previous) fail('checkpoint_archive_guards_invalid');
    guards.add(key); previous = key;
  }
  return guards;
}

function buildCheckpoint(archive, python) {
  const { canonicalIdentity, named } = loadTrackedAdmission(), { policy, rows, ids } = archive;
  const anchorAt = iso(policy.cutoff);
  const lastArchiveKickoffDay = rows.reduce((latest, row) => {
    const day = row.kickoffAt.slice(0, 10);
    return day > latest ? day : latest;
  }, '');
  if (!(lastArchiveKickoffDay < anchorAt.slice(0, 10))) fail('archive_checkpoint_identity_boundary_unverified');
  const leagues = runFitProgram('checkpoint.py', { history: rows.map(historyRow), anchorAt,
    configuration: contract.configuration }, python, ['build']);
  const archiveOnlyExclusions = [...policy.named].filter(id => !named.has(id));
  const unsigned = {
    schemaVersion: SCHEMA, anchorAt, lastArchiveKickoffDay, configurationHash: contract.featureConfigurationHash,
    archiveSha256: ARCHIVE_SHA, admittedRows: ids.size, admissionPolicy: { admissionPolicySha256: POLICY_SHA, ...canonicalIdentity },
    builderSourceSha256: { checkpoint: normalizedSourceSha('checkpoint.py'), fit: normalizedSourceSha('fit.py') },
    teamAliasMapping: policy.aliases, archiveGuardMethod: 'sorted_first_128_bits_of_domain_separated_sha256',
    admittedIdGuards: packGuards(ids), additionalExclusionGuards: packGuards(archiveOnlyExclusions), leagues,
  };
  return { ...unsigned, contentSha256: hashCanonical(unsigned) };
}

function verifyLeagueStates(checkpoint) {
  const nonnegative = v => typeof v === 'number' && Number.isFinite(v) && v >= 0;
  if (Object.keys(checkpoint.leagues ?? {}).length !== Object.keys(LEAGUES).length) fail('checkpoint_league_state_invalid');
  for (const league of Object.keys(LEAGUES)) {
    const states = checkpoint.leagues[league];
    if (Object.keys(states ?? {}).length !== FAMILIES.length) fail('checkpoint_league_state_invalid');
    for (const family of FAMILIES) {
      const state = states[family], tuples = Object.entries(state?.teams ?? {});
      if (!state || !count(state.nLeague) || state.nLeague < contract.configuration.minimumCompleteLeagueMatches
        || state.nLeague > checkpoint.admittedRows || !hash(state.trainingIdsSha256) || !hash(state.trainingPrefixSha256)
        || !(utc(state.trainingAvailableThrough) <= utc(checkpoint.anchorAt)) || !(state.weight > 0)
        || ![state.weight, state.weightedHome, state.weightedAway].every(nonnegative)
        || tuples.some(([key, tuple]) => !hash(key) || !Array.isArray(tuple) || tuple.length !== 3
          || !count(tuple[0]) || tuple[0] < 1 || tuple[0] > state.nLeague || !(tuple[1] > 0)
          || !tuple.slice(1).every(nonnegative))
        || tuples.reduce((sum, [, tuple]) => sum + tuple[0], 0) !== 2 * state.nLeague) fail('checkpoint_league_state_invalid');
    }
  }
}

function loadCheckpoint(path = PATH) {
  const checkpoint = JSON.parse(readFileSync(path, 'utf8'));
  const { contentSha256, ...unsigned } = checkpoint ?? {};
  const tracked = loadTrackedAdmission();
  if (checkpoint?.schemaVersion !== SCHEMA || contentSha256 !== PIN || hashCanonical(unsigned) !== PIN
    || checkpoint.archiveSha256 !== ARCHIVE_SHA || checkpoint.configurationHash !== contract.featureConfigurationHash
    || !Number.isFinite(utc(checkpoint.anchorAt))
    || !/^\d{4}-\d{2}-\d{2}$/.test(checkpoint.lastArchiveKickoffDay)
    || !(checkpoint.lastArchiveKickoffDay < checkpoint.anchorAt.slice(0, 10))
    || checkpoint.archiveGuardMethod !== 'sorted_first_128_bits_of_domain_separated_sha256'
    || checkpoint.builderSourceSha256?.checkpoint !== normalizedSourceSha('checkpoint.py')
    || checkpoint.builderSourceSha256?.fit !== normalizedSourceSha('fit.py')
    || hashCanonical(checkpoint.admissionPolicy) !== hashCanonical({ admissionPolicySha256: POLICY_SHA, ...tracked.canonicalIdentity })
    || Object.entries(checkpoint.teamAliasMapping ?? {}).some(([from, to]) => !id(from) || !id(to))) {
    fail('checkpoint_content_or_source_pin_mismatch');
  }
  verifyLeagueStates(checkpoint);
  const ids = readGuards(checkpoint.admittedIdGuards), namedGuards = readGuards(checkpoint.additionalExclusionGuards);
  if (ids.size !== checkpoint.admittedRows || [...namedGuards].some(key => ids.has(key))) fail('checkpoint_archive_guards_invalid');
  const policy = { named: tracked.named, namedGuards, aliases: checkpoint.teamAliasMapping,
    cutoff: utc(checkpoint.anchorAt), identity: checkpoint.admissionPolicy };
  // The checkpoint's latest kickoff day strictly precedes the extension's first permissible day.
  return { checkpoint, policy, ids: { has: id => ids.has(historyGuardKey(id)) }, identities: new Set() };
}

function fitCheckpoint(checkpoint, history, targets, python) {
  const value = runFitProgram('checkpoint.py', { checkpoint, history: history.map(historyRow), targets,
    configuration: contract.configuration }, python);
  if (!Array.isArray(value) || value.length !== targets.length) fail('monthly_fit_output_invalid');
  return value;
}

module.exports = { buildCheckpoint, fitCheckpoint, loadCheckpoint, normalizedSourceSha, runFitProgram };
