const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { selectedRuntime, selectNightlyRuntime, correctedModelAEnabled } = require('../scripts/model-a-release-runtime');

test('default entry point needs no DB, off keeps the incumbent and invalid flags fail', async () => {
  assert.equal(require('../dist-model-a/research/ModelAProspectiveRecorder'), require('../dist/research/ModelAProspectiveRecorder'));
  for (const flag of [undefined, '', 'false']) {
    assert.equal(await selectedRuntime({ MODEL_A_HOME_ADVANTAGE_FIX_ENABLED: flag }), path.resolve(__dirname, '../dist'));
  }
  assert.throws(() => correctedModelAEnabled({ MODEL_A_HOME_ADVANTAGE_FIX_ENABLED: 'typo' }));
});

test('Nightly selects one incumbent for the entire run on a failed candidate or rollback preflight', async () => {
  const events = [], env = { MODEL_A_HOME_ADVANTAGE_FIX_ENABLED: 'true' };
  const legacy = path.resolve(__dirname, '../dist'), corrected = path.resolve(__dirname, '../dist-model-a');
  assert.equal(await selectNightlyRuntime(env, e => events.push(e), async () => { throw Error('private connection detail'); }), legacy);
  assert.deepEqual(events, [{ event: 'model_a_nightly_runtime_degraded', runtime: 'incumbent', reason: 'release_preflight_failed' }]);
  assert.equal(await selectNightlyRuntime(env, e => events.push(e), async () => corrected), corrected);
  assert.equal(events.at(-1).runtime, 'corrected');
  assert.equal(await selectNightlyRuntime({}, () => assert.fail(), () => assert.fail()), legacy);
});

test('new fit, repeated cold loads and incumbent rollback preserve the appropriate full DC and Poisson states', async t => {
  process.env.MODEL_A_PROSPECTIVE_ENABLED = 'false';
  const { PredictionService: Corrected } = require('../dist-model-a/services/PredictionService');
  const { PredictionService: Legacy } = require('../dist/services/PredictionService');
  const { readHomeAdvantage } = require('../dist-model-a/services/ModelAHomeAdvantage');
  const scale = require('../dist-model-a/config/predictionConfig').predictionConfig.model.homeAdvantageScale;
  const fixed = Date.parse('2026-10-01T10:00:00Z');
  t.mock.timers.enable({ apis: ['Date'], now: fixed });
  const teams = ['A', 'B', 'C', 'D'], rows = [];
  for (let round = 0; round < 4; round++) for (const home of teams) for (const away of teams) {
    if (home === away) continue;
    const i = rows.length;
    rows.push({ match_id: String(i), home_team_id: home, away_team_id: away, competition: 'Synthetic', season: 'test',
      date: new Date(fixed - (100 - i) * 86400000).toISOString(), home_goals: i % 3 ? 2 : 3, away_goals: i % 4 ? 1 : 0,
      home_xg: 1.8 + (i % 3) * .1, away_xg: .7 + (i % 4) * .1 });
  }
  function memory() {
    return { getMatches: async () => rows, updateTeamModelStrengthsBatch: async () => {},
      async saveModelParams(competition, season, params, count, ll) {
        this.row = { competition, season, params_json: JSON.stringify(params), count, ll };
      },
      async getLatestModelParams() { return { ...this.row, params: JSON.parse(this.row.params_json) }; } };
  }
  const oldDb = memory(), newDb = memory();
  const noProvider = { getMatchDetails: () => assert.fail('Unexpected provider request') };
  const oldFit = new Legacy(oldDb, noProvider), fresh = new Corrected(newDb, noProvider);
  for (const service of [oldFit, fresh]) await service.fitModelForCompetition('Synthetic', 'test', undefined, undefined, { recomputeTeamAverages: false });
  const saved = await newDb.getLatestModelParams(), original = await oldDb.getLatestModelParams();
  const { modelAParameterContract, ...legacyFields } = saved.params;
  assert.deepEqual(legacyFields, original.params);
  assert.equal(newDb.row.ll, oldDb.row.ll);
  assert.equal(modelAParameterContract.rawHomeAdvantage * scale, legacyFields.homeAdvantage);
  const state = async service => {
    const model = await service.getModel('Synthetic'), poisson = await service.ensurePoissonModel('Synthetic');
    return { params: model.getParams(), goals: model.computeExpectedGoals('A', 'B'), matrix: model.buildScoreMatrix('A', 'B'), poisson: poisson.getParams() };
  };
  const expected = await state(fresh);
  assert.deepEqual(expected, await state(oldFit));
  assert.deepEqual(expected, await state(new Corrected(newDb, noProvider)));
  assert.deepEqual(expected, await state(new Corrected(newDb, noProvider)));
  assert.deepEqual(await state(new Legacy(newDb, noProvider)), await state(new Legacy(oldDb, noProvider)));
  assert.deepEqual(await state(new Corrected(oldDb, noProvider)), await state(new Legacy(oldDb, noProvider)));
  const altered = structuredClone(saved);
  altered.params.rho = -.4;
  assert.throws(() => readHomeAdvantage(altered, scale), { code: 'MODEL_A_PARAMETER_CONTRACT_INVALID' });
  assert.throws(() => readHomeAdvantage({ ...saved, id: 348 }, scale,
    require('../dist-model-a/services/legacy-effective-allowlist.json').targetSha256), { code: 'MODEL_A_PARAMETER_CONTRACT_INVALID' });
});
