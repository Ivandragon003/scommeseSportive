const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { createClient } = require('@libsql/client');
const { main, loadObservations } = require('../scripts/model-a-nightly-shadow-export');
const { evaluateBundle } = require('../scripts/model-a-nightly-stage-audit');
const { ResearchStore, researchHash } = require('../dist/research/ResearchStore');
const { ResearchRecommendationStore, VIRTUAL_RECOMMENDATION_POLICY } = require('../dist/research/ResearchRecommendationStore');
const { CANONICAL_RECOMMENDATION_POLICY } = require('../dist/services/CanonicalBetRecommendation');
const { ValueBettingEngine } = require('../dist/models/value/ValueBettingEngine');
const { NightlyAStageCapture } = require('../dist/research/NightlyAStageCapture');

const RUN = 'github-actions:synthetic';
const MATCH = 'understat_5000';
const KICKOFF = '2026-12-05T19:45:00.000Z';
const CLAIMED = '2026-12-05T11:58:00.000Z';
const FORECAST = '2026-12-05T11:58:30.000Z';
const OBSERVED = '2026-12-05T11:58:50.000Z';
const NOW = '2026-12-05T12:00:00.000Z';
const UPDATED = '2026-12-05T11:58:20.000Z';
const DIGEST = value => createHash('sha256').update(value).digest('hex');
const model = { version: 'APP-A-a1b2', source: 'PredictionService', codeHash: 'a'.repeat(64), configHash: 'b'.repeat(64), stateHash: 'c'.repeat(64) };
const quality = { dataWarnings: [], dataQuality: .8, uncertaintyFactor: .1, calibrationSampleSize: 50, calibrationReliability: .8,
  categoryCalibrationStatus: 'applied', companionOddsAvailable: true, edgeNoVig: 10 };
const quote = { market: '1x2', selection: 'homeWin', side: 'home', odds: 2, bookmaker: 'Fixture bookmaker', source: 'odds_api',
  capturedAt: FORECAST, updatedAt: UPDATED, priceType: 'prematch', timestampEvidence: 'provider_update' };
const supportQuote = { ...quote, selection: 'awayWin', side: 'away', odds: 4 };
const prefilterQuote = { ...quote, selection: 'draw', side: 'draw', odds: 3 };
const ranked = { ...quality, selection: quote.selection, bookmakerOdds: quote.odds, bookmakerName: quote.bookmaker,
  ourProbability: 65, calibratedProbability: 65, blendedProbability: 65, expectedValue: 30, confidence: 'LOW' };
const request = (mode, file, flags = []) => [mode, '--run-id', RUN, '--out', file, ...flags];
const noLog = () => {};

async function setup({ corruptEnvelope = false } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'nightly-shadow-export-'));
  const db = createClient({ url: 'file::memory:' });
  // Keep the real SQLite transaction on the private memory connection.
  db.transaction = async mode => {
    assert.equal(mode, 'write');
    await db.execute('BEGIN IMMEDIATE');
    return {
      execute: statement => db.execute(statement),
      async batch(statements) {
        const results = [];
        for (const statement of statements) results.push(await db.execute(statement));
        return results;
      },
      commit: () => db.execute('COMMIT'),
      rollback: () => db.execute('ROLLBACK'),
      close() {},
    };
  };
  let time = Date.parse(CLAIMED);
  const clock = () => new Date(time);
  const research = new ResearchStore(db, async () => {}, { now: clock });
  const execution = new ResearchRecommendationStore(db, async () => {}, { now: clock, research });
  for (const migration of ['015_research_platform.sql', '023_research_recommendation_execution.sql']) {
    await db.executeMultiple(readFileSync(join(__dirname, '../migrations', migration), 'utf8'));
  }
  await db.executeMultiple(`CREATE TABLE matches(match_id TEXT PRIMARY KEY,date TEXT NOT NULL,home_goals INTEGER,away_goals INTEGER,
    home_xg REAL,away_xg REAL,home_shots INTEGER,away_shots INTEGER,home_shots_on_target INTEGER,away_shots_on_target INTEGER,
    home_fouls INTEGER,away_fouls INTEGER,home_corners INTEGER,away_corners INTEGER,home_yellow_cards INTEGER,away_yellow_cards INTEGER,
    home_red_cards INTEGER,away_red_cards INTEGER,referee TEXT)`);
  await db.executeMultiple(readFileSync(join(__dirname, '../migrations/034_final_observations.sql'), 'utf8'));
  await research.initializePortfolios();
  await db.execute({ sql: 'INSERT INTO matches(match_id,date) VALUES(?,?)', args: [MATCH, KICKOFF] });
  await db.execute({ sql: "INSERT INTO research_jobs(id,match_id,kickoff_at,target_at,status,created_at,updated_at) VALUES('origin',?,?,?,'COMPLETED',?,?)",
    args: [MATCH, KICKOFF, CLAIMED, CLAIMED, CLAIMED] });
  await db.execute({ sql: "INSERT INTO research_inputs VALUES('origin-input','origin',?,'{}',?,?)", args: [researchHash({}), CLAIMED, KICKOFF] });
  for (const family of ['A', 'C']) {
    await db.execute({ sql: `INSERT INTO research_decisions(id,job_id,input_id,family,model_version,market,selection,portfolio_id,action,reason,snapshot_json,created_at)
      VALUES(?,'origin','origin-input',?,'diagnostic','',NULL,?,'ABSTAIN','fixture-origin','{}',?)`,
    args: [`origin-${family}`, family, `shadow_${family}`, CLAIMED] });
  }
  const policy = await execution.registerPolicy(VIRTUAL_RECOMMENDATION_POLICY);
  const jobs = await execution.claimBatch({ policyHash: policy.hash, runId: RUN, windowStartAt: CLAIMED,
    windowEndAt: KICKOFF, fixtures: [{ matchId: MATCH, kickoffAt: KICKOFF }] });
  const [job] = jobs.jobs;
  const quotes = [quote, supportQuote, prefilterQuote];
  const sharedOdds = { source: 'odds_api', capturedAt: FORECAST, odds: { homeWin: 2, awayWin: 4, draw: 3 },
    bookmakerBySelection: { homeWin: quote.bookmaker, awayWin: quote.bookmaker, draw: quote.bookmaker } };
  const packet = { policyVersion: CANONICAL_RECOMMENDATION_POLICY, model, asOf: FORECAST, odds: sharedOdds,
    probabilities: { raw: { homeWin: .64, awayWin: .2, draw: .16 }, decision: { homeWin: .65 } }, ranked: [ranked], selected: ranked };
  const discarded = { ...ranked, selection: supportQuote.selection, bookmakerOdds: supportQuote.odds,
    isValueBet: false, ourProbability: 20, expectedValue: -20 };
  const prefilter = { ...ranked, selection: prefilterQuote.selection, bookmakerOdds: prefilterQuote.odds,
    isValueBet: false, ourProbability: 16, expectedValue: -52 };
  const capture = new NightlyAStageCapture(job);
  const groups = new ValueBettingEngine().buildMarketGroups(sharedOdds.odds);
  for (const kind of ['aggregate', 'bookmaker']) {
    capture.observe({ kind, asOf: FORECAST, inferredAt: OBSERVED, sharedOdds, quotes,
      candidateBoard: { groups, values: [prefilter] },
      result: { matchId: MATCH, canonicalRecommendation: packet, valueOpportunities: [ranked, discarded] } });
  }
  const stages = capture.envelope(OBSERVED, quotes.length, 1, 'fixture-provider');
  if (corruptEnvelope) stages.payloadSha256 = 'f'.repeat(64);
  time = Date.parse(OBSERVED);
  await execution.commitBatch([execution.stagePreparedFixture({
    jobId: job.id, leaseToken: job.leaseToken, originInputId: job.originInputId,
    inputSnapshot: { observedAt: OBSERVED, quotes, quoteSnapshots: { A: quotes },
      forecasts: { A: packet }, match: { matchId: MATCH, kickoffAt: KICKOFF },
      metadata: { originInputId: job.originInputId, policy: policy.descriptor, nightlyAStages: stages } },
    decisions: ['A', 'C'].map(family => ({ family, modelVersion: family === 'A' ? model.version : 'diagnostic-c',
      originDecisionId: job.originDecisionIds[family], action: 'ABSTAIN', reason: 'fixture-only', validated: false, recommended: false })),
  })]);
  const queries = [];
  return { db, directory, policyHash: policy.hash, queries,
    client: { execute(statement) {
      assert.match(statement.sql, /^\s*SELECT\b/i);
      queries.push(statement); return db.execute(statement);
    } },
    close() {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

test('Nightly candidate CLI projects only fresh ranked A observations and leaves other boards diagnostic', async () => {
  const fixture = await setup();
  try {
    const output = join(fixture.directory, 'candidates.json');
    const options = { client: fixture.client, clock: () => Date.parse(NOW), log: noLog };
    const file = await main(request('candidates', output), options);
    assert.deepEqual(JSON.parse(readFileSync(output)), file);
    assert.equal(file.rows.length, 1);
    assert.equal(file.rows[0].confidence, 'LOW');
    assert.equal(file.rows[0].probability, .65);
    assert.equal(file.rows[0].ev, .3);
    assert.deepEqual(file.rows[0].quote, quote);
    assert.match(file.rows[0].envelopePayloadHash, /^[a-f0-9]{64}$/);
    const stored = (await fixture.db.execute('SELECT snapshot_json,input_hash FROM research_execution_inputs')).rows[0];
    const snapshot = JSON.parse(stored.snapshot_json);
    assert.equal(snapshot.metadata.nightlyAStages.schemaVersion, 'nightly-a-stages-envelope-v1');
    assert.equal(snapshot.metadata.nightlyAStages.codec, 'gzip+base64');
    assert.equal(stored.input_hash, researchHash(snapshot));
    assert.equal(snapshot.metadata.nightlyAStages.payloadSha256, file.rows[0].envelopePayloadHash);
    assert.equal(file.rows[0].cohort, 'ranked_candidate');
    assert.deepEqual(file.coverage.diagnosticOnlyRows, { emitted_opportunity: 1, prefilter_only: 1, bookmaker_board: 3 });
    assert.equal(fixture.queries.length, 2);
    assert.ok(!fixture.queries.some(statement => statement.sql.includes('final_observations')));
    assert.ok(!('outcome' in file.rows[0]) && !('stakeCents' in file.rows[0]));
    await assert.rejects(main(request('candidates', output), options), { code: 'export_output_exists' });
    assert.ok(!readdirSync(fixture.directory).some(name => name.startsWith('.nightly-shadow-')));
  } finally { fixture.close(); }
});

test('expired quotes and failed publication fencing cannot create candidates', async () => {
  const fixture = await setup();
  try {
    const output = join(fixture.directory, 'stale.json');
    const expired = Date.parse(UPDATED) + 300001;
    await assert.rejects(main(request('candidates', output), { client: fixture.client, clock: () => expired, log: noLog }),
      { code: 'no_fresh_ranked_candidates' });
    const times = [Date.parse(NOW), Date.parse(NOW), expired];
    await assert.rejects(main(request('candidates', output), { client: fixture.client, clock: () => times.shift(), log: noLog }),
      { code: 'candidate_expired_before_publication' });
    assert.equal(existsSync(output), false);
    assert.ok(!readdirSync(fixture.directory).some(name => name.startsWith('.nightly-shadow-')));
  } finally { fixture.close(); }
});

test('tampered stage gzip envelope cannot enter either export', async () => {
  const fixture = await setup({ corruptEnvelope: true });
  try {
    const bad = await loadObservations(fixture.client, RUN, Date.parse(NOW));
    assert.deepEqual(bad.excludedFixtures, { stage_observation_envelope_invalid: 1 });
    assert.equal(bad.observations.length, 0);
  } finally { fixture.close(); }
});

test('the outcome export uses only same-fixture Understat goal locks available by the stated cutoff', async () => {
  const fixture = await setup();
  const later = '2026-12-05T23:00:00.000Z', recorded = '2026-12-05 22:00:00';
  try {
    await fixture.db.execute({ sql: 'UPDATE matches SET home_goals=2,away_goals=0 WHERE match_id=?', args: [MATCH] });
    const match = { id: '5000', datetime: '2026-12-05 19:45:00', isResult: true, goals: { h: '2', a: '0' } };
    for (const [field, value] of [['home_goals', 2], ['away_goals', 0]]) {
      const evidence = JSON.stringify({ provider: 'understat', matchId: '5000', field, sourceValue: String(value), match });
      await fixture.db.execute({ sql: "INSERT INTO final_observations VALUES(?,?,?,'understat',?,?,?)",
        args: [MATCH, field, value, evidence, DIGEST(evidence), recorded] });
    }
    const options = { client: fixture.client, clock: () => Date.parse(later), log: noLog };
    const run = (cutoff, name) => main(request('audit', join(fixture.directory, name), ['--cutoff', cutoff, '--result-source', 'understat']), options);
    const tooEarly = await run('2026-12-05T21:59:59.000Z', 'early.json');
    assert.equal(tooEarly.outcomes.length, 0);
    assert.deepEqual(tooEarly.coverage.excludedOutcomes, { goal_lock_after_cutoff: 1 });
    const audit = await run(later, 'valid.json');
    assert.equal(audit.observations[0].boards.length, 2);
    assert.equal(audit.provenance.length, 1);
    assert.deepEqual(audit.outcomes.map(({ homeGoals, awayGoals, kickoffAt, source, recordedAt, availabilityBasis }) =>
      ({ homeGoals, awayGoals, kickoffAt, source, recordedAt, availabilityBasis })), [{
      homeGoals: 2, awayGoals: 0, kickoffAt: KICKOFF, source: 'understat',
      recordedAt: '2026-12-05T22:00:00.000Z', availabilityBasis: 'final_observations.recorded_at',
    }]);
    const report = evaluateBundle(audit, { cutoff: later, mode: 'technical', resultSource: 'understat' });
    assert.equal(report.evaluatedRows, 6);
    assert.equal(report.primary.rows, 3);
    assert.equal(report.byStagePath.prefilter_board.rows, 2);
    assert.equal(report.byStagePath.operational_opportunity.rows, 4);
    assert.equal(report.stageCoverage.decision, 2);
    assert.equal(report.stageCoverage.marketNoVig, 6);
    assert.equal(report.included.filter(item => item.admission === 'discarded').length, 4);
  } finally { fixture.close(); }
});

test('job paging does not impose a run-size limit or retrieve multiple large snapshots in one query', async () => {
  const fixture = await setup();
  try {
    await fixture.db.batch(Array.from({ length: 101 }, (_, index) => ({
      sql: `INSERT INTO research_execution_jobs
        (id,match_id,policy_hash,run_id,kickoff_at,window_start_at,window_end_at,status,claimed_at,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,'ERROR',?,?,?)`,
      args: [`fixture-job-${index}`, `understat_${6000 + index}`, fixture.policyHash, RUN, KICKOFF, CLAIMED, KICKOFF, CLAIMED, CLAIMED, CLAIMED],
    })), 'write');
    const scope = await loadObservations(fixture.client, RUN, Date.parse(NOW));
    assert.equal(scope.fixtures, 102);
    assert.deepEqual(scope.excludedFixtures, { missing_committed_a_execution: 101 });
    const payloadQueries = fixture.queries.filter(({ sql }) => /SELECT i\.snapshot_json/.test(sql));
    assert.equal(payloadQueries.length, 1);
    assert.equal(payloadQueries[0].args.length, 3);
    assert.equal(fixture.queries.length, 4);
  } finally { fixture.close(); }
});

const localShadow = process.env.MODEL_A_SHADOW_TEST_ARTIFACT;
test('a fresh SELECT export is accepted by the unchanged local shadow runner', { skip: !localShadow }, async () => {
  const fixture = await setup();
  try {
    const candidates = join(fixture.directory, 'candidates.json'), training = join(fixture.directory, 'history.json');
    const receiptDirectory = join(fixture.directory, 'receipts');
    const doc = await main(request('candidates', candidates), { client: fixture.client, clock: () => Date.parse(NOW), log: noLog });
    const base = doc.rows[0], past = ['2026-11-16T12:00:00.000Z', '2026-11-23T12:00:00.000Z'].map((decisionAt, index) => ({
      ...base, rowId: `past-row-${index}`, inputId: `past-input-${index}`, inputHash: DIGEST(`past-${index}`),
      matchId: `past-match-${index}`, runId: `past-run-${index}`, decisionAt, kickoffAt: decisionAt, flags: [],
      outcome: { availableAt: new Date(Date.parse(decisionAt) + 7200000).toISOString(), returnMultiplier: 2 },
    })).map(item => ({ ...item, kickoffAt: new Date(Date.parse(item.decisionAt) + 1800000).toISOString() }));
    writeFileSync(training, JSON.stringify({ ...doc, rows: past }));
    const python = spawnSync('python', ['-B', '-c', [
      'from datetime import datetime',
      'from pathlib import Path',
      'import sys',
      'sys.path.insert(0, sys.argv[1])',
      'import shadow',
      'shadow._utc_now = lambda: datetime.fromisoformat(sys.argv[5])',
      'print(shadow.record(*(Path(p) for p in sys.argv[2:5])))',
    ].join('\n'), resolve(localShadow), candidates, training, receiptDirectory, NOW], { encoding: 'utf8' });
    assert.equal(python.status, 0, python.stderr || String(python.error ?? ''));
    const receipt = JSON.parse(readFileSync(python.stdout.trim()));
    assert.equal(receipt.predictions.length, 1);
    assert.equal(receipt.predictions[0].baseline.confidence, 'LOW');
    assert.equal(receipt.admissions.reliabilityAfterBaselineVeto, 0);
    assert.deepEqual(receipt.predictions[0].quote, quote);
  } finally { fixture.close(); }
});
