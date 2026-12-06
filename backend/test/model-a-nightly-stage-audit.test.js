'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
const {evaluateBundle,mergeBundles,noVigFor,canonical,parseArguments}=require('../scripts/model-a-nightly-stage-audit');
const hash=x=>createHash('sha256').update(canonical(x)).digest('hex');
const options={mode:'technical',cutoff:'2026-12-05T23:00:00Z'};
const clone=x=>JSON.parse(JSON.stringify(x));
function fixture(){
 const quote={market:'totals',selection:'over25',side:'over',line:2.5,odds:2,bookmaker:'Real Book',source:'odds_api',priceType:'prematch',capturedAt:'2026-12-05T09:00:00Z',updatedAt:'2026-12-05T08:59:50Z',timestampEvidence:'provider_update'};
 const packet={schemaVersion:'nightly-a-stages-v1',family:'A',jobId:'job-1',runId:'run-1',originInputId:'origin-1',matchId:'match-1',kickoffAt:'2026-12-05T12:00:00Z',captureCompletedAt:'2026-12-05T09:01:00Z',inputAvailableThrough:null,
 boards:[{boardId:'board-1',kind:'bookmaker',asOf:'2026-12-05T09:00:30Z',inferredAt:'2026-12-05T09:00:40Z',model:{version:'A-v1',codeHash:'a'.repeat(64),configHash:'b'.repeat(64),stateHash:'c'.repeat(64)},quotesSupplied:2,
 rows:[{rowId:'over',selection:'over25',selectionKey:'over25',market:'totals',status:'eligible_opportunity',confidence:'HIGH',stagePath:'operational_opportunity',quote,
 probabilities:{contextual:.8,calibrated:.7,blended:.6,decision:.6,marketNoVig:.5}},
 {rowId:'under',selection:'under25',market:'totals',status:'prefilter_only',confidence:null,stagePath:'operational_opportunity',quote:{...quote,selection:'under25',side:'under'},
 probabilities:{contextual:.2,calibrated:.3,blended:.4,decision:null,marketNoVig:.5}}]}]};
 return {schemaVersion:'model-a-nightly-stage-audit-export-v1',observations:[packet],outcomes:[{id:'result-1',matchId:'match-1',kickoffAt:packet.kickoffAt,source:'understat',observedAt:'2026-12-05T14:00:00Z',recordedAt:'2026-12-05T14:01:00Z',homeGoals:2,awayGoals:1}]};
}
test('paired metrics, bias and reliability compare exactly same examples, discard strata survive',()=>{
 const report=evaluateBundle(fixture(),options);
 assert.equal(report.evaluatedRows,2);assert.equal(report.evaluatedMatches,1);
 const pair=report.primary.processes['bookmaker|operational_opportunity'].paired.contextual_to_calibrated;
 assert.equal(pair.count,2);assert.ok(Math.abs(pair.metrics.contextual.brier-.04)<1e-12);
 assert.ok(Math.abs(pair.metrics.calibrated.brier-.09)<1e-12);
 assert.ok(Math.abs(pair.differences.calibrated_minus_contextual.deltaBrier-.05)<1e-12);
 assert.ok(Math.abs(pair.metrics.contextual.bias)<1e-12);
 assert.equal(pair.byAdmission.admissible.count,1);assert.equal(pair.byAdmission.discarded.count,1);
 assert.equal(report.primary.processes['bookmaker|operational_opportunity'].commonFiveStage.count,1);
 assert.equal(report.primary.processes['bookmaker|operational_opportunity'].paired.contextual_to_decision.count,1);
 assert.equal(pair.metrics.contextual.deciles[8].count,1);
 assert.ok(Math.abs(pair.metrics.contextual.logLoss+Math.log(.8))<1e-12);
});
test('strict mode does not turn local observed time or model hash into input availability',()=>{
 const pins={...options,mode:'strict',expectedCodeHash:'a'.repeat(64),expectedConfigHash:'b'.repeat(64),resultSource:'understat'};
 let bundle=fixture();assert.equal(evaluateBundle(bundle,pins).evaluatedRows,0);
 const packet=bundle.observations[0],snapshot={known:'past'};
 packet.inputAvailableThrough='2026-12-05T08:00:00Z';packet.provenance={classification:'verified',rigorousEligible:true,inputSnapshotHash:hash(snapshot),snapshot};
 assert.equal(evaluateBundle(bundle,pins).evaluatedRows,0); // v1 cannot attest availability, even with a claimed hash.
 packet.provenance.snapshot.known='altered';assert.equal(evaluateBundle(bundle,pins).excluded.strict_v1_input_availability_unattested,1);
 assert.throws(()=>evaluateBundle(fixture(),{...options,mode:'strict'}),/strict_identity_pins_required/);
});
test('future inputs, quotes, results and mismatched kickoff do not enter scores',()=>{
 let b=fixture();b.observations[0].inputAvailableThrough='2026-12-05T10:00:00Z';assert.equal(evaluateBundle(b,options).evaluatedRows,0);
 b=fixture();b.observations[0].boards[0].rows[0].quote.updatedAt='2026-12-05T09:02:00Z';assert.equal(evaluateBundle(b,options).excluded.quote_update_time_invalid,1);
 b=fixture();assert.equal(evaluateBundle(b,{...options,cutoff:'2026-12-05T13:00:00Z'}).evaluatedRows,0);
 b=fixture();b.outcomes[0].kickoffAt='2026-12-05T12:01:00Z';assert.equal(evaluateBundle(b,options).evaluatedRows,0);
 b=fixture();b.observations[0].captureCompletedAt=b.observations[0].kickoffAt;assert.equal(evaluateBundle(b,options).evaluatedRows,0);
});
test('missing quote update is technical only and cannot fabricate no-vig comparison',()=>{
 const b=fixture();for(const r of b.observations[0].boards[0].rows){delete r.quote.updatedAt;r.quote.timestampEvidence='observed_snapshot';}
 const report=evaluateBundle(b,options);assert.equal(report.evaluatedRows,2);assert.equal(report.stageCoverage.marketNoVig,0);
 assert.equal(report.primary.processes['bookmaker|operational_opportunity'].paired.contextual_to_calibrated.byQuoteProvenance.update_time_missing.count,2);
});
test('no-vig companions require exact bookmaker, source, capture, update, market and line',()=>{
 const b=fixture(),rows=b.observations[0].boards[0].rows,q=rows[0].quote;
 assert.equal(noVigFor(q,rows.map(r=>r.quote)),.5);
 for(const field of ['bookmaker','source','capturedAt','updatedAt','line']){
  const supplied=rows.map(r=>clone(r.quote));supplied[1][field]=field==='line'?3.5:'different';assert.equal(noVigFor(q,supplied),null);
 }
 const report=evaluateBundle(b,options);assert.equal(report.primary.processes['bookmaker|operational_opportunity'].paired.contextual_to_marketNoVig.count,2);
});
test('synthetic, anonymous and postmatch quotes are rejected instead of bookmaker baselines',()=>{
 for(const change of [{source:'model_completion'},{usedSyntheticOdds:true},{bookmaker:''},{priceType:'live'}]){
  const b=fixture();Object.assign(b.observations[0].boards[0].rows[0].quote,change);
  assert.equal(evaluateBundle(b,options).excluded.real_prematch_quote_identity_unverified,1);
 }
});
test('DNB and split-stake distributions are never binarized even when settled as full wins',()=>{
 for(const q of [{market:'dnb',selection:'dnb_home',side:'home'},{market:'asian_handicap',selection:'ah',side:'home',line:-.25},{market:'totals',selection:'over3',side:'over',line:3}]){
  const b=fixture(),r=b.observations[0].boards[0].rows[0];b.observations[0].boards[0].rows=[r];r.market=q.market;r.selection=q.selection;Object.assign(r.quote,q);r.probabilities.marketNoVig=null;
  const report=evaluateBundle(b,options);assert.equal(report.evaluatedRows,0);assert.equal(report.nonbinary.count,1);
 }
});
test('idempotence is order stable and conflicting immutable identity fails closed',()=>{
 const b=fixture();b.observations.push(clone(b.observations[0]));const r=evaluateBundle(b,options);assert.equal(r.evaluatedRows,2);assert.equal(r.coverage.duplicates,2);
 assert.deepEqual(evaluateBundle(b,options),evaluateBundle(b,options));
 b.observations[1].boards[0].rows[0].probabilities.contextual=.9;
 assert.throws(()=>evaluateBundle(b,options),/duplicate_identity_conflict/);
});
test('conflicting results and source identity pin cannot select a favorable label',()=>{
 const b=fixture();b.outcomes.push({...b.outcomes[0],id:'result-2',homeGoals:0,awayGoals:0});
 assert.equal(evaluateBundle(b,options).evaluatedRows,0);assert.equal(evaluateBundle(b,options).excluded.conflicting_result_identity,1);
 assert.equal(evaluateBundle(fixture(),{...options,resultSource:'football_data_org'}).evaluatedRows,0);
});
test('model code/config/state remain explicit; invalid stages remain absent',()=>{
 const b=fixture();b.observations[0].boards[0].rows[0].probabilities.calibrated=NaN;
 const r=evaluateBundle(b,options);assert.equal(r.primary.processes['bookmaker|operational_opportunity'].paired.contextual_to_calibrated.count,1);
 assert.equal(Object.keys(r.primary.processes['bookmaker|operational_opportunity'].paired.contextual_to_blended.byModel).length,1);
 assert.equal(evaluateBundle(fixture(),{...options,expectedCodeHash:'d'.repeat(64)}).evaluatedRows,0);
 assert.throws(()=>parseArguments(['--input','a','--out','b','--cutoff','2026-12-05T23:00:00Z','--mode','technical','--mode','strict']),/arguments_invalid/);
});
test('single decision probabilities are scored without requiring any earlier stage',()=>{
 const b=fixture(),board=b.observations[0].boards[0];board.rows=[board.rows[0]];
 board.rows[0].probabilities={decision:.6};
 const report=evaluateBundle(b,options),process=report.primary.processes['bookmaker|operational_opportunity'];
 assert.equal(process.stages.decision.count,1);
 assert.ok(Math.abs(process.stages.decision.metrics.decision.brier-.16)<1e-12);
 assert.equal(process.paired.contextual_to_decision.count,0);
});
test('prefilter calibration and emitted calibration remain distinct processes',()=>{
 const b=fixture(),board=b.observations[0].boards[0];
 board.rows[0].calibrationInput=.75;
 board.rows[1].stagePath='prefilter_board';board.rows[1].calibrationInput=.22;
 const report=evaluateBundle(b,options);
 const emitted=report.primary.processes['bookmaker|operational_opportunity'];
 const prefilter=report.primary.processes['bookmaker|prefilter_board'];
 assert.equal(emitted.stages.calibrationInput.count,1);assert.equal(prefilter.stages.calibrationInput.count,1);
 assert.match(emitted.stageSemantics.calibrationInput,/post-isotonic/);
 assert.match(prefilter.stageSemantics.calibrationInput,/prefilter/);
 assert.equal(report.byStagePath.prefilter_board.rows,1);
});
test('primary prefers real sheet copies despite different request state hashes',()=>{
 const b=fixture(),aggregate=clone(b.observations[0].boards[0]);
 aggregate.boardId='aggregate-copy';aggregate.kind='aggregate';aggregate.model.stateHash='d'.repeat(64);
 aggregate.asOf='2026-12-05T09:00:10Z';aggregate.inferredAt='2026-12-05T09:00:20Z';
 b.observations[0].boards.push(aggregate);
 const report=evaluateBundle(b,options);
 assert.equal(report.evaluatedRows,4);assert.equal(report.primary.rows,2);assert.equal(report.primary.aggregateDuplicates,2);
 assert.ok(report.processes['aggregate|operational_opportunity']);
 assert.equal(Object.keys(report.primary.processes).length,1);
});
test('primary collapses retries of unchanged provider update across jobs and capture times',()=>{
 const b=fixture(),retry=clone(b.observations[0]);retry.jobId='job-2';retry.captureCompletedAt='2026-12-05T09:03:00Z';
 retry.boards[0].boardId='retry';retry.boards[0].asOf='2026-12-05T09:02:30Z';retry.boards[0].inferredAt='2026-12-05T09:02:40Z';
 for(const r of retry.boards[0].rows)r.quote.capturedAt='2026-12-05T09:02:00Z';
 b.observations.unshift(retry);
 const report=evaluateBundle(b,options);
 assert.equal(report.primary.rows,2);assert.equal(report.primary.retryDuplicates,2);
 assert.equal(report.primary.processes['bookmaker|operational_opportunity'].stages.decision.count,1);
});
test('primary balances fixtures, selections and bookmakers after alias normalization on the paired cohort', () => {
 const b = fixture(), packet = b.observations[0], first = packet.boards[0].rows[0];
 const under = packet.boards[0].rows[1];
 packet.boards[0].rows = [first, under, {
  ...clone(first), rowId: 'legacy-over', selection: 'over2.5', quote: { ...first.quote, selection: 'over2.5' },
 }, {
  ...clone(first), rowId: 'second-offer-same-book', quote: { ...first.quote, odds: 2.1 },
 }];
 // With two books and two offers at the first one, weights on the Over
 // selection are 1/8, 1/8 and 1/4. The Under selection has 1/2.
 const secondBook = { ...clone(packet.boards[0]), boardId: 'second-book', rows: [{
  ...clone(first), rowId: 'other-book-offer',
  quote: { ...first.quote, bookmaker: 'Another Book' },
  probabilities: { ...first.probabilities, contextual: .4, calibrated: .5, marketNoVig: null },
 }] };
 packet.boards.push(secondBook);
 const another = clone(packet);
 another.jobId = 'job-2';
 another.matchId = 'match-2';
 another.boards = [{ ...another.boards[0], rows: [another.boards[0].rows[0]] }];
 b.observations.push(another);
 b.outcomes.push({ ...b.outcomes[0], id: 'result-2', matchId: 'match-2' });
 const report = evaluateBundle(b, options);
 assert.equal(report.primary.rows, 5);
 assert.equal(report.primary.retryDuplicates, 1);
 const pair = report.primary.processes['bookmaker|operational_opportunity'].paired.contextual_to_calibrated;
 assert.equal(pair.count, 5);
 assert.equal(pair.metrics.contextual.totalWeight, 2);
 assert.ok(Math.abs(pair.metrics.contextual.brier - .08) < 1e-12);
 assert.ok(Math.abs(pair.metrics.contextual.observedRate - .75) < 1e-12);
 assert.equal(pair.metrics.contextual.deciles[4].weight, .25);
 // Missing comparison stages remove that observation from both arms.
 secondBook.rows[0].probabilities.calibrated = null;
 const paired = evaluateBundle(b, options).primary.processes['bookmaker|operational_opportunity'].paired.contextual_to_calibrated;
 assert.equal(paired.count, 4);
 assert.ok(Math.abs(paired.metrics.contextual.brier - .04) < 1e-12);
});
test('an unchanged quote stays separately observed when probability stages or admission change', () => {
 const b = fixture(), packet = b.observations[0], original = packet.boards[0];
 const updated = clone(original);
 updated.boardId = 'new-stage';
 updated.rows = [updated.rows[0]];
 updated.rows[0].status = 'emitted_opportunity';
 updated.rows[0].probabilities.contextual = .7;
 packet.boards.push(updated);
 const report = evaluateBundle(b, options);
 assert.equal(report.primary.rows, 3);
 assert.equal(report.primary.retryDuplicates, 0);
});
test('reliability is independent of EV, allocation, thresholds and confidence labels',()=>{
 const original=fixture(),modified=clone(original);
 for(const row of modified.observations[0].boards[0].rows){row.ev=1000;row.qualityEvidence={dynamicEvThreshold:999};row.confidence='LOW';}
 const a=evaluateBundle(original,options).primary.processes['bookmaker|operational_opportunity'].stages.contextual;
 const b=evaluateBundle(modified,options).primary.processes['bookmaker|operational_opportunity'].stages.contextual;
 assert.deepEqual(a.metrics,b.metrics);
});
test('statistical outcomes require explicit immutable fields and booking points count every red twice',()=>{
 const b=fixture(),r=b.observations[0].boards[0].rows[0];b.observations[0].boards[0].rows=[r];
 r.market='cards_total';r.selection='cardsTotalOver45';Object.assign(r.quote,{market:r.market,selection:r.selection,line:4.5,side:'over'});
 r.probabilities.marketNoVig=null;
 assert.equal(evaluateBundle(b,options).excluded.unsupported_or_incomplete_market_outcome,1);
 const result=b.outcomes[0];
 result.statistics=Object.fromEntries(['home_yellow_cards','away_yellow_cards','home_red_cards','away_red_cards'].map((field,index)=>[field,
 {value:[2,2,1,0][index],matchId:result.matchId,kickoffAt:result.kickoffAt,source:'understat',evidenceHash:'a'.repeat(64),observedAt:result.observedAt,recordedAt:result.recordedAt}]));
 const report=evaluateBundle(b,options);
 assert.equal(report.evaluatedRows,1);
 assert.equal(report.primary.processes['bookmaker|operational_opportunity'].stages.contextual.metrics.contextual.observedRate,1);
 result.statistics.home_red_cards.kickoffAt='2026-12-05T12:01:00Z';
 assert.equal(evaluateBundle(b,options).evaluatedRows,0);
});
test('no-vig uses exact price normalization rather than rounded displayed probability',()=>{
 const b=fixture(),rows=b.observations[0].boards[0].rows;
 rows[0].quote.odds=2.78;rows[1].quote.odds=1.46;
 const exact=(1/2.78)/(1/2.78+1/1.46);
 rows[0].probabilities.marketNoVig=exact;rows[1].probabilities.marketNoVig=1-exact;
 assert.equal(evaluateBundle(b,options).stageCoverage.marketNoVig,2);
});
test('report grouping does not expand one model group per request state hash',t=>{
 const seed=fixture(),bundle={schemaVersion:seed.schemaVersion,observations:[],outcomes:[]};
 for(let index=0;index<100;index++){
  const p=clone(seed.observations[0]),o=clone(seed.outcomes[0]);
  p.jobId=`job-${index}`;p.matchId=`match-${index}`;p.boards[0].model.stateHash=index.toString(16).padStart(64,'0');
  o.matchId=p.matchId;o.id=`result-${index}`;bundle.observations.push(p);bundle.outcomes.push(o);
 }
 const report=evaluateBundle(bundle,options);
 const process=report.primary.processes['bookmaker|operational_opportunity'];
 assert.equal(report.primary.rows,200);
 assert.equal(Object.keys(process.stages.contextual.byModel).length,1);
 const bytes=Buffer.byteLength(JSON.stringify(report));
 assert.ok(bytes<1000000,`fixture report grew to ${bytes} bytes`);
 t.diagnostic(`200 rows / 100 request-state hashes: ${bytes} report bytes`);
});
test('repeated inputs pool overlapping observations before scoring under a common cutoff',()=>{
 const first=fixture();first.cutoff='2026-12-05T18:00:00Z';first.resultSource='understat';first.runId='run-1';
 const second=clone(first);second.cutoff='2026-12-05T22:00:00Z';second.runId='run-2';
 const merged=mergeBundles([first,second],options),report=evaluateBundle(merged,options);
 assert.equal(report.evaluatedRows,2);assert.equal(report.coverage.duplicates,2);assert.equal(report.primary.rows,2);
 assert.equal(merged.inputScopes.length,2);assert.equal(merged.cutoff,options.cutoff);
 const beforeLabels=evaluateBundle(mergeBundles([first,second],{...options,cutoff:'2026-12-05T13:00:00Z'}),{...options,cutoff:'2026-12-05T13:00:00Z'});
 assert.equal(beforeLabels.evaluatedRows,0);
});
test('multi-input merge rejects source and schema mismatches instead of mixing result families',()=>{
 const first=fixture();first.resultSource='understat';
 const sourceMismatch=clone(first);sourceMismatch.resultSource='football_data_org';
 assert.throws(()=>mergeBundles([first,sourceMismatch],options),/result_source_mismatch/);
 const outcomeMismatch=clone(first);outcomeMismatch.outcomes[0].source='football_data_org';
 assert.throws(()=>mergeBundles([first,outcomeMismatch],options),/result_source_mismatch/);
 assert.throws(()=>mergeBundles([first,{...first,schemaVersion:'unrecognized'}],options),/schema_mismatch/);
 assert.throws(()=>mergeBundles([first,{...first,cutoff:'invalid'}],options),/cutoff_invalid/);
});
test('single-input CLI parser remains compatible and repeated --input is explicit',()=>{
 const base=['--out','report.json','--cutoff',options.cutoff,'--mode','technical'];
 const single=parseArguments(['--input','one.json',...base]);
 assert.equal(single.input,'one.json');assert.deepEqual(single.inputs,['one.json']);
 const multiple=parseArguments(['--input','one.json','--input','two.json',...base]);
 assert.deepEqual(multiple.inputs,['one.json','two.json']);
});
test('open-match observation coverage survives missing labels and snapshot omission',()=>{
 const b=fixture(),packet=b.observations[0];b.outcomes=[];
 packet.coverage={inferencePasses:2,captureFailures:1,capturedBoards:1};
 const omitted=clone(packet);omitted.jobId='job-omitted';omitted.matchId='match-omitted';omitted.boards=[];
 omitted.coverage={inferencePasses:3,captureFailures:1,capturedBoards:0,omittedBoards:2,omission:'capture_size_limit'};
 b.observations.push(omitted,clone(packet));
 const r=evaluateBundle(b,options);
 assert.equal(r.evaluatedRows,0);assert.equal(r.coverage.rows,2);assert.equal(r.coverage.evaluatedCandidateRows,0);
 assert.equal(r.coverage.observed.jobs,2);assert.equal(r.coverage.observed.uniquePackets,2);
 assert.equal(r.coverage.observed.boards,1);assert.equal(r.coverage.observed.captureFailures,2);
 assert.equal(r.coverage.observed.omittedBoards,2);assert.equal(r.coverage.observed.omissions.capture_size_limit,1);
 assert.equal(r.coverage.observed.byStatus.eligible_opportunity,1);
 assert.equal(r.coverage.observed.byStatus.prefilter_only,1);
});
test('multi-run scopes preserve exporter fixture and missing-result coverage without averaging',()=>{
 const b=fixture();b.coverage={fixtures:3,excludedFixtures:{capture_missing:2},excludedOutcomes:{result_unavailable:1}};
 const merged=mergeBundles([b],options);
 assert.deepEqual(merged.inputScopes[0].exportCoverage,b.coverage);
 const report=evaluateBundle(merged,options);
 assert.equal(report.coverage.observed.rows,2);
 assert.deepEqual(report.inputScopes[0].exportCoverage,b.coverage);
});
