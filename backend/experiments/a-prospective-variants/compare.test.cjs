'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { hashCanonical } = require('../../scripts/model-a-shadow-dedup');
const { compare, correctedInput, nativeIsotonic, pythonBatch, verifyMean, verifyRelease } = require('./compare.cjs');
const { observedBlend, postBlend } = require('./post-blend.cjs');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const controls = require('./frozen-controls.json');
const release = require('./release-20261210-cartellini.json');
const now = Date.parse('2027-01-03T08:45:00Z');
const forecastAt = '2027-01-03T08:00:00.000Z';
const digest = ch => ch.repeat(64);
const unavailable = reason => ({status:'unavailable',reason});

function fixture() {
  const raw = {homeWin:.45, draw:.28, awayWin:.27, btts:.48, bttsNo:.52};
  for (const [i,k] of ['05','15','25','35','45'].entries()) {
    raw['over'+k] = [.91,.73,.5,.3,.16][i]; raw['under'+k] = 1 - raw['over'+k];
  }
  for (const [i,k] of ['155','205','255'].entries()) {
    raw['shotsOver'+k] = [.9,.68,.45][i]; raw['shotsUnder'+k] = 1 - raw['shotsOver'+k];
  }
  const id = release.correctedAppIdentities[0] ?? {codeHash:digest('a'),configHash:digest('b')};
  const model = {source:'PredictionService',version:'APP-A-abcd',stateHash:digest('c'),...id};
  const f = {matchId:'example',runId:'test',jobId:'example-job',competition:'Serie A',inputId:'example-input',
    kickoffAt:'2027-01-03T15:00:00.000Z', forecastAt,observedAt:forecastAt,inputCapturedAt:forecastAt,
    decisionAt:forecastAt,packetHash:digest('d'),inputHash:digest('e'),model,rawProbabilities:raw,
    rawProbabilitySha256:hashCanonical(raw),offers:[]};
  f.correctedSporting = {schema:'a-observed-corrected-sporting-v1',matchId:f.matchId,forecastAt,
    rawProbabilities:raw, rawProbabilitySha256:hashCanonical(raw), model,shotMeans:{home:15,away:11},
    targetTeams:{homeTeamId:'home',awayTeamId:'away'},
    parameterUse:{producerId:'PredictionService.fitModelForCompetition.raw-v1',parameterRecordSha256:digest('a'),
      homeAdvantageEncoding:'raw',rawOrStored:.4,appliedScale:.5,effectiveLoaded:.2}};
  return f;
}

function document(f) {
  const d={schemaVersion:'model-a-nightly-shadow-observations-v1',family:'A',readOnly:true,runId:'test',
    extractedAt:'2027-01-03T08:40:00.000Z',fixtures:[f]};
  d.captureBindingSha256=hashCanonical({runId:d.runId,fixtures:d.fixtures});
  d.contentSha256=hashCanonical(d);
  return d;
}

function feature(f) {
  const configurationHash=controls.shotRecipe.featureConfigurationHash, fitCutoffAt='2027-01-01T00:00:00.000Z',
    trainingAvailableThrough='2026-12-30T00:00:00.000Z';
  const m={home:14,away:11,total:25,nLeague:450,nHome:24,nAway:24,trainingAvailableThrough,
    configurationHash,inputHash:f.inputHash,fitHash:digest('b'),trainingIdsSha256:digest('c'),trainingPrefixSha256:digest('d')};
  const fitSummary={schemaVersion:'a1-monthly-fit-summary-v1',competition:f.competition,homeTeamId:'home',awayTeamId:'away',
    sourceStageInputContentSha256:document(f).contentSha256,
    trainingIdsSha256:hashCanonical({shots:m.trainingIdsSha256}),trainingPrefixSha256:hashCanonical({shots:m.trainingPrefixSha256}),
    trainingDatasetSha256:digest('d'),configurationHash,
    trainingAvailableThrough,fitCutoffAt,means:{shots:m}};
  return {matchId:f.matchId,inputId:f.inputId,inputHash:f.inputHash,prematchSnapshotSha256:f.inputHash,
    kickoffAt:f.kickoffAt,forecastAt:f.forecastAt,competition:f.competition,homeTeamId:'home',awayTeamId:'away',
    a1CountMeans:{configurationHash,inputHash:f.inputHash,fitCutoffAt,trainingAvailableThrough,
      shots:m,fitSummary,fitHash:hashCanonical(fitSummary)}};
}

const { createHash } = require('node:crypto');
const { operationalPredictionCodeHash } = require('../../dist-model-a/services/CanonicalBetRecommendation');

test('amendment preserves the frozen predecessor and admits only the compiled corrected producer', () => {
  const previousBytes = fs.readFileSync(path.join(__dirname, 'release.json'));
  assert.equal(createHash('sha256').update(previousBytes).digest('hex'),
    '4df1688a5d0b5ecd4f0be1d2fdaf9c49b1718a0a14031935edaec887e900c3d4');
  const previous = JSON.parse(previousBytes);
  assert.deepEqual(release.correctedAppIdentities.map(identity => identity.codeHash), [operationalPredictionCodeHash()]);
  const fixtureForCurrent = fixture();
  assert.equal(correctedInput(fixtureForCurrent, document(fixtureForCurrent), now, release), fixtureForCurrent.correctedSporting);
  assert.throws(() => correctedInput(fixtureForCurrent, document(fixtureForCurrent), now, previous),
    /corrected_sporting_identity_mismatch/);
  const oldFixture = fixture();
  Object.assign(oldFixture.model, previous.correctedAppIdentities[0]);
  assert.throws(() => correctedInput(oldFixture, document(oldFixture), now, release), /corrected_sporting_identity_mismatch/);
});

test('real frozen bytes, native curves and single scale identity; no fitted state learned in the runner',()=>{
  assert.match(verifyRelease(),/^[a-f0-9]{64}$/);
  const f=fixture(), d=document(f), checked={...release,correctedAppIdentities:[f.model]};
  assert.equal(correctedInput(f,d,now,checked),f.correctedSporting);
  f.correctedSporting.parameterUse.effectiveLoaded=.1;
  assert.throws(()=>correctedInput(f,d,now,checked),/parameter_use_unverified/);
  f.correctedSporting.parameterUse.effectiveLoaded=.2;
  f.correctedSporting.rawProbabilitySha256=digest('f');
  assert.throws(()=>correctedInput(f,d,now,checked),/vector_binding_invalid/);
  assert.throws(()=>correctedInput(f,d,now,{...release,correctedAppIdentities:[]}),/identity_mismatch/);
});

test('paired sporting controls share a goal distribution; impossible event combinations abstain even if normalized',()=>{
  const f=fixture(), raw=f.rawProbabilities, league=f.competition;
  const item={raw,competition:league,nativeIsotonic:nativeIsotonic(raw,league,controls),
    meanNB:25,meanA0:26,fitHash:digest('b')};
  const bad={...item,raw:{...raw,btts:.8,bttsNo:.2}};
  const [good,rejected,missing]=pythonBatch([item,bad,{...item,featureError:'a1_monthly_features_missing'}]);
  assert.equal(good.goals.status,'predicted');assert.equal(good.shots.status,'predicted');
  for (const [arm,p] of Object.entries(good.goals.probabilities)) {
    assert.ok(p.btts<=p.over15);
    assert.equal(good.goals.derivedProbabilities[arm].double_chance_1x,p.homeWin+p.draw);
    assert.equal(good.goals.derivedProbabilities[arm].dnb_home,p.homeWin/(p.homeWin+p.awayWin));
    assert.equal(Object.keys(p).length,15);
  }
  assert.equal(rejected.goals.reason,'no_common_score_distribution');
  assert.equal(rejected.shots.status,'predicted');
  assert.equal(missing.goals.status,'predicted');assert.equal(missing.shots.reason,'a1_monthly_features_missing');
  assert.deepEqual(good.shots.means,{raw:26,nb:25});
  assert.ok(Object.values(good.shots.probabilities).every(v=>Object.keys(v).length===6));
});

test('unverified shot means, wrong teams, and mismatched monthly receipts abstain',()=>{
  const f=fixture(), m=feature(f);
  const digest=document(f).contentSha256;
  assert.equal(verifyMean(f,m,controls,digest).meanNB,25);
  m.homeTeamId='unrelated';assert.throws(()=>verifyMean(f,m,controls,digest),/fit_binding_invalid/);m.homeTeamId='home';
  m.a1CountMeans.shots.nLeague=299;m.a1CountMeans.fitHash=hashCanonical(m.a1CountMeans.fitSummary);
  assert.throws(()=>verifyMean(f,m,controls,digest),/fit_support_invalid/);
});

test('old contextual packet, kickoff and tampered content cannot supply corrected predictions',()=>{
  const f=fixture();delete f.correctedSporting;
  const d=document(f);
  assert.deepEqual(compare(d,null,()=>now).fixtures[0].goals,unavailable('corrected_sporting_observation_missing'));
  assert.equal(compare(d,null,()=>Date.parse(f.kickoffAt)).fixtures[0].goals.reason,'fixture_outside_prematch_window');
  d.family='C';assert.throws(()=>compare(d,null,()=>now),/invalid_stage_input/);
  d.family='A';d.fixtures[0].inputHash=digest('f');assert.throws(()=>compare(d,null,()=>now),/invalid_stage_input_hash/);
});

test('paired full fixture and bound count inputs work without bookmaker offers; scores never enter prospective inputs',()=>{
  const f=fixture(), d=document(f), m=feature(f);
  const features={schemaVersion:'a-prospective-a1-means-v1',sourceStageInputContentSha256:d.contentSha256,
    readOnly:true,rigorousEligible:false,runId:d.runId,createdAt:d.extractedAt,fixtures:[m]};
  features.contentSha256=hashCanonical(features);
  const r=compare(d,features,()=>now);
  assert.equal(r.fixtures[0].goals.status,'predicted');
  assert.equal(r.fixtures[0].shots.status,'predicted');
  assert.equal(r.fixtures[0].postBlend.length,0);
  assert.deepEqual(r.fixtures[0].shots.means,{raw:26,nb:25});
  f.extra={settledAt:'unexpected'};assert.throws(()=>compare(document(f),null,()=>now),/outcome_present/);
});

test('CLI retries reuse complete immutable receipt and reject modification',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'compare-variants-test-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const input=path.join(dir,'stage.json'), out=path.join(dir,'comparison.json');
  const f=fixture();delete f.correctedSporting;
  fs.writeFileSync(input,JSON.stringify(document(f)));
  const run=()=>spawnSync(process.execPath,[path.join(__dirname,'compare.cjs'),'--input',input,'--output',out],{encoding:'utf8'});
  assert.equal(run().status,0);const bytes=fs.readFileSync(out);
  assert.equal(JSON.parse(run().stdout).publication,'existing');assert.deepEqual(fs.readFileSync(out),bytes);
  const stale=JSON.parse(bytes);stale.coverage.fixtures=9;fs.writeFileSync(out,JSON.stringify(stale));
  assert.match(run().stderr,/existing_comparison_conflict/);
});

test('bookmaker- and stage-bound exact native blend with abstentions for stale or incomplete evidence',()=>{
  const f=fixture(), boardId=digest('a');
  for (const [side,key] of [['yes','btts'],['no','bttsNo']]) {
    const source={boardKind:'bookmaker',boardId,jobId:f.jobId,runId:f.runId,rowId:hashCanonical(key),
      selection:key,forecastAt,inferredAt:forecastAt,stateHash:f.model.stateHash};
    const e={schema:'a-observed-native-blend-v1',modelProbability:f.rawProbabilities[key],
      calibrationInput:f.rawProbabilities[key],marketProbabilityNoVig:.5,modelWeight:.74,marketWeight:.26,
      applied:true,calibrationStatus:'none',hasCompanionOdds:true,odds:2,companionOdds:[2],
      rawProbabilitySha256:f.correctedSporting.rawProbabilitySha256};
    e.outputProbability=observedBlend(e.modelProbability,e);
    const quote={market:'btts',bookmaker:'test bookmaker',side,selection:key,source:'odds_api',priceType:'prematch',
      timestampEvidence:'provider_update',odds:2,capturedAt:forecastAt,updatedAt:forecastAt};
    f.offers.push({matchId:f.matchId,kickoffAt:f.kickoffAt,model:f.model,quote,provenance:[source],primary:source,
      blendEvidence:e,probabilities:{contextual:e.modelProbability,calibrated:e.modelProbability,
        marketNoVig:.5,blended:e.outputProbability}});
  }
  const v={goals:{status:'predicted',probabilities:{raw:f.rawProbabilities,isotonic:f.rawProbabilities,
    platt:f.rawProbabilities}},shots:unavailable('none'),sourceModel:f.model,rawSportingSha256:f.rawProbabilitySha256};
  assert.ok(postBlend(f,v).every(r=>r.status==='predicted'));
  f.offers[0].blendEvidence.marketWeight=.3;
  assert.equal(postBlend(f,v)[0].reason,'native_blend_trace_mismatch');
  f.offers[0].quote.updatedAt='2027-01-03T07:30:00Z';
  assert.equal(postBlend(f,v)[0].reason,'price_not_verified_at_inference');
  assert.equal(postBlend(f,v)[1].reason,'incomplete_or_conflicting_book');
  const rows=(pairs)=>pairs.map(([selection,p])=>({selection,probabilities:{raw:p,platt:p,isotonic:p}}));
  assert.deepEqual(pythonBatch([rows([['btts',.4],['bttsNo',.6]]),rows([['btts',.8],['over15',.5]]),
    rows([['shotsOver155',.3],['shotsOver255',.5]])],['--quote-feasibility']),[true,false,false]);
});

test('paired post-blend keeps direct and reconciled estimates distinct; absent opposite prices stay unavailable',()=>{
  const q=(selection,side,p)=>({selection,quote:{market:'btts',side,updatedAt:forecastAt,capturedAt:forecastAt},
    probabilities:{raw:p,platt:p,isotonic:p}});
  const yes=q('btts','yes',.51),no=q('bttsNo','no',.52);
  const [paired,partial]=pythonBatch([[yes,no],[yes]],['--quote-reconcile']);
  assert.ok(Math.abs(paired[0].probabilities.platt-.495)<1e-12);
  assert.ok(Math.abs(paired[0].probabilities.platt+paired[1].probabilities.platt-1)<1e-12);
  assert.equal(yes.probabilities.platt,.51);
  assert.deepEqual(partial,[{reason:'incomplete_paired_market_group'}]);
});
