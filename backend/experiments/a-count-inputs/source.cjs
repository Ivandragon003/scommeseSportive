'use strict';

const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { hashCanonical } = require('../../scripts/model-a-shadow-dedup');

const ARCHIVE_SHA = 'c7bd2af60b9dfeafce662117ba01fe36023df6b2ae6573eac846de4753cf2a78';
const POLICY_SHA = 'fb36f1534891a7e2052b604eaafb12c8239f80412f6ecfa4c11b02e7cb052b42';
const LEAGUES = { 'Premier League': 'E0', 'Bundesliga': 'D1', 'La Liga': 'SP1', 'Ligue 1': 'F1', 'Serie A': 'I1' };
const COUNT_FIELDS = {
  home_shots: ['homeShots', 'homeTotalShots'], away_shots: ['awayShots', 'awayTotalShots'],
  home_shots_on_target: ['homeShotsOnTarget'], away_shots_on_target: ['awayShotsOnTarget'],
};
const GOAL_FIELDS = ['home_goals', 'away_goals'];
const HOUR = 3600000;
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const historyGuardKey = matchId => sha(`a1-archive-admission-guard-v1:${matchId}`).slice(0, 32);
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const matchId = value => typeof value === 'string' && /^understat_[1-9]\d*$/.test(value);
const id = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value);
const count = value => Number.isSafeInteger(value) && value >= 0;
const iso = value => new Date(value).toISOString();
const fail = code => { throw Object.assign(new Error(code), { code }); };

function utc(value, sqlite = false) {
  if (typeof value !== 'string') return NaN;
  const normal = sqlite && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value) ? value.replace(' ', 'T') + 'Z' : value;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|\+00:00)$/.test(normal)) return NaN;
  const timestamp = Date.parse(normal);
  return Number.isFinite(timestamp) && iso(timestamp).slice(0, 19) === normal.slice(0, 19) ? timestamp : NaN;
}

function excluded(policy, id) {
  if (policy.named.has(id) || policy.namedGuards?.has(historyGuardKey(id))) return 'protected_or_quarantined';
  if (createHash('sha256').update(`prospective-residual-v1:${id}`).digest().readUInt32BE(0) % 100 >= 80) {
    return 'protected_future_partition';
  }
  return null;
}

function loadTrackedAdmission() {
  const original = readFileSync(join(__dirname, '../../src/research/original-holdout-policy.json'));
  const quarantine = readFileSync(join(__dirname, '../../src/research/challenger-data-quarantine.json'));
  const holdoutDocument = JSON.parse(original), quarantineDocument = JSON.parse(quarantine);
  return {
    named: new Set([...holdoutDocument.protectedOriginalFinalMatchIds, ...quarantineDocument.entries.map(row => row.matchId)]),
    identity: { originalHoldoutSha256: sha(original), quarantineSha256: sha(quarantine) },
    canonicalIdentity: { originalHoldoutSha256: hashCanonical(holdoutDocument), quarantineSha256: hashCanonical(quarantineDocument) },
  };
}

function loadArchive(directory) {
  function pinned(name, digest) {
    const bytes = readFileSync(join(directory, name));
    if (sha(bytes) !== digest) fail('private_archive_pin_mismatch');
    return JSON.parse(bytes.toString('utf8'));
  }
  const source = pinned('admission-policy.json', POLICY_SHA);
  const tracked = loadTrackedAdmission();
  const policy = { named: new Set([...Object.values(source.exclusions_by_reason).flat(), ...tracked.named]),
    aliases: source.team_aliases, cutoff: utc(source.archive_cutoff),
    identity: { admissionPolicySha256: POLICY_SHA, ...tracked.identity } };
  const rows = pinned('admitted-matches.json', ARCHIVE_SHA);
  const ids = new Set(), identities = new Set();
  for (const row of rows) {
    const kickoff = utc(row.kickoffAt), available = utc(row.resultAvailableAt), key = fixtureKey(row);
    if (!matchId(row.matchId) || !Object.hasOwn(LEAGUES, row.competition) || excluded(policy, row.matchId)
      || ids.has(row.matchId) || identities.has(key) || !id(row.homeTeamId) || !id(row.awayTeamId)
      || row.homeTeamId === row.awayTeamId || !(kickoff + 2 * HOUR <= available && available <= policy.cutoff)
      || !count(row.homeGoals) || !count(row.awayGoals)) fail('private_archive_admission_rejected');
    ids.add(row.matchId); identities.add(key);
  }
  return { policy, rows, ids, identities };
}

const fixtureKey = row => JSON.stringify([row.competition, row.kickoffAt.slice(0, 10), row.homeTeamId, row.awayTeamId]);

function historyRow(row) {
  return Object.fromEntries(['matchId', 'competition', 'homeTeamId', 'awayTeamId', 'kickoffAt', 'resultAvailableAt',
    'availabilityEvidence', 'sourceEvidenceSha256', 'homeTotalShots', 'awayTotalShots', 'homeShotsOnTarget', 'awayShotsOnTarget']
    .map(key => [key, row[key] ?? null]));
}

function verifiedExtension(match, locks, cutoff, policy) {
  const kickoff = utc(match.date, true), providerId = String(match.source_match_id);
  const observations = new Map(locks.map(lock => [lock.field, lock]));
  if (GOAL_FIELDS.some(field => !observations.has(field)) || observations.size !== locks.length) {
    return { reason: 'complete_source_locks_missing' };
  }
  let available = kickoff + 2 * HOUR, goalPayload, csvPayload, csvHash, firstLocalCount = false;
  const evidenceHashes = [], counts = {};
  for (const field of [...GOAL_FIELDS, ...Object.keys(COUNT_FIELDS)]) {
    const lock = observations.get(field);
    if (!lock) continue;
    if (Number(lock.source_conflict) === 1) return { reason: 'source_lock_conflicted' };
    if (lock.match_id !== match.match_id || !count(lock.value) || !hash(lock.evidence_sha256) || typeof lock.evidence_json !== 'string'
      || sha(lock.evidence_json) !== lock.evidence_sha256) return { reason: 'source_lock_unverified' };
    const recorded = utc(lock.recorded_at, true);
    if (!(kickoff < recorded && recorded < cutoff)) return { reason: 'source_lock_outside_prefix' };
    let evidence;
    try { evidence = JSON.parse(lock.evidence_json); } catch { return { reason: 'source_lock_unverified' }; }
    if (String(evidence?.matchId) !== (GOAL_FIELDS.includes(field) ? providerId : match.match_id)
      || evidence?.field !== field || evidence.provider !== lock.source) return { reason: 'source_lock_unverified' };
    if (GOAL_FIELDS.includes(field)) {
      const source = evidence.match, side = field === 'home_goals' ? 'h' : 'a';
      if (lock.source !== 'understat' || source?.isResult !== true || String(source.id) !== providerId
        || utc(source.datetime, true) !== kickoff || !id(String(match.home_provider_team_id ?? ''))
        || !id(String(match.away_provider_team_id ?? ''))
        || String(source.h?.id) !== String(match.home_provider_team_id) || String(source.a?.id) !== String(match.away_provider_team_id)
        || String(source.goals?.[side]) !== String(lock.value) || String(evidence.sourceValue) !== String(lock.value)
        || goalPayload && goalPayload !== hashCanonical(source)) return { reason: 'source_final_identity_unverified' };
      goalPayload = hashCanonical(source);
    } else {
      const row = evidence.row, acquired = utc(evidence.acquiredAt), proofAcquired = utc(lock.csv_acquired_at);
      const [sourceField, outputField = sourceField] = COUNT_FIELDS[field];
      if (lock.source !== 'football_data_csv' || evidence.code !== LEAGUES[match.competition]
        || !hash(evidence.csvSha256) || lock.csv_source_sha256 !== evidence.csvSha256
        || !(kickoff < proofAcquired && proofAcquired <= acquired && acquired <= recorded)
        || evidence.value !== lock.value || row?.[sourceField] !== lock.value || row.date !== iso(kickoff).slice(0, 10)
        || row.homeGoals !== observations.get('home_goals')?.value || row.awayGoals !== observations.get('away_goals')?.value
        || csvPayload && (csvHash !== evidence.csvSha256 || csvPayload !== hashCanonical(row))) {
        return { reason: 'source_counts_identity_unverified' };
      }
      csvPayload = hashCanonical(row);
      csvHash = evidence.csvSha256;
      counts[outputField] = lock.value;
      firstLocalCount ||= lock.first_local_observation === true;
    }
    available = Math.max(available, recorded);
    evidenceHashes.push(lock.evidence_sha256);
  }
  if (!(available < cutoff) || counts.homeShotsOnTarget > counts.homeTotalShots || counts.awayShotsOnTarget > counts.awayTotalShots) {
    return { reason: 'source_counts_outside_prefix_or_incoherent' };
  }
  const missingFamilies = [];
  for (const [family, fields] of Object.entries({ shots: ['homeTotalShots','awayTotalShots'],
    shots_on_target: ['homeShotsOnTarget','awayShotsOnTarget'] })) {
    if (fields.every(field => count(counts[field]))) continue;
    missingFamilies.push(family);
    for (const field of fields) delete counts[field];
  }
  if (missingFamilies.length === 2) return { reason: 'complete_source_locks_missing' };
  return { row: { matchId: match.match_id, competition: match.competition, kickoffAt: iso(kickoff),
    homeTeamId: policy.aliases[match.home_team_id] ?? match.home_team_id,
    awayTeamId: policy.aliases[match.away_team_id] ?? match.away_team_id,
    resultAvailableAt: iso(available), availabilityEvidence: firstLocalCount
      ? 'persisted_final_and_first_local_count_observations' : 'persisted_final_and_count_observations',
    sourceEvidenceSha256: hashCanonical([...evidenceHashes, csvHash]), ...counts }, missingFamilies };
}

// Normalize the new append-only local evidence for the same final/count
// validation. The record's original timestamp and receipt are part of its hash.
async function loadFirstLocalCounts(db, ids, grouped, candidates, cutoff, sourceRows) {
  const { matchKey, parseFootballDataCsv } = require('../../dist/services/FootballDataService');
  const boundary = iso(cutoff);
  const { rows } = await db.execute({ sql: `SELECT o.*,
    EXISTS (SELECT 1 FROM final_observation_conflicts c WHERE c.match_id=o.match_id AND c.field=o.field
      AND julianday(c.recorded_at) < julianday(?)) AS source_conflict
    FROM model_a_shot_field_observations o JOIN nightly_csv_attempts a
      ON a.id=o.attempt_id AND a.season=o.season_start AND a.requested_at=o.requested_at AND a.finished_at=o.finished_at
      AND a.status IN ('success','partial')
    JOIN nightly_csv_snapshots s ON s.attempt_id=o.attempt_id AND s.code=o.code AND s.sha256=o.source_sha256
      AND s.acquired_at=o.acquired_at
    WHERE o.match_id IN (SELECT value FROM json_each(?))
      AND julianday(o.first_observed_at) < julianday(?) ORDER BY o.match_id,o.field`,
  args: [boundary, JSON.stringify(ids), boundary] });
  for (const proof of rows) {
    const match = candidates.get(proof.match_id).row, group = grouped.get(proof.match_id) ?? [];
    if (group.some(lock => lock.field === proof.field)) continue;
    const kickoff = utc(match.date, true), requested = utc(proof.requested_at), acquired = utc(proof.acquired_at);
    const finished = utc(proof.finished_at), firstObserved = utc(proof.first_observed_at);
    const csvHash = proof.source_sha256, scope = Number(proof.season_start);
    if (!Object.hasOwn(COUNT_FIELDS, proof.field) || !hash(csvHash) || proof.code !== LEAGUES[match.competition]
      || utc(proof.kickoff_at, true) !== kickoff || proof.provider_published_at !== null
      || !Number.isInteger(scope) || match.date.slice(0, 10) < `${scope}-07-01`
      || match.date.slice(0, 10) >= `${scope + 1}-07-01`
      || !(kickoff < acquired && requested <= acquired && acquired <= finished && requested < finished
        && finished <= firstObserved && firstObserved < cutoff)
      || !count(proof.value) || match[proof.field] !== proof.value) continue;
    if (!sourceRows.has(csvHash)) {
      const { rows: bodies } = await db.execute({ sql: `SELECT csv FROM final_observation_sources
        WHERE sha256=? AND source='football_data_csv'`, args: [csvHash] });
      const csv = bodies[0]?.csv;
      const indexed = new Map();
      if (typeof csv === 'string' && sha(csv) === csvHash) for (const row of parseFootballDataCsv(csv)) {
        const key = matchKey(row.date, row.homeTeam, row.awayTeam);
        indexed.set(key, indexed.has(key) ? null : row);
      }
      sourceRows.set(csvHash, indexed);
    }
    const row = sourceRows.get(csvHash).get(matchKey(match.date, match.home_team_name ?? '', match.away_team_name ?? ''));
    if (!row || row[COUNT_FIELDS[proof.field][0]] !== proof.value) continue;
    const evidence = JSON.stringify({ provider: 'football_data_csv', matchId: proof.match_id, field: proof.field,
      value: proof.value, row, code: proof.code, csvSha256: csvHash, acquiredAt: proof.acquired_at,
      firstLocalObservation: { kickoffAt: proof.kickoff_at, attemptId: proof.attempt_id, seasonStart: scope,
        requestedAt: proof.requested_at, finishedAt: proof.finished_at, firstObservedAt: proof.first_observed_at } });
    group.push({ match_id: proof.match_id, field: proof.field, value: proof.value, source: 'football_data_csv',
      evidence_json: evidence, evidence_sha256: sha(evidence), recorded_at: proof.first_observed_at,
      csv_source_sha256: csvHash, csv_acquired_at: proof.acquired_at, source_conflict: proof.source_conflict,
      first_local_observation: true });
    grouped.set(proof.match_id, group);
  }
}

async function loadExtension(db, archive, competition, cutoff, targetIds) {
  const stats = {};
  const withheld = reason => { stats[reason] = (stats[reason] ?? 0) + 1; };
  const { rows } = await db.execute({ sql: `SELECT m.match_id,m.date,m.source_match_id,m.competition,m.home_team_id,m.away_team_id,
    m.home_team_name,m.away_team_name,m.home_shots,m.away_shots,m.home_shots_on_target,m.away_shots_on_target,
    h.source_team_id AS home_provider_team_id,a.source_team_id AS away_provider_team_id FROM matches m
    LEFT JOIN teams h ON h.team_id=m.home_team_id LEFT JOIN teams a ON a.team_id=m.away_team_id
    WHERE m.source='understat' AND m.competition=? AND julianday(m.date) > julianday(?)
      AND julianday(m.date) < julianday(?) ORDER BY m.date,m.match_id`,
  args: [competition, iso(archive.policy.cutoff), iso(cutoff - 2 * HOUR)] });
  const candidates = new Map();
  const memberships = new Map();
  for (const row of rows) {
    const kickoff = utc(row.date, true), hasTeamIds = id(row.home_team_id) && id(row.away_team_id);
    if (!matchId(row.match_id) || row.match_id !== `understat_${row.source_match_id}`
      || !Number.isFinite(kickoff) || !hasTeamIds || row.home_team_id === row.away_team_id) {
      withheld('history_identity_unverified'); continue;
    }
    const identity = fixtureKey({ competition, kickoffAt: iso(kickoff),
      homeTeamId: archive.policy.aliases[row.home_team_id] ?? row.home_team_id,
      awayTeamId: archive.policy.aliases[row.away_team_id] ?? row.away_team_id });
    const group = memberships.get(identity) ?? [];
    group.push(row.match_id);
    memberships.set(identity, group);
    const exclusion = excluded(archive.policy, row.match_id);
    if (exclusion || archive.ids.has(row.match_id) || targetIds.has(row.match_id) || archive.identities.has(identity)) {
      withheld(exclusion ?? 'overlapping_history_identity'); continue;
    }
    candidates.set(row.match_id, { row, identity });
  }
  for (const { identity, row } of candidates.values()) {
    if (memberships.get(identity).length > 1) {
      candidates.delete(row.match_id); withheld('ambiguous_duplicate_history_fixture');
    }
  }
  const admitted = [], ids = [...candidates.keys()];
  const sourceRows = new Map();
  let firstLocalStorage;
  for (let offset = 0; offset < ids.length; offset += 40) {
    const { rows: proof } = await db.execute({ sql: `SELECT o.match_id,o.field,o.value,o.source,o.evidence_json,o.evidence_sha256,o.recorded_at,
      EXISTS (SELECT 1 FROM final_observation_conflicts c WHERE c.match_id=o.match_id AND c.field=o.field
        AND julianday(c.recorded_at) < julianday(?)) AS source_conflict,
      s.sha256 AS csv_source_sha256,s.acquired_at AS csv_acquired_at FROM final_observations o
      LEFT JOIN final_observation_sources s ON s.sha256=CASE WHEN json_valid(o.evidence_json) THEN
        json_extract(o.evidence_json,'$.csvSha256') ELSE NULL END AND s.source='football_data_csv'
      WHERE o.match_id IN (SELECT value FROM json_each(?)) AND o.field IN
        ('home_goals','away_goals','home_shots','away_shots','home_shots_on_target','away_shots_on_target')
        AND julianday(o.recorded_at) < julianday(?) ORDER BY o.match_id,o.field`,
    args: [iso(cutoff), JSON.stringify(ids.slice(offset, offset + 40)), iso(cutoff)] });
    const grouped = new Map();
    for (const lock of proof) {
      const group = grouped.get(lock.match_id) ?? [];
      group.push(lock);
      grouped.set(lock.match_id, group);
    }
    const missing = ids.slice(offset, offset + 40).filter(id => {
      const fields = new Set((grouped.get(id) ?? []).map(lock => lock.field));
      return GOAL_FIELDS.every(field => fields.has(field)) && Object.keys(COUNT_FIELDS).some(field => !fields.has(field));
    });
    if (missing.length) {
      firstLocalStorage ??= (await db.execute({ sql: `SELECT name FROM sqlite_master WHERE type='table' AND name IN
        ('model_a_shot_field_observations','nightly_csv_attempts','nightly_csv_snapshots','final_observation_sources')` })).rows.length === 4;
      if (firstLocalStorage) await loadFirstLocalCounts(db, missing, grouped, candidates, cutoff, sourceRows);
    }
    for (const id of ids.slice(offset, offset + 40)) {
      const result = verifiedExtension(candidates.get(id).row, grouped.get(id) ?? [], cutoff, archive.policy);
      if (result.reason) withheld(result.reason);
      else {
        admitted.push(result.row);
        for (const family of result.missingFamilies) withheld(`incomplete_source_${family}`);
      }
    }
  }
  return { admitted, candidateMatches: rows.length, withheld: stats };
}

module.exports = { ARCHIVE_SHA, POLICY_SHA, LEAGUES, count, excluded, fail, hash, historyGuardKey, historyRow,
  id, iso, loadArchive, loadExtension, loadTrackedAdmission, matchId, sha, utc, verifiedExtension };
