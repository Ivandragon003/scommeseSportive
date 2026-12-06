'use strict';

const { randomUUID } = require('node:crypto');
const { linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { dirname, join, resolve } = require('node:path');
const { hashCanonical } = require('../../scripts/model-a-shadow-dedup');
const { decodeStages } = require('../../scripts/model-a-nightly-shadow-export');
const { readOnlyClient } = require('../../scripts/recover-recommendation-technical');
const { ARCHIVE_SHA, LEAGUES, excluded, fail, hash, historyRow, id, iso, loadArchive, loadExtension, matchId, utc } = require('./source.cjs');
const { fitCheckpoint, loadCheckpoint, normalizedSourceSha, runFitProgram } = require('./checkpoint.cjs');
const featureContract = require('./feature-contract.json');

const LINKED = ['matchId', 'inputId', 'inputHash', 'kickoffAt', 'forecastAt', 'competition'];
const SOURCE_SCHEMA = 'model-a-nightly-shadow-observations-v1';
const RELEASE_SCHEMA = 'a-prospective-a1-means-v1';
const EXACT_FIT_SHA = normalizedSourceSha('fit.py');
const CHECKPOINT_FIT_SHA = normalizedSourceSha('checkpoint.py');
const EXPECTED_EXCLUSIONS = new Set(['protected_or_quarantined', 'protected_future_partition', 'overlapping_history_identity']);

function assertStage(stage, now) {
  const { contentSha256, ...unsigned } = stage ?? {};
  if (stage?.schemaVersion !== SOURCE_SCHEMA || stage.family !== 'A' || stage.readOnly !== true
    || stage.contentAvailability !== 'technical_only' || stage.rigorousEligible === true
    || !id(stage.runId) || !Array.isArray(stage.fixtures) || !hash(contentSha256)
    || hashCanonical(unsigned) !== contentSha256 || !(utc(stage.extractedAt) <= now)
    || stage.captureBindingSha256 !== hashCanonical({ runId: stage.runId, fixtures: stage.fixtures })) {
    fail('stage_input_document_invalid');
  }
  const ids = new Set(), inputIds = new Set();
  for (const fixture of stage.fixtures) {
    if (!matchId(fixture?.matchId) || !id(fixture.inputId) || !hash(fixture.inputHash) || fixture.runId !== stage.runId
      || ids.has(fixture.matchId) || inputIds.has(fixture.inputId)
      || !(utc(fixture.forecastAt) <= utc(stage.extractedAt) && utc(stage.extractedAt) < utc(fixture.kickoffAt))) {
      fail('stage_fixture_identity_or_timeline_invalid');
    }
    ids.add(fixture.matchId); inputIds.add(fixture.inputId);
  }
  return ids;
}

function monthlyCutoff(kickoff) {
  return utc(`${iso(kickoff).slice(0, 7)}-01T00:00:00.000Z`);
}

async function targetIdentity(db, fixture, aliases, now) {
  const kickoff = utc(fixture.kickoffAt);
  if (!(now < kickoff)) return { reason: 'forecast_window_closed' };
  const { rows } = await db.execute({ sql: `SELECT j.match_id,j.run_id,j.status,i.input_hash,i.kickoff_at,
    i.snapshot_json,m.date,m.competition,m.home_team_id,m.away_team_id,
    (m.home_goals IS NULL AND m.away_goals IS NULL) AS fixture_unplayed FROM research_execution_inputs i
    JOIN research_execution_jobs j ON j.id=i.job_id JOIN matches m ON m.match_id=j.match_id WHERE i.id=?`, args: [fixture.inputId] });
  if (rows.length !== 1) return { reason: 'committed_prematch_snapshot_missing' };
  const row = rows[0], cutoff = monthlyCutoff(kickoff);
  if (row.match_id !== fixture.matchId || row.run_id !== fixture.runId || row.status !== 'COMPLETED'
    || row.input_hash !== fixture.inputHash || row.competition !== fixture.competition || Number(row.fixture_unplayed) !== 1
    || utc(row.kickoff_at) !== kickoff || utc(row.date, true) !== kickoff) return { reason: 'committed_fixture_identity_mismatch' };
  let snapshot;
  try { snapshot = JSON.parse(row.snapshot_json); } catch { return { reason: 'committed_prematch_snapshot_invalid' }; }
  const match = snapshot?.match;
  if (!match || hashCanonical(snapshot) !== fixture.inputHash || match.matchId !== fixture.matchId
    || match.competition !== fixture.competition || utc(match.kickoffAt) !== kickoff
    || utc(snapshot?.forecasts?.A?.asOf) !== utc(fixture.forecastAt)) return { reason: 'committed_team_identity_unverified' };
  let teams = snapshot.metadata?.forecast;
  if (fixture.correctedSporting?.targetTeams) {
    const packet = decodeStages(snapshot.metadata?.nightlyAStages);
    const boards = Array.isArray(packet?.boards)
      ? packet.boards.filter(board => board?.kind === 'aggregate' && board.boardId === fixture.aggregateBoardId) : [];
    if (boards.length !== 1 || hashCanonical(packet) !== fixture.packetHash
      || !boards[0].correctedSporting?.targetTeams
      || hashCanonical(boards[0].correctedSporting.targetTeams) !== hashCanonical(fixture.correctedSporting.targetTeams)) {
      return { reason: 'committed_team_identity_unverified' };
    }
    teams = boards[0].correctedSporting.targetTeams;
  } else if (teams?.matchId !== fixture.matchId || utc(teams.kickoffAt) !== kickoff
    || teams.competition !== fixture.competition) return { reason: 'committed_team_identity_unverified' };
  if (!id(teams.homeTeamId) || !id(teams.awayTeamId)
    || teams.homeTeamId !== row.home_team_id || teams.awayTeamId !== row.away_team_id) return { reason: 'committed_team_identity_unverified' };
  const homeTeamId = aliases[teams.homeTeamId] ?? teams.homeTeamId, awayTeamId = aliases[teams.awayTeamId] ?? teams.awayTeamId;
  if (homeTeamId === awayTeamId) return { reason: 'committed_team_identity_unverified' };
  if (!(cutoff <= utc(fixture.forecastAt))) return { reason: 'forecast_precedes_monthly_cutoff' };
  return { target: { ...Object.fromEntries(LINKED.map(key => [key, fixture[key]])),
    sourceTargetTeams: { homeTeamId: teams.homeTeamId, awayTeamId: teams.awayTeamId },
    homeTeamId, awayTeamId, prematchSnapshotSha256: row.input_hash, fitCutoffAt: iso(cutoff) } };
}

function fitHistory(history, targets, python) {
  if (!targets.length) return [];
  const value = runFitProgram('fit.py', { history: history.map(historyRow), targets,
    configuration: featureContract.configuration }, python);
  if (!Array.isArray(value) || value.length !== targets.length) fail('monthly_fit_output_invalid');
  return value;
}

function attachFit(target, fitted, source, scopeHistory, checkpoint) {
  const configurationHash = featureContract.featureConfigurationHash;
  const means = Object.fromEntries(Object.entries(fitted.means).map(([family, value]) => [family,
    { ...value, configurationHash, inputHash: target.inputHash }]));
  const families = Object.values(means);
  const trainingAvailableThrough = families.map(value => value.trainingAvailableThrough).sort().at(-1);
  const { fitCutoffAt, competition, homeTeamId, awayTeamId, inputHash, ...identity } = target;
  const fitSummary = { schemaVersion: 'a1-monthly-fit-summary-v1', competition, homeTeamId, awayTeamId, fitCutoffAt,
    trainingAvailableThrough, configurationHash, sourceStageInputContentSha256: source,
    producerFitScriptSha256: checkpoint ? CHECKPOINT_FIT_SHA : EXACT_FIT_SHA,
    ...(checkpoint ? { checkpointSha256: checkpoint.contentSha256,
      checkpointAnchorAt: checkpoint.anchorAt, trainingHashMethod: 'ordered_checkpoint_and_extension' } : {}),
    trainingDatasetSha256: scopeHistory, availabilityEvidence: 'historical_proxy_and_persisted_observations',
    trainingIdsSha256: hashCanonical(Object.fromEntries(Object.entries(means).map(([family, value]) => [family, value.trainingIdsSha256]))),
    trainingPrefixSha256: hashCanonical(Object.fromEntries(Object.entries(means).map(([family, value]) => [family, value.trainingPrefixSha256]))),
    means };
  return { ...identity, competition, inputHash, homeTeamId, awayTeamId,
    a1CountMeans: { ...means, fitSummary, fitHash: hashCanonical(fitSummary), fitCutoffAt, trainingAvailableThrough, configurationHash, inputHash } };
}

async function produce(stage, options = {}) {
  const clock = options.clock ?? Date.now;
  const targetIds = assertStage(stage, clock());
  if (hashCanonical(featureContract.configuration) !== featureContract.featureConfigurationHash) fail('feature_configuration_pin_mismatch');
  const historyCoverage = [], fixtures = [], rejected = [];
  let archive, ownedClient;
  const reject = (fixture, reason) => rejected.push({ matchId: fixture.matchId, reason });
  function report() {
    rejected.sort((a, b) => a.matchId.localeCompare(b.matchId));
    fixtures.sort((a, b) => a.matchId.localeCompare(b.matchId));
    const unsigned = { schemaVersion: RELEASE_SCHEMA, sourceStageInputContentSha256: stage.contentSha256,
      runId: stage.runId, createdAt: iso(clock()), readOnly: true, rigorousEligible: false,
      inputAvailability: 'technical_only', availabilityReason: 'independent_first_publication_unattested',
      configurationHash: featureContract.featureConfigurationHash,
      producerFitScriptSha256: archive?.checkpoint ? CHECKPOINT_FIT_SHA : EXACT_FIT_SHA,
      archiveSha256: archive ? ARCHIVE_SHA : null, checkpointSha256: archive?.checkpoint?.contentSha256 ?? null,
      admissionPolicy: archive?.policy.identity ?? null, fixtures, rejected,
      coverage: { requested: targetIds.size, fitted: fixtures.length, withheld: rejected.length, history: historyCoverage } };
    return { ...unsigned, contentSha256: hashCanonical(unsigned) };
  }
  if (!targetIds.size) return report();
  try { archive = options.archiveDirectory ? loadArchive(options.archiveDirectory) : loadCheckpoint(); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    for (const fixture of stage.fixtures) reject(fixture, options.archiveDirectory ? 'pinned_private_archive_missing' : 'frozen_checkpoint_missing');
    return report();
  }
  try {
    const env = options.env ?? process.env;
    if (!options.client && (!env.TURSO_DATABASE_URL?.trim() || !env.TURSO_WATCHDOG_READONLY_TOKEN?.trim())) {
      for (const fixture of stage.fixtures) reject(fixture, 'read_only_database_configuration_required');
      return report();
    }
    if (!options.client) ownedClient = require('@libsql/client').createClient({
      url: env.TURSO_DATABASE_URL.trim(), authToken: env.TURSO_WATCHDOG_READONLY_TOKEN.trim(),
    });
    const db = readOnlyClient(options.client ?? ownedClient);
    const groups = new Map(), sourceFixtures = new Map(stage.fixtures.map(fixture => [fixture.matchId, fixture]));
    for (const fixture of stage.fixtures) {
      const exclusion = excluded(archive.policy, fixture.matchId);
      if (exclusion || !Object.hasOwn(LEAGUES, fixture.competition)) { reject(fixture, exclusion ?? 'competition_out_of_scope'); continue; }
      if (archive.checkpoint && archive.ids.has(fixture.matchId)) { reject(fixture, 'target_already_in_archive_checkpoint'); continue; }
      const result = await targetIdentity(db, fixture, archive.policy.aliases, clock());
      if (result.reason) { reject(fixture, result.reason); continue; }
      const { target } = result, key = `${target.competition}|${target.fitCutoffAt}`;
      const group = groups.get(key) ?? [];
      group.push(target);
      groups.set(key, group);
    }
    for (const targets of groups.values()) {
      const { competition, fitCutoffAt } = targets[0], cutoff = utc(fitCutoffAt);
      const { checkpoint } = archive;
      if (checkpoint && cutoff <= archive.policy.cutoff) {
        for (const target of targets) reject(target, 'monthly_cutoff_precedes_archive_checkpoint');
        continue;
      }
      const base = archive.rows?.filter(row => row.competition === competition && !targetIds.has(row.matchId)
        && utc(row.kickoffAt) < cutoff && utc(row.resultAvailableAt) < cutoff) ?? [];
      const needsExtension = cutoff > archive.policy.cutoff;
      const extension = needsExtension ? await loadExtension(db, archive, competition, cutoff, targetIds)
        : { admitted: [], candidateMatches: 0, withheld: {} };
      const historyGap = Object.keys(extension.withheld).some(reason => !EXPECTED_EXCLUSIONS.has(reason));
      historyCoverage.push({ competition, fitCutoffAt, ...(checkpoint
        ? { checkpointRows: Object.fromEntries(Object.entries(checkpoint.leagues[competition]).map(([key, { nLeague }]) => [key, nLeague])) }
        : { archiveRows: base.length }),
        laterVisibleFixtures: extension.candidateMatches, laterAdmittedRows: extension.admitted.length, historyGaps: extension.withheld });
      if (needsExtension && (!extension.admitted.length || historyGap)) {
        const reason = historyGap ? 'immutable_recent_prefix_incomplete' : 'admitted_archive_ends_before_target_month';
        for (const target of targets) reject(target, reason);
        continue;
      }
      const history = [...base, ...extension.admitted];
      const scopeHash = hashCanonical(checkpoint
        ? { checkpointSha256: checkpoint.contentSha256, recentHistory: history.map(historyRow) } : history.map(historyRow));
      const fits = checkpoint ? fitCheckpoint(checkpoint, history, targets, options.python) : fitHistory(history, targets, options.python);
      for (const [index, fit] of fits.entries()) {
        const target = targets[index];
        if (fit.reason) { reject(target, fit.reason); continue; }
        const rechecked = await targetIdentity(db, sourceFixtures.get(target.matchId), archive.policy.aliases, clock());
        if (rechecked.reason) { reject(target, rechecked.reason); continue; }
        fixtures.push(attachFit(rechecked.target, fit, stage.contentSha256, scopeHash, checkpoint));
      }
    }
    for (let index = fixtures.length - 1; index >= 0; index--) {
      const fixture = fixtures[index];
      if (!(clock() < utc(fixture.kickoffAt))) {
        reject(fixture, 'forecast_window_closed'); fixtures.splice(index, 1);
      }
    }
    return report();
  } finally { ownedClient?.close(); }
}

function writeExclusive(output, receipt) {
  const location = resolve(output), directory = dirname(location);
  mkdirSync(directory, { recursive: true });
  const pending = join(directory, `.a1-mean-receipt-${randomUUID()}.tmp`);
  try {
    writeFileSync(pending, JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    linkSync(pending, location);
  } finally { rmSync(pending, { force: true }); }
}

async function main(argv = process.argv.slice(2)) {
  const args = new Map();
  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index], value = argv[index + 1];
    if (!['--stage-input', '--out', '--archive-dir'].includes(name) || args.has(name) || !value || value.startsWith('--')) {
      fail('invalid_count_input_arguments');
    }
    args.set(name, value);
  }
  if (!args.has('--stage-input') || !args.has('--out')) fail('invalid_count_input_arguments');
  const stage = JSON.parse(readFileSync(args.get('--stage-input'), 'utf8'));
  const receipt = await produce(stage, { archiveDirectory: args.get('--archive-dir') });
  writeExclusive(args.get('--out'), receipt);
  const reasons = {};
  for (const { reason } of receipt.rejected) reasons[reason] = (reasons[reason] ?? 0) + 1;
  console.log(JSON.stringify({ runId: receipt.runId, ...receipt.coverage, reasons }));
}

module.exports = { assertStage, attachFit, fitHistory, main, monthlyCutoff, produce, targetIdentity, writeExclusive };
if (require.main === module) main().catch(error => {
  const code = error?.code;
  console.error(typeof code === 'string' && /^[a-z0-9_]+$/.test(code) ? code
    : code === 'EEXIST' ? 'count_input_output_exists' : 'count_input_producer_failed');
  process.exitCode = 1;
});
