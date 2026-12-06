'use strict';

const assert = require('node:assert/strict');
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { test } = require('node:test');
const { gzipSync } = require('node:zlib');
const { hashCanonical } = require('../../scripts/model-a-shadow-dedup');
const { attachFit, fitHistory, produce, targetIdentity, writeExclusive } = require('./produce.cjs');
const { excluded, loadArchive, sha, verifiedExtension } = require('./source.cjs');
const { buildCheckpoint, fitCheckpoint, loadCheckpoint } = require('./checkpoint.cjs');

const ROOT = resolve(__dirname, '../../..');
const ARCHIVE = join(ROOT, 'artifacts/a-scientific-review/data');
const FIT = '2026-12-01T00:00:00.000Z';
const NOW = '2026-12-06T01:00:00.000Z';
const MATCH = 'understat_40001';
const KICKOFF = '2026-12-06T15:00:00.000Z';
const LEAGUE = 'Serie A';
const TEAMS = { homeTeamId: 'napoli', awayTeamId: 'como' };
const FORECAST = '2026-12-06T00:10:00.000Z';

function stageSource() {
  const identity = { matchId: MATCH, competition: LEAGUE, kickoffAt: KICKOFF };
  const snapshot = { match: identity, metadata: { forecast: { ...identity, ...TEAMS } }, forecasts: { A: { asOf: FORECAST } } };
  const fixture = { ...identity, runId: 'nightly-1', inputId: 'input-1', forecastAt: FORECAST, inputHash: hashCanonical(snapshot) };
  const unsigned = { schemaVersion: 'model-a-nightly-shadow-observations-v1', family: 'A', readOnly: true, runId: fixture.runId,
    extractedAt: NOW, contentAvailability: 'technical_only', fixtures: [fixture],
    captureBindingSha256: hashCanonical({ runId: fixture.runId, fixtures: [fixture] }) };
  const targetRow = { match_id: MATCH, run_id: fixture.runId, status: 'COMPLETED', input_hash: fixture.inputHash,
    kickoff_at: KICKOFF, snapshot_json: JSON.stringify(snapshot), date: KICKOFF, competition: LEAGUE,
    home_team_id: TEAMS.homeTeamId, away_team_id: TEAMS.awayTeamId, fixture_unplayed: 1 };
  return { fixture, targetRow, stage: { ...unsigned, contentSha256: hashCanonical(unsigned) } };
}

function extensionProof() {
  const row = { date: '2026-11-24', homeGoals: 2, awayGoals: 1, homeShots: 10, awayShots: 9, homeShotsOnTarget: 5, awayShotsOnTarget: 4 };
  const match = { match_id: 'understat_40100', source_match_id: 40100, competition: LEAGUE,
    date: '2026-11-24T11:00:00.000Z', home_team_id: TEAMS.homeTeamId, away_team_id: TEAMS.awayTeamId,
    home_provider_team_id: 77, away_provider_team_id: 88 };
  const sourceMatch = { id: '40100', isResult: true, datetime: '2026-11-24 11:00:00',
    h: { id: '77' }, a: { id: '88' }, goals: { h: '2', a: '1' } };
  const acquiredAt = '2026-11-24T13:30:00.000Z', recorded_at = '2026-11-24 14:00:00', csvSha256 = 'f'.repeat(64);
  const create = (field, value, evidence) => {
    const evidence_json = JSON.stringify({ ...evidence, field });
    return { match_id: match.match_id, field, value, source: evidence.provider, evidence_json,
      evidence_sha256: sha(evidence_json), recorded_at, csv_source_sha256: csvSha256, csv_acquired_at: acquiredAt };
  };
  const locks = ['home_goals', 'away_goals'].map((field, index) => create(field, 2 - index, {
    provider: 'understat', matchId: sourceMatch.id, sourceValue: String(2 - index), match: sourceMatch,
  }));
  for (const [field, key] of Object.entries({ home_shots: 'homeShots', away_shots: 'awayShots',
    home_shots_on_target: 'homeShotsOnTarget', away_shots_on_target: 'awayShotsOnTarget' })) {
    locks.push(create(field, row[key], { provider: 'football_data_csv', code: 'I1', matchId: match.match_id,
      value: row[key], csvSha256, acquiredAt, row }));
  }
  return { match, locks };
}

test('withholds missing pinned archive without a database read and binds the immutable receipt', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'a1-mean-test-'));
  try {
    const { stage } = stageSource();
    const client = { execute() { assert.fail('database read without an archive'); } };
    const receipt = await produce(stage, { archiveDirectory: dir, clock: () => Date.parse(NOW), client });
    const { contentSha256, ...unsigned } = receipt;
    assert.equal(contentSha256, hashCanonical(unsigned));
    assert.equal(receipt.sourceStageInputContentSha256, stage.contentSha256);
    assert.equal(receipt.rigorousEligible, false);
    assert.deepEqual(receipt.fixtures, []);
    assert.deepEqual(receipt.rejected, [{ matchId: MATCH, reason: 'pinned_private_archive_missing' }]);
    const output = join(dir, 'receipt.json');
    writeExclusive(output, receipt);
    assert.deepEqual(JSON.parse(readFileSync(output)), receipt);
    assert.throws(() => writeExclusive(output, {}), { code: 'EEXIST' });
    await assert.rejects(produce({ ...stage, runId: 'changed' }, { archiveDirectory: dir, clock: () => Date.parse(NOW), client }),
      { code: 'stage_input_document_invalid' });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('links the immutable prematch snapshot and refuses changed fixture/team identities', async () => {
  const { fixture, targetRow } = stageSource();
  const evaluate = row => targetIdentity({ execute: async () => ({ rows: [row] }) }, fixture, {}, Date.parse(NOW));
  const { target } = await evaluate(targetRow);
  assert.equal(target.prematchSnapshotSha256, fixture.inputHash);
  assert.equal(target.fitCutoffAt, FIT);
  assert.equal(target.homeTeamId, TEAMS.homeTeamId);
  const mapped = await targetIdentity({ execute: async () => ({ rows: [targetRow] }) },
    fixture, { [TEAMS.homeTeamId]: 'normalized' }, Date.parse(NOW));
  assert.deepEqual(mapped.target.sourceTargetTeams, TEAMS);
  assert.equal(mapped.target.homeTeamId, 'normalized');
  assert.equal((await evaluate({ ...targetRow, home_team_id: 'changed' })).reason, 'committed_team_identity_unverified');
  assert.equal((await evaluate({ ...targetRow, fixture_unplayed: 0 })).reason, 'committed_fixture_identity_mismatch');
  assert.equal((await evaluate({ ...targetRow, snapshot_json: '{}' })).reason, 'committed_team_identity_unverified');
});

test('links the corrected A team IDs directly to the captured aggregate without a C forecast', async () => {
  const { fixture, targetRow } = stageSource();
  const boardId = 'aggregate-1', teams = { targetTeams: TEAMS };
  const packet = { schemaVersion: 'nightly-a-stages-v1', boards: [{ kind: 'aggregate', boardId, correctedSporting: teams }] };
  const bytes = Buffer.from(JSON.stringify(packet));
  const snapshot = { ...JSON.parse(targetRow.snapshot_json), metadata: { nightlyAStages: {
    schemaVersion: 'nightly-a-stages-envelope-v1', codec: 'gzip+base64', payload: gzipSync(bytes).toString('base64'),
    payloadSha256: sha(bytes), byteLength: bytes.length,
  } } };
  const inputHash = hashCanonical(snapshot);
  const bridgeFixture = { ...fixture, inputHash, correctedSporting: teams, aggregateBoardId: boardId, packetHash: hashCanonical(packet) };
  const db = { execute: async () => ({ rows: [{ ...targetRow, input_hash: inputHash, snapshot_json: JSON.stringify(snapshot) }] }) };
  const { target } = await targetIdentity(db, bridgeFixture, {}, Date.parse(NOW));
  assert.equal(target.homeTeamId, TEAMS.homeTeamId);
  const altered = { ...bridgeFixture, correctedSporting: { targetTeams: { ...TEAMS, homeTeamId: 'different' } } };
  assert.equal((await targetIdentity(db, altered, {}, Date.parse(NOW))).reason, 'committed_team_identity_unverified');
});

test('requires coherent pre-cutoff final and count locks from the original sources', () => {
  const { match, locks } = extensionProof(), cutoff = Date.parse(FIT), policy = { aliases: {} };
  const { row } = verifiedExtension(match, locks, cutoff, policy);
  assert.equal(row.homeTotalShots, 10);
  assert.equal(row.awayShotsOnTarget, 4);
  assert.equal(row.resultAvailableAt, '2026-11-24T14:00:00.000Z');
  assert.equal(verifiedExtension(match, locks.slice(1), cutoff, policy).reason, 'complete_source_locks_missing');
  assert.equal(verifiedExtension(match, locks, Date.parse(row.resultAvailableAt), policy).reason, 'source_lock_outside_prefix');
  assert.equal(verifiedExtension(match, [{ ...locks[0], evidence_json: '{}' }, ...locks.slice(1)], cutoff, policy).reason, 'source_lock_unverified');
  assert.equal(verifiedExtension(match, [{ ...locks[0], source_conflict: 1 }, ...locks.slice(1)], cutoff, policy).reason, 'source_lock_conflicted');
  assert.equal(verifiedExtension({ ...match, home_provider_team_id: 88 }, locks, cutoff, policy).reason, 'source_final_identity_unverified');
  const shotsOnly = verifiedExtension(match, locks.slice(0,4), cutoff, policy);
  assert.equal(shotsOnly.row.homeTotalShots, 10);
  assert.equal(shotsOnly.row.homeShotsOnTarget, undefined);
  assert.deepEqual(shotsOnly.missingFamilies, ['shots_on_target']);
  assert.equal(excluded({ named: new Set([MATCH]) }, MATCH), 'protected_or_quarantined');
});

test('fits the two count families on the same UTC monthly prefix, excluding late or unknown counts', () => {
  const { fixture } = stageSource();
  const target = { ...fixture, ...TEAMS, fitCutoffAt: FIT, prematchSnapshotSha256: fixture.inputHash };
  const base = { competition: LEAGUE, ...TEAMS, homeTotalShots: 12, awayTotalShots: 8, homeShotsOnTarget: 5, awayShotsOnTarget: 3,
    kickoffAt: '2026-11-24T12:00:00.000Z', resultAvailableAt: '2026-11-24T14:00:00.000Z' };
  const history = Array.from({ length: 300 }, (_, index) => ({ ...base, matchId: `understat_${50000 + index}` }));
  const late = { ...base, matchId: 'understat_60000', resultAvailableAt: FIT, homeTotalShots: 99 };
  const incomplete = { ...base, matchId: 'understat_60001', awayTotalShots: null, awayShotsOnTarget: null,
    sourceEvidenceSha256: 'a'.repeat(64) };
  const ordered = fitHistory(history, [target])[0];
  const mixed = fitHistory([late, incomplete, ...history.toReversed()], [target])[0];
  assert.deepEqual(ordered, mixed);
  const result = attachFit(target, mixed, 'b'.repeat(64), 'c'.repeat(64));
  assert.equal(result.a1CountMeans.fitHash, hashCanonical(result.a1CountMeans.fitSummary));
  assert.equal(result.a1CountMeans.shots.nLeague, 300);
  assert.ok(Math.abs(result.a1CountMeans.shots.total - 20) < 1e-12);
  assert.ok(Math.abs(result.a1CountMeans.shots_on_target.total - 8) < 1e-12);
  const altered = fitHistory([{ ...history[0], homeTotalShots: 13 }, ...history.slice(1)], [target])[0];
  assert.equal(altered.means.shots.trainingIdsSha256, ordered.means.shots.trainingIdsSha256);
  assert.notEqual(altered.means.shots.trainingPrefixSha256, ordered.means.shots.trainingPrefixSha256);
});

test('matches five original real A1 fits when the private development archive is available', t => {
  let archive, examples;
  try {
    archive = loadArchive(ARCHIVE);
    examples = JSON.parse(readFileSync(join(ROOT, 'artifacts/a-followup/features/historical-examples.json')));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    t.skip('private parity inputs are local-only'); return;
  }
  assert.equal(archive.rows.length, 11216);
  const entries = Object.entries(examples);
  assert.equal(entries.length, 5);
  const actual = fitHistory(archive.rows, entries.map(([, example]) => example.fitSummary));
  for (const [index, [, example]] of entries.entries()) {
    for (const family of ['shots', 'shots_on_target']) {
      const { fitHash, nLeague, home, away, total } = actual[index].means[family];
      assert.equal(fitHash, example[family].fitHash);
      assert.equal(nLeague, example[family].nLeague);
      for (const [field, actual] of Object.entries({ home, away, total })) {
        assert.ok(Math.abs(example[family][field] - actual) < 1e-8);
      }
    }
  }
});

test('hosted path combines the pinned checkpoint with new observed count locks using SELECT only', async () => {
  const { stage, targetRow } = stageSource(), { match, locks } = extensionProof();
  const missing = { ...match, match_id: 'understat_40101', source_match_id: 40101, date: '2026-11-28T15:00:00.000Z' };
  let includeLocks = true, extraMissing = false, selects = 0;
  const client = { execute: async ({ sql, args }) => {
    assert.match(sql, /^SELECT\b/); selects++;
    if (sql.includes('research_execution_inputs')) return { rows: [targetRow] };
    if (sql.includes('FROM matches')) return { rows: extraMissing ? [match, missing] : [match] };
    assert.match(sql, /FROM final_observations/);
    assert.deepEqual(args, [FIT, JSON.stringify(extraMissing ? [match.match_id, missing.match_id] : [match.match_id]), FIT]);
    return { rows: includeLocks ? locks : [] };
  } };
  const config = { clock: () => Date.parse(NOW), client };
  const receipt = await produce(stage, config);
  assert.equal(receipt.coverage.fitted, 1);
  assert.equal(receipt.coverage.history[0].laterAdmittedRows, 1);
  assert.equal(receipt.fixtures[0].a1CountMeans.fitCutoffAt, FIT);
  assert.equal(receipt.checkpointSha256, loadCheckpoint().checkpoint.contentSha256);
  assert.equal(selects, 4);
  extraMissing = true;
  const partial = await produce(stage, config);
  assert.deepEqual(partial.rejected, [{ matchId: MATCH, reason: 'immutable_recent_prefix_incomplete' }]);
  assert.equal(partial.coverage.history[0].laterAdmittedRows, 1);
  assert.deepEqual(partial.fixtures, []);
  extraMissing = false;
  includeLocks = false;
  const withheld = await produce(stage, config);
  assert.deepEqual(withheld.rejected, [{ matchId: MATCH, reason: 'immutable_recent_prefix_incomplete' }]);
  assert.deepEqual(withheld.coverage.history[0].historyGaps, { complete_source_locks_missing: 1 });
});

test('checkpoint verifies canonical pins and contains aggregate state without raw fixture identifiers', () => {
  const { checkpoint, ids } = loadCheckpoint();
  const json = JSON.stringify(checkpoint);
  assert.doesNotMatch(json, /understat_[1-9]\d+|homeGoals|awayGoals|bookmaker|homeTotalShots|awayShotsOnTarget/);
  assert.equal(ids.has('understat_27430'), true);
  assert.equal(ids.has('understat_40100'), false);
  const dir = mkdtempSync(join(tmpdir(), 'a1-mean-test-'));
  try {
    const path = join(dir, 'checkpoint.json');
    writeFileSync(path, json);
    assert.equal(loadCheckpoint(path).checkpoint.contentSha256, checkpoint.contentSha256);
    const { contentSha256: _, ...unsigned } = checkpoint;
    unsigned.leagues[LEAGUE].shots.weight *= 2;
    writeFileSync(path, JSON.stringify({ ...unsigned, contentSha256: hashCanonical(unsigned) }));
    assert.throws(() => loadCheckpoint(path), { code: 'checkpoint_content_or_source_pin_mismatch' });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('checkpoint reproduces complete all-history means in five leagues through multiple monthly rollovers', t => {
  let archive, examples;
  try {
    archive = loadArchive(ARCHIVE);
    examples = JSON.parse(readFileSync(join(ROOT, 'artifacts/a-followup/features/historical-examples.json')));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    t.skip('private parity inputs are local-only'); return;
  }
  const { checkpoint, policy } = loadCheckpoint();
  const regenerated = buildCheckpoint(archive);
  assert.equal(regenerated.contentSha256, checkpoint.contentSha256);
  for (const id of archive.policy.named) assert.equal(excluded(policy, id), 'protected_or_quarantined');
  const targets = [], extension = [];
  for (const [index, example] of Object.values(examples).entries()) {
    const { competition, homeTeamId, awayTeamId } = example.fitSummary;
    for (const cutoff of [FIT, '2027-01-01T00:00:00.000Z', '2027-03-01T00:00:00.000Z']) {
      targets.push({ competition, homeTeamId, awayTeamId, fitCutoffAt: cutoff });
    }
    for (const [offset, day] of ['2026-11-18', '2026-11-30', '2026-12-03', '2027-01-21', '2027-02-28'].entries()) {
      extension.push({ matchId: `understat_${60000 + (index * 10) + offset}`, competition, homeTeamId, awayTeamId,
        kickoffAt: `${day}T18:00:00.000Z`, resultAvailableAt: offset === 1 ? FIT : `${day}T20:01:00.000Z`,
        homeTotalShots: 11 + offset, awayTotalShots: 9 + index, homeShotsOnTarget: 1 + offset, awayShotsOnTarget: 2 + index });
    }
  }
  let maxDifference = 0;
  for (const rows of [[], extension]) {
    const rolling = fitCheckpoint(checkpoint, rows, targets);
    const full = fitHistory([...archive.rows, ...rows], targets);
    for (const [index, expected] of full.entries()) {
      for (const family of ['shots', 'shots_on_target']) {
        const actual = rolling[index].means[family], wanted = expected.means[family];
        for (const key of ['nLeague', 'nHome', 'nAway', 'trainingAvailableThrough']) assert.equal(actual[key], wanted[key]);
        for (const key of ['home', 'away', 'total']) maxDifference = Math.max(maxDifference, Math.abs(actual[key] - wanted[key]));
      }
    }
  }
  assert.ok(maxDifference < 1e-12, `maximum difference: ${maxDifference}`);
  t.diagnostic(`60 family fits, maximum mean difference ${maxDifference}`);
});
