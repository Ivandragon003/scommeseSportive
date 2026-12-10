const test = require('node:test');
const assert = require('node:assert/strict');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { randomUUID } = require('node:crypto');

test('a match without foul statistics is excluded from the foul averages instead of counting as zero', async () => {
  const saved = [process.env.TURSO_DATABASE_URL, process.env.TURSO_AUTH_TOKEN];
  process.env.TURSO_DATABASE_URL = `file:${join(tmpdir(), `team-fouls-${randomUUID()}.db`)}`; process.env.TURSO_AUTH_TOKEN = 'synthetic-local-only';
  const { DatabaseService } = require('../dist/db/DatabaseService');
  const db = new DatabaseService();
  try {
    for (const id of ['t', 'o', 'n']) await db.upsertTeam({ teamId: id, name: id, competition: 'Serie A' });
    const add = (id, home, away, hf, af) => db.db.execute({ sql: `INSERT INTO matches(match_id,home_team_id,away_team_id,home_team_name,away_team_name,date,competition,season,home_goals,away_goals,home_fouls,away_fouls)
      VALUES (?,?,?,?,?,?,'Serie A','2026/2027',1,0,?,?)`, args: [id, home, away, home, away, '2026-09-01T18:00:00.000Z', hf, af] });
    const rates = async (id) => { await db.recomputeTeamAveragesBatch([id]);
      return JSON.parse((await db.getTeam(id)).team_stats_json).computed.rates; };
    await add('m1', 't', 'o', 10, 14); await add('m2', 'o', 't', 12, 8);
    const complete = await rates('t');
    assert.equal(complete.foulsCommittedPerMatch, 9); assert.equal(complete.foulsDrawnPerMatch, 13);
    await add('m3', 't', 'o', null, null); await add('m4', 'o', 't', null, null);
    const withGap = await rates('t');
    assert.equal(withGap.foulsCommittedPerMatch, 9); assert.equal(withGap.foulsDrawnPerMatch, 13);
    await add('m5', 't', 'o', 0, 0); // an observed zero is real data
    assert.equal((await rates('t')).foulsDrawnPerMatch, 26 / 3);
    await add('m6', 'n', 'o', null, null);
    assert.equal((await rates('n')).foulsDrawnPerMatch, null);
  } finally {
    await db.close();
    for (const [i, n] of ['TURSO_DATABASE_URL', 'TURSO_AUTH_TOKEN'].entries()) if (saved[i] === undefined) delete process.env[n]; else process.env[n] = saved[i];
  }
});
