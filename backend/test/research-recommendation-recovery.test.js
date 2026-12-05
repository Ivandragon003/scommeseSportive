const test = require('node:test');
const assert = require('node:assert/strict');
if (process.env.RESEARCH_SOURCE_TESTS === '1') require('ts-node/register/transpile-only');
const moduleRoot = process.env.RESEARCH_SOURCE_TESTS === '1' ? '../src/research/' : '../dist/research/';
const { researchHash } = require(moduleRoot + 'ResearchStore');
const { VIRTUAL_RECOMMENDATION_POLICY, challengerExecutionPolicy, dynamicFundedExecutionPolicy, fallbackChallengerState, DYNAMIC_STAKE_MODE } = require(moduleRoot + 'ResearchRecommendationPolicy');
const { buildRecoveryPlan, TECHNICAL_RECOVERY_REASONS } = require(moduleRoot + 'ResearchRecommendationRecovery');

const START = '2026-10-31T02:07:00.000Z';
const OBSERVED = '2026-10-31T02:08:00.000Z';
const NOW = '2026-10-31T08:00:00.000Z';
const KICKOFF = '2026-10-31T17:00:00.000Z';
const END = '2026-11-01T02:07:00.000Z';
const clone = value => JSON.parse(JSON.stringify(value));
const policy = () => clone(VIRTUAL_RECOMMENDATION_POLICY);

function fixture(matchId = 'fixture-one', currentPolicy = policy()) {
  const parentHash = researchHash(currentPolicy), jobId = `job:${matchId}`, inputId = `input:${matchId}`;
  const originJobId = `origin-job:${matchId}`, originInputId = `origin-input:${matchId}`, runId = 'github-actions:failed-run';
  const snapshot = { observedAt: OBSERVED, quotes: [],
    match: { matchId, kickoffAt: KICKOFF }, metadata: { originInputId, policy: clone(currentPolicy) },
    forecasts: { A: null, C: { decision: null, recommendation: null } } };
  const inputHash = researchHash(snapshot);
  const originDecisions = ['A', 'C'].map(family => ({ id: `origin-decision:${matchId}:${family}`,
    inputId: originInputId, family, portfolioId: `shadow_${family}` }));
  const decisions = originDecisions.map(origin => {
    const id = `decision:${matchId}:${origin.family}`, reason = 'odds_credit_budget_exhausted';
    return { id, inputId, originDecisionId: origin.id, family: origin.family, portfolioId: origin.portfolioId,
      modelVersion: `${origin.family}-unavailable`, action: 'ABSTAIN', reason,
      snapshot: { family: origin.family, modelVersion: `${origin.family}-unavailable`, action: 'ABSTAIN', reason,
        portfolioId: origin.portfolioId, matchId, kickoffAt: KICKOFF, runId,
        originDecisionId: origin.id, originInputId, effectiveExecutionDecisionId: id,
        inputId, inputHash, policyHash: parentHash, stakeCents: 0, recommended: false, validated: false } };
  });
  return { match: { matchId, kickoffAt: KICKOFF, homeGoals: null, awayGoals: null },
    policy: { hash: parentHash, descriptor: clone(currentPolicy) },
    job: { id: jobId, matchId, policyHash: parentHash, runId, status: 'COMPLETED', kickoffAt: KICKOFF,
      claimedAt: START, windowStartAt: START, windowEndAt: END },
    input: { id: inputId, jobId, originInputId, inputHash, decisionsHash: researchHash([{ fixtureOnly: true }]),
      capturedAt: OBSERVED, kickoffAt: KICKOFF, snapshot },
    decisions, originJob: { id: originJobId, matchId }, originInput: { id: originInputId, jobId: originJobId },
    originDecisions, existingBets: [], existingRecoveries: [] };
}

function childRecovery(record, fields = {}) {
  return { jobId: `recovery-job:${record.match.matchId}`, status: 'COMPLETED',
    inputId: `recovery-input:${record.match.matchId}`, sourceJobId: record.job.id,
    sourceInputId: record.input.id, parentPolicyHash: record.policy.hash, ...fields };
}

function decisionReason(record, family, reason, action = 'ABSTAIN') {
  const decision = record.decisions.find(item => item.family === family);
  decision.reason = reason; decision.action = action;
  decision.snapshot.reason = reason; decision.snapshot.action = action;
}

test('technical recovery creates a deterministic append-only descriptor without mutating either engine or evidence', () => {
  const current = policy(), records = [fixture('zeta', current), fixture('alpha', current)];
  const before = JSON.stringify({ current, records });
  const first = buildRecoveryPlan(records, current, NOW);
  const second = buildRecoveryPlan([...records].reverse().map(record => ({ ...record,
    decisions: [...record.decisions].reverse(), originDecisions: [...record.originDecisions].reverse() })), current,
  '2026-10-31T08:01:00.000Z');
  assert.equal(first.policyHash, second.policyHash);
  assert.notEqual(first.policyHash, researchHash(current));
  assert.deepEqual(first.fixtures.map(item => item.matchId), ['alpha', 'zeta']);
  assert.equal(first.policy.version, current.version);
  const { recovery, ...execution } = first.policy;
  assert.deepEqual(execution, current);
  assert.deepEqual(recovery.matchIds, ['alpha', 'zeta']);
  assert.equal(recovery.parentPolicyHash, researchHash(current));
  assert.equal(recovery.retrospective, false);
  assert.equal(recovery.maxDepth, 1);
  assert.equal(recovery.sourceDecisionIds.length, 4);
  assert.equal(first.windowEndAt, END);
  assert.equal(JSON.stringify({ current, records }), before);
});

test('both original sports abstentions and mixed technical/sports decisions remain excluded', () => {
  for (const reason of ['app_no_recommendation', 'central_ev_below_threshold', 'real_fresh_quotes_unavailable']) {
    const record = fixture(); decisionReason(record, 'C', reason);
    const plan = buildRecoveryPlan([record], policy(), NOW);
    assert.equal(plan.policy, null);
    assert.equal(plan.policyHash, null);
    assert.deepEqual(plan.excluded, [{ matchId: record.match.matchId, reason: 'nontechnical_decision_preserved' }]);
  }
  const record = fixture(); decisionReason(record, 'A', 'app_no_recommendation'); decisionReason(record, 'C', 'challenger_no_recommendation');
  assert.equal(buildRecoveryPlan([record], policy(), NOW).fixtures.length, 0);
});

test('every existing bet or BET action preserves the entire match, including the other family', () => {
  for (const family of ['A', 'C']) {
    const record = fixture(); record.existingBets = [{ id: 'funded-bet', portfolioId: `shadow_${family}` }];
    assert.equal(buildRecoveryPlan([record], policy(), NOW).excluded[0].reason, 'existing_bet_preserved');
    const betDecision = fixture(); decisionReason(betDecision, family, null, 'BET');
    assert.equal(buildRecoveryPlan([betDecision], policy(), NOW).excluded[0].reason, 'nontechnical_decision_preserved');
  }
  const record = fixture(); delete record.existingBets;
  assert.equal(buildRecoveryPlan([record], policy(), NOW).excluded[0].reason, 'existing_bet_evidence_missing');
});

test('started/completed/changed fixtures and expired source windows cannot be backfilled', () => {
  assert.equal(buildRecoveryPlan([fixture()], policy(), KICKOFF).excluded[0].reason, 'fixture_already_started');
  const completed = fixture(); completed.match.homeGoals = 1;
  assert.equal(buildRecoveryPlan([completed], policy(), NOW).excluded[0].reason, 'fixture_already_completed');
  const changed = fixture(); changed.match.kickoffAt = '2026-10-31T18:00:00.000Z';
  assert.equal(buildRecoveryPlan([changed], policy(), NOW).excluded[0].reason, 'fixture_or_window_mismatch');
  const expired = fixture(); expired.job.windowEndAt = '2026-10-31T07:00:00.000Z';
  assert.equal(buildRecoveryPlan([expired], policy(), NOW).fixtures.length, 0);
  const missing = fixture(); delete missing.match.awayGoals;
  assert.equal(buildRecoveryPlan([missing], policy(), NOW).excluded[0].reason, 'fixture_result_state_missing');
});

test('parent family configuration and policy identities are checked without changing A', () => {
  const changed = policy(); changed.familyA.playerProps = true;
  assert.throws(() => buildRecoveryPlan([fixture()], changed, NOW), /parent_execution_configuration_changed/);
  const differentC = policy(); differentC.familyC.modelVersion = 'C-other';
  assert.throws(() => buildRecoveryPlan([fixture()], differentC, NOW), /parent_execution_configuration_changed/);
  const record = fixture(); record.policy.descriptor.familyA.playerProps = true;
  assert.equal(buildRecoveryPlan([record], policy(), NOW).excluded[0].reason, 'source_policy_identity_mismatch');
});

test('v3 adopted C deployment can recover only under exactly the same current deployment policy', () => {
  const current = challengerExecutionPolicy({ source: 'adopted', revision: 'adoption:one', deployment: {
    ...policy().familyC, modelVersion: 'C-adopted', selectorPolicy: 'payout-aware-v1',
    probabilityConfigurationHash: 'a'.repeat(64), artifactHash: 'b'.repeat(64) } });
  const plan = buildRecoveryPlan([fixture('adopted', current)], current, NOW);
  assert.equal(plan.fixtures.length, 1); assert.equal(plan.policy.version, 'virtual-recommendation-v3');
  assert.deepEqual(plan.policy.familyA, current.familyA); assert.deepEqual(plan.policy.familyC, current.familyC);
  const newer = clone(current); newer.familyC.deploymentRevision = 'adoption:two';
  assert.equal(buildRecoveryPlan([fixture('old', current)], newer, NOW).excluded[0].reason, 'source_policy_not_current');
});

test('source input, origin and final decision references must match exactly', () => {
  const mutations = [
    record => { record.input.snapshot.forecasts.A = { changed: true }; },
    record => { record.decisions[0].originDecisionId = record.originDecisions[1].id; },
    record => { record.originInput.jobId = 'wrong-origin-job'; },
    record => { record.decisions[1].snapshot.effectiveExecutionDecisionId = 'other'; },
    record => { record.decisions[0].snapshot.stakeCents = 1; },
    record => { record.decisions[0].snapshot.recommended = true; },
    record => { record.input.capturedAt = '2026-10-31T09:00:00.000Z'; },
    record => { record.job.status = 'ERROR'; },
    record => { record.decisions.pop(); },
  ];
  for (const mutate of mutations) {
    const record = fixture(); mutate(record);
    const plan = buildRecoveryPlan([record], policy(), NOW);
    assert.equal(plan.fixtures.length, 0);
    assert.equal(plan.excluded.length, 1);
  }
});

test('allowlist is closed to three technical reasons; each family must independently qualify', () => {
  for (const reason of TECHNICAL_RECOVERY_REASONS) {
    const record = fixture(); decisionReason(record, 'A', reason); decisionReason(record, 'C', reason);
    assert.equal(buildRecoveryPlan([record], policy(), NOW).fixtures.length, 1);
  }
  const record = fixture(); decisionReason(record, 'A', 'app_prediction_unavailable');
  assert.equal(buildRecoveryPlan([record], policy(), NOW).excluded[0].reason, 'nontechnical_decision_preserved');
});

test('recursive recoveries, duplicate match records, malformed timestamps and oversized cohorts fail closed', () => {
  const record = fixture(), first = buildRecoveryPlan([record], policy(), NOW);
  assert.throws(() => buildRecoveryPlan([record], first.policy, NOW), /recovery_ancestry_not_supported/);
  const duplicate = buildRecoveryPlan([record, clone(record)], policy(), NOW);
  assert.equal(duplicate.fixtures.length, 0);
  assert.ok(duplicate.excluded.every(item => item.reason === 'duplicate_match_record'));
  assert.throws(() => buildRecoveryPlan([], policy(), '2026-10-31T08:00:00'), /recovery_time_requires_timezone/);
  assert.throws(() => buildRecoveryPlan(Array.from({ length: 101 }, () => fixture()), policy(), NOW), /recovery_record_limit_exceeded/);
  assert.equal(buildRecoveryPlan([null], policy(), NOW).excluded[0].reason, 'invalid_recovery_record');
});

test('completed recovery NO_BETs cannot reopen when funded matches shrink a second cohort', () => {
  const funded = fixture('funded'), sportAbstain = fixture('sport-abstain');
  const first = buildRecoveryPlan([funded, sportAbstain], policy(), NOW);
  assert.equal(first.fixtures.length, 2);
  funded.existingBets = [{ id: 'recovery-funded-bet', portfolioId: 'shadow_A' }];
  funded.existingRecoveries = [childRecovery(funded)];
  sportAbstain.existingRecoveries = [childRecovery(sportAbstain)];
  const second = buildRecoveryPlan([funded, sportAbstain], policy(), '2026-10-31T08:01:00.000Z');
  assert.equal(second.policy, null);
  assert.equal(second.policyHash, null);
  assert.deepEqual(second.excluded, [
    { matchId: 'funded', reason: 'existing_bet_preserved' },
    { matchId: 'sport-abstain', reason: 'prior_recovery_preserved' },
  ]);
});

test('any persisted recovery input or terminal child is preserved independently of its outcome', () => {
  for (const status of ['COMPLETED', 'SKIPPED', 'ERROR', 'CLAIMED']) {
    const record = fixture(); record.existingRecoveries = [childRecovery(record, { status })];
    assert.equal(buildRecoveryPlan([record], policy(), NOW).excluded[0].reason, 'prior_recovery_preserved');
  }
  for (const status of ['COMPLETED', 'SKIPPED']) {
    const record = fixture(); record.existingRecoveries = [childRecovery(record, { status, inputId: null })];
    assert.equal(buildRecoveryPlan([record], policy(), NOW).excluded[0].reason, 'prior_recovery_preserved');
  }
});

test('only failed or expired recovery children without persisted input can retry', () => {
  for (const child of [
    { status: 'ERROR', inputId: null },
    { status: 'CLAIMED', inputId: null, leaseExpiresAt: '2026-10-31T07:59:00.000Z' },
    { status: 'CLAIMED', inputId: null, leaseExpiresAt: NOW },
  ]) {
    const record = fixture(); record.existingRecoveries = [childRecovery(record, child)];
    assert.equal(buildRecoveryPlan([record], policy(), NOW).fixtures.length, 1);
  }
  const active = fixture(); active.existingRecoveries = [childRecovery(active, {
    status: 'CLAIMED', inputId: null, leaseExpiresAt: '2026-10-31T08:05:00.000Z' })];
  assert.equal(buildRecoveryPlan([active], policy(), NOW).excluded[0].reason, 'prior_recovery_in_progress');
});

test('missing, malformed and mismatched recovery evidence fails closed', () => {
  const missing = fixture(); delete missing.existingRecoveries;
  assert.equal(buildRecoveryPlan([missing], policy(), NOW).excluded[0].reason, 'existing_recovery_evidence_missing');
  const malformed = [null, {}, { status: 'UNKNOWN' }, { inputId: undefined }, { inputId: '' },
    { status: 'CLAIMED', inputId: null }, { status: 'CLAIMED', inputId: null, leaseExpiresAt: '2026-10-31T07:59:00' },
    { leaseExpiresAt: 'invalid' }];
  for (const fields of malformed) {
    const record = fixture();
    record.existingRecoveries = [fields === null ? null : fields && Object.keys(fields).length
      ? childRecovery(record, fields) : {}];
    assert.equal(buildRecoveryPlan([record], policy(), NOW).excluded[0].reason, 'existing_recovery_evidence_invalid');
  }
  for (const fields of [{ sourceJobId: 'wrong' }, { sourceInputId: 'wrong' }, { parentPolicyHash: 'f'.repeat(64) }]) {
    const record = fixture(); record.existingRecoveries = [childRecovery(record, fields)];
    assert.equal(buildRecoveryPlan([record], policy(), NOW).excluded[0].reason, 'existing_recovery_origin_mismatch');
  }
  const duplicate = fixture(); duplicate.existingRecoveries = [childRecovery(duplicate), childRecovery(duplicate)];
  assert.equal(buildRecoveryPlan([duplicate], policy(), NOW).excluded[0].reason, 'existing_recovery_evidence_invalid');
});


test('funded recovery requires the exact calibration pair, adopted descriptor and empty dynamic decisions', () => {
  const adopted = { ...fallbackChallengerState(), source: 'adopted', revision: 'deployment-one' };
  const parent = dynamicFundedExecutionPolicy(adopted);
  const record = fixture('funded-calibration', parent);
  decisionReason(record, 'A', 'a_calibration_miss');
  decisionReason(record, 'C', 'c_calibration_configuration_mismatch');
  for (const decision of record.decisions) {
    delete decision.snapshot.stakeCents;
    Object.assign(decision.snapshot, { selections: [], accountingMode: DYNAMIC_STAKE_MODE, stakeMode: DYNAMIC_STAKE_MODE });
  }
  const plan = buildRecoveryPlan([record], parent, NOW);
  assert.equal(plan.fixtures.length, 1);
  assert.deepEqual(plan.policy.recovery.allowedReasons, ['a_calibration_miss', 'c_calibration_configuration_mismatch']);
  assert.equal(plan.parentPolicyHash, researchHash(parent));
  assert.deepEqual(plan.policy.familyC, parent.familyC);
  for (const mutate of [
    row => decisionReason(row, 'A', 'odds_cache_only'),
    row => decisionReason(row, 'C', 'no_positive_ev'),
    row => { row.decisions[0].snapshot.selections = [{ market: '1x2' }]; },
    row => { row.decisions[1].snapshot.stakeCents = 100; },
    row => { row.decisions[1].snapshot.accountingMode = 'PAPER_FIXED_UNIT'; },
    row => { row.existingBets.push({ id: 'existing-dynamic', portfolioId: 'shadow_A' }); },
  ]) {
    const changed = clone(record); mutate(changed);
    assert.deepEqual(buildRecoveryPlan([changed], parent, NOW).fixtures, []);
  }
  assert.throws(() => buildRecoveryPlan([], { ...parent, unexpectedOverride: true }, NOW), /parent_execution_configuration_changed/);
  assert.throws(() => buildRecoveryPlan([], dynamicFundedExecutionPolicy(fallbackChallengerState()), NOW), /parent_execution_configuration_changed/);
});

test('commit quote expiry requires paired archived recommendations and exact prices that crossed the freshness limit', () => {
  const { paperSelectionKey } = require(moduleRoot + 'PaperBetSelections');
  const parent = dynamicFundedExecutionPolicy({ ...fallbackChallengerState(), source: 'adopted', revision: 'deployment-one' });
  const record = fixture('commit-quote-expiry', parent);
  const price = { market: '1x2', selection: 'homeWin', side: 'home', odds: 2, source: 'odds_api',
    bookmaker: 'Fixture bookmaker', priceType: 'prematch', timestampEvidence: 'provider_update', capturedAt: START, updatedAt: START };
  record.input.capturedAt = '2026-10-31T02:13:00.000Z';
  record.input.snapshot.quotes = [clone(price)];
  record.input.snapshot.quoteSnapshots = { A: [clone(price)], C: [clone(price)] };
  for (const decision of record.decisions) {
    decisionReason(record, decision.family, 'real_fresh_quote_required');
    delete decision.snapshot.stakeCents;
    Object.assign(decision.snapshot, { selections: [], accountingMode: DYNAMIC_STAKE_MODE, stakeMode: DYNAMIC_STAKE_MODE,
      quote: clone(price), selection: price.selection, market: price.market, selectionKey: paperSelectionKey(price),
      recommended: true, validated: true, rejectedSelections: [{ selection: price.selection, reason: 'real_fresh_quote_required' }] });
  }
  const bindSnapshot = row => {
    row.input.inputHash = researchHash(row.input.snapshot);
    for (const decision of row.decisions) decision.snapshot.inputHash = row.input.inputHash;
    return row;
  };
  const plan = buildRecoveryPlan([bindSnapshot(record)], parent, NOW);
  assert.equal(plan.fixtures.length, 1);
  assert.equal(plan.sources[0].sourceInputCapturedAt, record.input.capturedAt);
  assert.deepEqual(plan.policy.recovery.allowedReasons, ['real_fresh_quote_required']);
  for (const mutate of [
    row => { row.input.capturedAt = '2026-10-31T02:12:00.000Z'; },
    row => { row.input.snapshot.observedAt = '2026-10-31T02:12:01.000Z'; },
    row => { row.input.snapshot.quoteSnapshots.A = []; },
    row => { row.input.snapshot.quotes = []; },
    row => { row.decisions[0].snapshot.rejectedSelections.push({ selection: 'draw', reason: 'selection_quote_mismatch' }); },
    row => { row.decisions[0].snapshot.recommended = false; },
    row => {
      const observed = quote => { quote.timestampEvidence = 'observed_snapshot'; };
      observed(row.input.snapshot.quotes[0]);
      observed(row.input.snapshot.quoteSnapshots.A[0]);
      observed(row.decisions[0].snapshot.quote);
    },
  ]) {
    const changed = clone(record); mutate(changed);
    assert.deepEqual(buildRecoveryPlan([bindSnapshot(changed)], parent, NOW).excluded,
      [{ matchId: record.match.matchId, reason: 'commit_quote_expiry_not_verified' }]);
  }
  const oneSided = clone(record);
  decisionReason(oneSided, 'A', 'app_no_recommendation');
  assert.equal(buildRecoveryPlan([oneSided], parent, NOW).excluded[0].reason, 'nontechnical_decision_preserved');
});


test('stale-source recovery requires both families blocked solely by the same calendar that expired during the run', () => {
  const { calendarExpiredDuringRun, calendarRecovered, staleCalendarPair } = require('../dist/research/CalendarRecoveryEvidence');
  const start = '2026-10-31T09:00:00.000Z', checked = '2026-10-31T09:15:03.000Z';
  const denied = { eligible: false, reasons: ['source_feed_stale','calendar_stale_or_unavailable'] };
  const receipt = { requestedAt: start, acquiredAt: start, finishedAt: start, contentSha256: 'a'.repeat(64), payloadSha256: 'b'.repeat(64) };
  const snapshot = { match: { matchId: 'one' }, observedAt: checked, metadata: { sourceAdmission: {
    matchId: 'one', asOf: checked, common: denied, families: { A: denied, C: denied }, markets: { goal: { A: denied, C: denied } } } } };
  assert.equal(calendarExpiredDuringRun(snapshot,start,receipt),true);
  const unrelated = structuredClone(snapshot);
  unrelated.metadata.sourceAdmission.families.A = { eligible: false, reasons: ['source_feed_stale', 'a_calibration_miss'] };
  assert.equal(calendarExpiredDuringRun(unrelated,start,receipt),false);
  assert.equal(calendarExpiredDuringRun(snapshot,start,null),false);
  assert.equal(calendarExpiredDuringRun(snapshot,'2026-10-31T09:15:00.000Z',receipt),false);
  assert.equal(calendarExpiredDuringRun(snapshot,start,{ ...receipt, finishedAt: checked }),false);
  assert.equal(staleCalendarPair({ A: 'real_fresh_quote_required', C: 'source_feed_stale' }),false);
  const fresh = { ...snapshot, observedAt: start, metadata: { sourceAdmission: { matchId: 'one', asOf: start,
    common: { eligible: true, reasons: [] }, calendarEvidence: { attempt: start, acquisition: start, action: 'NO_CHANGE',
      contentSha256: receipt.contentSha256, payloadSha256: receipt.payloadSha256, mappingSha256: 'c'.repeat(64), importManifestSha256: 'd'.repeat(64) } } } };
  assert.equal(calendarRecovered(fresh,start,Date.parse(start)+899999,receipt),true);
  assert.equal(calendarRecovered(fresh,start,Date.parse(start)+900000,receipt),false);
  assert.equal(calendarRecovered(fresh,start,Date.parse(start),{ ...receipt, contentSha256: 'e'.repeat(64) }),false);
});
