const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { createClient } = require('@libsql/client');
const { importCapturedSupplement } = require('../dist/services/SourceSupplementImport');

const header = 'Div,Date,HomeTeam,AwayTeam,FTHG,FTAG,HS,AS,HST,AST,HF,AF,HC,AC,HY,AY,HR,AR,Referee,HxG,AxG,AvgH,AvgD,AvgA';
const line = (date = '01/09/26', home = 'Home', away = 'Away', goals = ['1','0']) =>
  `I1,${date},${home},${away},${goals[0]},${goals[1]},10,7,4,3,9,10,5,3,2,1,0,0,Ref,7.7,8.8,2.10,3.10,4.10`;
const input = (client, csv) => ({ client, csv, competition: 'Serie A', seasonStart: 2026,
  acquiredAt: '2026-09-02T14:00:00.000Z', asOf: '2026-09-03T12:00:00.000Z',
  sourceUrl: 'https://www.football-data.co.uk/mmz4281/2627/I1.csv', sha256: createHash('sha256').update(csv).digest('hex') });
async function fixture() {
  const sqlite = createClient({ url: 'file::memory:' });
  // libSQL's file::memory: client replaces/closes its connection on native
  // transaction, destroying this temporary database. Keep one connection while
  // exercising a real SQLite transaction with the same transaction interface.
  const client = {
    execute: (...args) => sqlite.execute(...args), close: () => sqlite.close(),
    executeMultiple: (sql) => sqlite.executeMultiple(sql),
    transaction: async (mode) => {
      assert.equal(mode, 'write');
      await sqlite.execute('BEGIN IMMEDIATE');
      return { execute: (...args) => sqlite.execute(...args),
        commit: () => sqlite.execute('COMMIT'), rollback: () => sqlite.execute('ROLLBACK') };
    },
  };
  await client.execute(`CREATE TABLE matches (match_id TEXT PRIMARY KEY, date TEXT, competition TEXT, source TEXT, source_match_id INTEGER,
    home_team_id TEXT, away_team_id TEXT, home_team_name TEXT, away_team_name TEXT,
    home_goals INTEGER, away_goals INTEGER, home_xg REAL, away_xg REAL,
    home_shots INTEGER, away_shots INTEGER, home_shots_on_target INTEGER, away_shots_on_target INTEGER,
    home_fouls INTEGER, away_fouls INTEGER, home_corners INTEGER, away_corners INTEGER,
    home_yellow_cards INTEGER, away_yellow_cards INTEGER, home_red_cards INTEGER, away_red_cards INTEGER,
    referee TEXT, raw_json TEXT, fd_odds_json TEXT)`);
  return client;
}
async function add(client, { id='m1', date='2026-09-01T18:00:00Z', home='Home', away='Away', raw=JSON.stringify({ original: { keep: true }, fieldProvenance: { old: { source: 'original' } } }), source='understat', sourceMatchId=null, homeGoals=1, awayGoals=0 } = {}) {
  await client.execute({ sql: `INSERT INTO matches (match_id,date,competition,source,home_team_id,away_team_id,home_team_name,away_team_name,
    home_goals,away_goals,home_xg,away_xg,home_shots,raw_json,fd_odds_json,source_match_id) VALUES (?,?,?,?,?,?,?,?,?,?,1.25,0.75,0,?,?,?)`,
  args: [id,date,'Serie A',source,`h-${id}`,`a-${id}`,home,away,homeGoals,awayGoals,raw,'{"old":true}',sourceMatchId] });
}
const read = async (client, id='m1') => (await client.execute({ sql: 'SELECT * FROM matches WHERE match_id=?', args:[id] })).rows[0];

test('CSV supplement rejects a wrong name for a reviewed identity while importing an unrelated fixture', async () => {
  const client = await fixture();
  try {
    await add(client, { id: 'disputed' });
    await add(client, { id: 'other', home: 'Other', away: 'Side' });
    await client.execute("UPDATE matches SET competition='Ligue 1'");
    await client.execute("UPDATE matches SET home_team_id='understat_team_172' WHERE match_id='disputed'");
    const csv = [header, line().replace(/^I1,/, 'F1,'), line('01/09/26', 'Other', 'Side').replace(/^I1,/, 'F1,')].join('\n');
    const result = await importCapturedSupplement({ ...input(client, csv), competition: 'Ligue 1',
      sourceUrl: 'https://www.football-data.co.uk/mmz4281/2627/F1.csv' });
    assert.deepEqual(result.updatedMatchIds, ['other']);
    assert.equal((await read(client, 'disputed')).away_shots, null);
    assert.equal((await read(client, 'other')).away_shots, 7);
  } finally { client.close(); }
});

for (const [localId, localName, csvName] of [
  ['understat_team_172', 'Troyes', 'Troyes'],
  ['understat_team_172', 'Estac Troyes', 'Estac Troyes'],
  ['le_havre', 'Havre AC', 'Le Havre'],
  ['understat_team_295', 'Le Mans', 'Le Mans'],
]) test(`CSV supplement admits reviewed ${localId} with exact date, identity and score`, async () => {
  const client = await fixture();
  try {
    await add(client, { home: localName });
    await client.execute({ sql: "UPDATE matches SET competition='Ligue 1',home_team_id=?", args: [localId] });
    const csv = [header, line('01/09/26', csvName).replace(/^I1,/, 'F1,')].join('\n');
    const result = await importCapturedSupplement({ ...input(client, csv), competition: 'Ligue 1',
      sourceUrl: 'https://www.football-data.co.uk/mmz4281/2627/F1.csv' });
    assert.deepEqual(result.updatedMatchIds, ['m1']);
    const row = await read(client);
    assert.equal(row.home_team_id, localId); assert.equal(row.home_team_name, localName);
    assert.equal(row.home_shots, 0); assert.equal(row.away_shots, 7); assert.equal(row.home_xg, 1.25);
  } finally { client.close(); }
});

for (const [csvName, date, goals] of [
  ['Le Havre', '01/09/26', ['1', '0']],
  ['Troyes', '02/09/26', ['1', '0']],
  ['Troyes', '01/09/26', ['2', '0']],
]) test(`resolved Troyes does not bypass CSV identity, date or score matching: ${csvName}/${date}/${goals}`, async () => {
  const client = await fixture();
  try {
    await add(client, { home: 'Troyes' });
    await client.execute("UPDATE matches SET competition='Ligue 1',home_team_id='understat_team_172'");
    const csv = [header, line(date, csvName, 'Away', goals).replace(/^I1,/, 'F1,')].join('\n');
    const result = await importCapturedSupplement({ ...input(client, csv), competition: 'Ligue 1',
      sourceUrl: 'https://www.football-data.co.uk/mmz4281/2627/F1.csv' });
    assert.deepEqual(result.updatedMatchIds, []);
    assert.equal((await read(client)).away_shots, null);
  } finally { client.close(); }
});

test('excluding one disputed candidate never makes another same-key candidate look unambiguous', async () => {
  const client = await fixture();
  try {
    await add(client, { id: 'blocked' }); await add(client, { id: 'duplicate' });
    const csv = [header, line()].join('\n');
    const result = await importCapturedSupplement({ ...input(client, csv), excludedMatchIds: ['blocked'] });
    assert.equal(result.ambiguousRows, 1);
    assert.deepEqual(result.updatedMatchIds, []);
    assert.equal((await read(client, 'duplicate')).away_shots, null);
  } finally { client.close(); }
});

test('existing data and real zero survive; missing counts have field provenance; repeat is idempotent', async () => {
  const client = await fixture();
  try {
    await add(client);
    const csv = [header,line()].join('\n');
    const result = await importCapturedSupplement(input(client,csv));
    assert.deepEqual(result.updatedMatchIds,['m1']);
    assert.deepEqual(result.updatedTeamIds,['a-m1','h-m1']);
    assert.equal(result.summary.oddsWritten,0);
    const row = await read(client);
    assert.equal(row.home_shots,0);
    assert.equal(row.away_shots,7);
    assert.equal(row.home_xg,1.25);
    assert.equal(row.away_xg,0.75);
    assert.equal(row.fd_odds_json,'{"old":true}');
    const raw = JSON.parse(row.raw_json);
    assert.deepEqual(raw.original,{keep:true});
    assert.deepEqual(raw.fieldProvenance.old,{source:'original'});
    assert.equal(raw.fieldProvenance.home_shots,undefined);
    assert.equal(raw.fieldProvenance.away_shots.payloadSha256,input(client,csv).sha256);
    assert.equal(raw.fieldProvenance.away_shots.acquiredAt,'2026-09-02T14:00:00.000Z');
    assert.equal(raw.fieldProvenance.away_shots.sourceUrl,input(client,csv).sourceUrl);
    const repeated = await importCapturedSupplement(input(client,csv));
    assert.deepEqual(repeated.updatedMatchIds,[]);
    assert.deepEqual(repeated.updatedTeamIds,[]);
    assert.equal((await read(client)).raw_json,row.raw_json);
  } finally { client.close(); }
});

test('unmatched, ambiguous and conflicting results never promote a score or import data', async () => {
  const client = await fixture();
  try {
    await add(client,{id:'m1'});
    await add(client,{id:'m2',date:'2026-09-01T20:00:00Z',home:'Duplicate',away:'Pair'});
    await add(client,{id:'m3',date:'2026-09-01T21:00:00Z',home:'Duplicate',away:'Pair'});
    await add(client,{id:'m4',home:'Conflict',away:'Score'});
    await add(client,{id:'m5',home:'Pending',away:'Score',awayGoals:null});
    const csv=[header,line(),line('01/09/26','Unknown','Team'),line('01/09/26','Duplicate','Pair'),
      line('01/09/26','Conflict','Score',['9','9']),line('01/09/26','Pending','Score')].join('\n');
    const result = await importCapturedSupplement(input(client,csv));
    assert.equal(result.eligibleRows,1);
    assert.equal(result.unmatchedRows,2);
    assert.equal(result.ambiguousRows,1);
    assert.equal(result.scoreMismatchRows,1);
    assert.deepEqual(result.updatedMatchIds,['m1']);
    assert.equal((await read(client,'m4')).away_shots,null);
    assert.equal((await read(client,'m5')).away_goals,null);
  } finally { client.close(); }
});

test('invalid scope, hash, timestamps, scores or source URL are rejected before writing', async () => {
  const client = await fixture();
  try {
    await add(client);
    const csv = [header,line()].join('\n'), base = input(client,csv), original=(await read(client)).raw_json;
    const bad = [
      { ...base, sha256:'0'.repeat(64) }, { ...base, acquiredAt:'2026-09-04T00:00:00Z' },
      { ...base, asOf:'not-a-date' }, { ...base, sourceUrl:'https://evil.example/mmz4281/2627/I1.csv' },
      { ...base, sourceUrl:'https://www.football-data.co.uk/mmz4281/2627/E0.csv' },
      { ...base, sourceUrl:'https://football-data.co.uk.evil.example/mmz4281/2627/I1.csv' },
      { ...base, sourceUrl:'http://football-data.co.uk/mmz4281/2627/I1.csv' },
      input(client,[header,line().replace(/^I1,/,'E0,')].join('\n')),
      input(client,[header,line('01/09/25')].join('\n')),
      input(client,[header,line('31/02/26')].join('\n')),
      input(client,[header,line('01/09/26','Home','Away',['','0'])].join('\n')),
      input(client,[header,line().replace(',10,7,',',-1,7,')].join('\n')),
    ];
    for (const request of bad) await assert.rejects(importCapturedSupplement(request));
    assert.equal((await read(client)).raw_json,original);
    assert.equal((await read(client)).away_shots,null);
  } finally { client.close(); }
});

test('an invalid raw payload on a later match rolls back earlier statistics and provenance', async () => {
  const client = await fixture();
  try {
    await add(client);
    await add(client,{id:'m2',home:'Other',away:'Side',raw:'{bad'});
    const first = await read(client), second = await read(client,'m2');
    const csv = [header,line(),line('01/09/26','Other','Side')].join('\n');
    await assert.rejects(importCapturedSupplement(input(client,csv)), /supplement_sync_failed/);
    assert.deepEqual(await read(client),first);
    assert.deepEqual(await read(client,'m2'),second);
  } finally { client.close(); }
});

test('provenance conflicts and non-object raw JSON fail closed', async () => {
  for (const raw of ['[]','{"fieldProvenance":[]}', '{"fieldProvenance":{"away_shots":{"old":true}}}']) {
    const client=await fixture();
    try {
      await add(client,{raw});
      await assert.rejects(importCapturedSupplement(input(client,[header,line()].join('\n'))), /supplement_sync_failed/);
      assert.equal((await read(client)).raw_json,raw);
      assert.equal((await read(client)).away_shots,null);
    } finally { client.close(); }
  }
});

test('provenance patch preserves raw numeric precision and unrelated duplicate keys', async () => {
  const client=await fixture();
  try {
    const raw='{"huge":9007199254740993,"extra":1,"extra":2,"nested":{"x":1}}';
    await add(client,{raw});
    await importCapturedSupplement(input(client,[header,line()].join('\n')));
    const result=(await read(client)).raw_json;
    assert.match(result,/"huge":9007199254740993/);
    assert.match(result,/"extra":1,"extra":2/);
    assert.deepEqual(JSON.parse(result).nested,{x:1});
  } finally { client.close(); }
});

test('a result captured before kickoff or without trusted source cannot fill a match', async () => {
  const client=await fixture();
  try {
    await add(client,{id:'before',date:'2026-09-01T18:00:00Z'});
    await add(client,{id:'other',home:'Other',away:'Side',source:'manual'});
    const csv=[header,line(),line('01/09/26','Other','Side')].join('\n');
    const request={...input(client,csv),acquiredAt:'2026-09-01T17:00:00Z'};
    const result=await importCapturedSupplement(request);
    assert.equal(result.eligibleRows,0);
    assert.equal(result.unmatchedRows,2);
    assert.deepEqual(result.updatedTeamIds,[]);
    assert.equal((await read(client,'before')).away_shots,null);
    assert.equal((await read(client,'other')).away_shots,null);
  } finally { client.close(); }
});

test('football-data.org fixtures require matching positive immutable provider identity', async () => {
  const client=await fixture();
  try {
    await add(client,{id:'football_data_org_123',home:'Home',away:'Away',source:'football_data_org',sourceMatchId:123});
    await add(client,{id:'football_data_org_456',home:'Bad',away:'Identity',source:'football_data_org',sourceMatchId:457});
    await add(client,{id:'football_data_org_0',home:'Zero',away:'Identity',source:'football_data_org',sourceMatchId:0});
    const csv=[header,line(),line('01/09/26','Bad','Identity'),line('01/09/26','Zero','Identity')].join('\n');
    const result=await importCapturedSupplement(input(client,csv));
    assert.deepEqual(result.updatedMatchIds,['football_data_org_123']);
    assert.equal(result.unmatchedRows,2);
    const fixtureRow=await read(client,'football_data_org_123');
    assert.equal(fixtureRow.source,'football_data_org');
    assert.equal(fixtureRow.source_match_id,123);
    assert.equal(fixtureRow.home_team_name,'Home');
    assert.equal(fixtureRow.away_team_name,'Away');
    assert.equal(fixtureRow.away_shots,7);
    assert.equal((await read(client,'football_data_org_456')).away_shots,null);
    assert.equal((await read(client,'football_data_org_0')).away_shots,null);
  } finally { client.close(); }
});


async function installEvidenceSchema(client) {
  for (const migration of ['034_final_observations.sql', '038_model_a_shot_field_observations.sql']) {
    await client.executeMultiple(readFileSync(join(__dirname, '../migrations', migration), 'utf8'));
  }
  await client.executeMultiple(`CREATE TABLE nightly_csv_attempts(id INTEGER PRIMARY KEY,season INTEGER,status TEXT,requested_at TEXT,finished_at TEXT);
    CREATE TABLE nightly_csv_snapshots(attempt_id INTEGER,code TEXT,csv TEXT,sha256 TEXT,acquired_at TEXT,PRIMARY KEY(attempt_id,code));`);
}

async function addNightlyReceipt(client, capture, { seeded = false, snapshot = capture.csv } = {}) {
  await client.execute({ sql: "INSERT INTO nightly_csv_attempts VALUES (1,2026,'success',?,?)",
    args: seeded ? [capture.acquiredAt, capture.acquiredAt] : ['2026-09-02T13:59:00Z', '2026-09-02T14:01:00Z'] });
  await client.execute({ sql: "INSERT INTO nightly_csv_snapshots VALUES (1,'I1',?,?,?)", args: [snapshot, capture.sha256, capture.acquiredAt] });
}

const readShots = async (client) => (await client.execute('SELECT * FROM model_a_shot_field_observations ORDER BY field')).rows;

test('captured CSV writes immutable per-field shot evidence using the original receipt and current DB clock', async () => {
  const client = await fixture();
  try {
    await installEvidenceSchema(client);
    await add(client);
    const csv = [header, line().replace(',10,7,4,3,', ',10,0,4,,')].join('\n');
    const capture = { ...input(client, csv), nightlyCsvAttemptId: 1 };
    await addNightlyReceipt(client, capture);
    const before = Date.now();
    const imported = await importCapturedSupplement(capture);
    assert.deepEqual(imported.shotFieldEvidence, { receiptStatus: 'verified_local_receipt', recordedFields: 2 });
    const shots = await readShots(client);
    assert.deepEqual(shots.map(row => [row.match_id, row.field, row.value]), [['m1', 'away_shots', 0], ['m1', 'home_shots_on_target', 4]]);
    for (const row of shots) {
      assert.equal(row.acquired_at, capture.acquiredAt);
      assert.equal(row.source_sha256, capture.sha256);
      assert.equal(row.kickoff_at, '2026-09-01T18:00:00Z');
      assert.equal(row.provider_published_at, null);
      assert.ok(Date.parse(row.first_observed_at) >= before && Date.parse(row.first_observed_at) <= Date.now());
      assert.ok(Date.parse(row.first_observed_at) > Date.parse(capture.asOf));
    }
    const source = (await client.execute('SELECT * FROM final_observation_sources')).rows[0];
    assert.equal(source.csv, csv);
    assert.equal(createHash('sha256').update(source.csv).digest('hex'), shots[0].source_sha256);
    assert.equal((await importCapturedSupplement(capture)).shotFieldEvidence.recordedFields, 0);
    assert.deepEqual(await readShots(client), shots);
    assert.equal((await client.execute('SELECT COUNT(*) AS n FROM final_observations')).rows[0].n, 0);
    await client.execute('UPDATE matches SET away_shots=12');
    assert.equal((await read(client)).away_shots, 12);
    assert.equal((await readShots(client))[0].value, 0);
    const fields = 'match_id,field,value,kickoff_at,source_sha256,code,season_start,attempt_id,requested_at,acquired_at,finished_at';
    await client.execute(`INSERT OR REPLACE INTO model_a_shot_field_observations (${fields})
      SELECT match_id,field,42,kickoff_at,source_sha256,code,season_start,attempt_id,requested_at,acquired_at,finished_at
      FROM model_a_shot_field_observations WHERE field='away_shots'`);
    assert.deepEqual(await readShots(client), shots);
    await assert.rejects(client.execute(`INSERT INTO model_a_shot_field_observations (${fields},first_observed_at)
      SELECT 'm2',field,value,kickoff_at,source_sha256,code,season_start,attempt_id,requested_at,acquired_at,finished_at,finished_at
      FROM model_a_shot_field_observations WHERE field='away_shots'`), /model_a_shot_field_observation_time_invalid/);
    await assert.rejects(client.execute('UPDATE model_a_shot_field_observations SET value=1'), /model_a_shot_field_observation_immutable/);
    await assert.rejects(client.execute('DELETE FROM model_a_shot_field_observations'), /model_a_shot_field_observation_immutable/);
  } finally { client.close(); }
});

for (const receipt of ['missing', 'seeded', 'tampered', 'no_schema']) {
  test(`CSV supplement still imports with ${receipt} receipt and records no historical evidence`, async () => {
    const client = await fixture();
    try {
      if (receipt !== 'no_schema') await installEvidenceSchema(client);
      await add(client);
      const capture = { ...input(client, [header, line()].join('\n')), nightlyCsvAttemptId: 1 };
      if (receipt === 'seeded') await addNightlyReceipt(client, capture, { seeded: true });
      if (receipt === 'tampered') await addNightlyReceipt(client, capture, { snapshot: capture.csv + ' ' });
      const imported = await importCapturedSupplement(capture);
      assert.deepEqual(imported.shotFieldEvidence, { receiptStatus: receipt === 'no_schema' ? 'storage_unavailable' : 'unverified_receipt', recordedFields: 0 });
      assert.equal((await read(client)).away_shots, 7);
      if (receipt !== 'no_schema') assert.deepEqual(await readShots(client), []);
    } finally { client.close(); }
  });
}


test('a later match rejecting the import rolls back observed counts and the original source together', async () => {
  const client = await fixture();
  try {
    await installEvidenceSchema(client);
    await add(client);
    await add(client, { id: 'm2', home: 'Other', away: 'Side', raw: '{' });
    const capture = { ...input(client, [header, line(), line('01/09/26', 'Other', 'Side')].join('\n')), nightlyCsvAttemptId: 1 };
    await addNightlyReceipt(client, capture);
    await assert.rejects(importCapturedSupplement(capture), /supplement_sync_failed/);
    assert.deepEqual(await readShots(client), []);
    assert.equal((await client.execute('SELECT COUNT(*) AS n FROM final_observation_sources')).rows[0].n, 0);
    assert.equal((await read(client)).away_shots, null);
  } finally { client.close(); }
});

test('CSV supplement accepts provenance from the bare football-data host', async () => {
  const client = await fixture();
  try {
    await add(client);
    const csv = [header, line()].join('\n');
    const result = await importCapturedSupplement({ ...input(client, csv),
      sourceUrl: 'https://football-data.co.uk/mmz4281/2627/I1.csv' });
    assert.deepEqual(result.updatedMatchIds, ['m1']);
    assert.equal((await read(client)).away_shots, 7);
  } finally { client.close(); }
});
