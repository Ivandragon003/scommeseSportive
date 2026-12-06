'use strict';

// Optional developer verification using the existing private, previously
// studied archive. Output contains totals and numerical errors only.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { nativeIsotonic, pythonBatch, verifyRelease } = require('./compare.cjs');
const local = name => path.join(__dirname, name);
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
function pinned(root, file, hash) {
  const bytes = fs.readFileSync(path.join(root, file));
  assert.equal(digest(bytes), hash, file);
  return bytes.toString('utf8');
}
const parseLines = text => text.trim().split(/\r?\n/).map(line => JSON.parse(line));
const maxError = (v, ref) => Math.max(...Object.entries(ref).map(([k,p]) => Math.abs(v[k] - p)));

function verify(root) {
  verifyRelease();
  const control = JSON.parse(fs.readFileSync(local('frozen-controls.json')));
  const protocol = JSON.parse(fs.readFileSync(local('PROTOCOL.json')));
  const config = JSON.parse(pinned(root, 'calibration/shadow-config.json', control.sourceFiles.goalRecipe));
  const data = JSON.parse(pinned(root, 'calibration/native-samples.json', config.source.nativeSamplesSha256));
  const original = parseLines(pinned(root, 'calibration/test-predictions.jsonl',
    '3a849134836b75d96a840d614da20a5a35ca39dd829dbe318f859d650c08aeee'));
  const shot = JSON.parse(pinned(root, 'shots/exploratory-candidate.json', control.sourceFiles.shotRecipe));
  const a0 = JSON.parse(pinned(root, 'shots/frozen-a0-calibration.json', control.sourceFiles.shotControl));
  const examples = JSON.parse(pinned(root, 'prospective/counts-producer-parity.json',
    '877570e09ecd9028b0b1c03b670ffc9d16c4ea805588dae8d133da029f4fd88d'));
  const shotTests = parseLines(pinned(root, 'shots/selected-predictions.jsonl',
    '509e3ebf39ae9e106be51b7f6f90b7dbad375ac94004082e3ce0c9db549137bf'));
  assert.deepEqual(control.shotControl, a0.fitted.shots.platt);
  for (const k of Object.keys(control.shotRecipe)) assert.deepEqual(control.shotRecipe[k], shot[k]);
  assert.deepEqual(control.goalIsotonic, Object.fromEntries(Object.entries(data.training).map(([k,v]) => [k,v.isotonic])));
  assert.equal(Object.values(data.training).reduce((n,v) => n + v.matches.length, 0), 1427);
  assert.equal(data.test.length, 2535);
  const reference = new Map(original.map(r => [r.matchId, r.projected]));
  const keys = protocol.scoreKeys;
  const items = data.test.map(r => {
    const raw = Object.fromEntries(keys.map((k,i) => [k, r.raw[i]]));
    const iso = nativeIsotonic(raw, r.competition, control);
    for (const [i,k] of keys.entries()) assert.ok(Math.abs(iso[k] - r.nativeIsotonic[i]) <= 1e-12);
    return { raw, competition: r.competition, nativeIsotonic: iso, featureError: 'absent' };
  });
  let maxGoalError = 0, jointlyCoherent = 0;
  const reasons = {};
  for (const [i, pred] of pythonBatch(items).entries()) {
    const ref = reference.get(data.test[i].matchId);
    assert.ok(ref);
    const goal = pred.goals;
    if (goal.status === 'unavailable') {
      assert.match(goal.reason, /no_common_score_distribution/);
      reasons[goal.reason] = (reasons[goal.reason] ?? 0) + 1;
    } else {
      jointlyCoherent++;
      for (const [arm,key] of Object.entries({ raw:'raw', isotonic:'native_isotonic', platt:'platt_pooled_selection' }))
        maxGoalError = Math.max(maxGoalError, maxError(goal.probabilities[arm], ref[key]));
    }
  }
  assert.ok(jointlyCoherent && maxGoalError <= 1e-12);
  const nativePath = path.join(root, 'baseline/strict-corrected-predictions.jsonl');
  // The original file is large. Read one line at a time and verify the full
  // SHA while retaining only the handful of preselected feature-parity rows.
  return verifyShotCases(nativePath, examples, shotTests, config).then(shots =>
    ({ trainingMatches:1427, nativeIsotonicParity:items.length, jointlyCoherent, reasons, maxGoalError,
      shotCases:examples.cases.length, ...shots }));
}

async function verifyShotCases(source, examples, tests, config) {
  const reader = require('node:readline'), hash = crypto.createHash('sha256');
  const cases = new Map(examples.cases.map(r => [r.matchId, r]));
  const ref = new Map(tests.filter(r => r.family === 'shots').map(r => [r.matchId,r]));
  const stream = fs.createReadStream(source);
  stream.on('data', bytes => hash.update(bytes));
  const items = [], expected = [];
  for await (const line of reader.createInterface({input:stream,crlfDelay:Infinity})) {
    const r = JSON.parse(line), original = cases.get(r.matchId);
    if (!original) continue;
    assert.equal(r.model.codeHash, config.baselineIdentity.codeHash);
    const raw = r.probabilities.flatProbabilities;
    const m = original.featureMeansPreserved.shots;
    items.push({raw,competition:r.competition, meanNB:m.total, fitHash:original.featureFitHash,
      meanA0:r.probabilities.shotsHome.expected+r.probabilities.shotsAway.expected});
    expected.push([original.output.probabilities,ref.get(r.matchId)]);
  }
  assert.equal(hash.digest('hex'), config.source.forecastsSha256);
  assert.equal(items.length, 5);
  let error = 0, pairedShotCases = 0;
  for (const [i,res] of pythonBatch(items).entries()) {
    if (!items[i].raw.shotsOver155) {
      assert.equal(res.shots.reason, 'incomplete_vector');
      continue;
    }
    assert.equal(res.shots.status, 'predicted');
    pairedShotCases++;
    const [nb, control] = expected[i];
    error = Math.max(error, maxError(res.shots.probabilities.nb, nb));
    if (control) for (const [j,k] of ['shotsOver155','shotsOver205','shotsOver255'].entries())
      error = Math.max(error, Math.abs(res.shots.probabilities.platt[k] - control.a0Over[j]));
  }
  assert.equal(pairedShotCases, 4);
  assert.ok(error < 1e-10);
  return { maxShotError: error, pairedShotCases };
}

if (require.main === module) verify(path.resolve(process.argv[2] ?? path.join(__dirname,'../../../artifacts/a-followup')))
  .then(counts => console.log(JSON.stringify(counts))).catch(e => { console.error(e.message); process.exitCode = 1; });
