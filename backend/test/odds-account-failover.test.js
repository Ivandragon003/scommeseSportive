const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { randomUUID } = require('node:crypto');
const axios = require('axios');
const { createClient } = require('@libsql/client');
const { OddsApiService } = require('../dist/services/OddsApiService');
const { RuntimeOddsRequestStore } = require('../dist/services/odds-provider/RuntimeOddsRequestStore');
const { getConfiguredOddsApiKey } = require('../dist/services/odds-provider/providerRuntimeConfig');

const names = ['ODDS_API_ACCOUNTS_JSON', 'ODDS_API_KEY', 'THE_ODDS_API_KEY', 'ODDS_API_T15_KEY', 'ODDS_API_ACCOUNT_SCOPE'];
async function setup(t, accounts) {
  const saved = Object.fromEntries(names.map((n) => [n, process.env[n]])), get = axios.get, realFetch = global.fetch;
  for (const n of names) delete process.env[n];
  if (accounts) process.env.ODDS_API_ACCOUNTS_JSON = JSON.stringify(accounts);
  const client = createClient({ url: `file:${join(tmpdir(), `odds-failover-${randomUUID()}.db`)}` });
  t.after(() => { client.close(); axios.get = get; global.fetch = realFetch;
    for (const n of names) if (saved[n] === undefined) delete process.env[n]; else process.env[n] = saved[n]; });
  await client.executeMultiple(readFileSync(join(__dirname, '../migrations/018_smart_odds.sql'), 'utf8'));
  return { client, store: new RuntimeOddsRequestStore(client, async () => {}) };
}
const headers = (used, last) => ({ 'x-requests-used': `${used}`, 'x-requests-remaining': `${500 - used}`, 'x-requests-last': `${last}` });

test('the Nightly client moves to the next account and records each balance under its own scope', async (t) => {
  const { client, store } = await setup(t, [{ scope: 'one', key: 'test-key-one' }, { scope: 'two', key: 'test-key-two' }]);
  const used = { 'test-key-one': 499, 'test-key-two': 10 }, billed = [], probes = [];
  axios.get = async (url, { params }) => {
    if (params.apiKey === 'test-key-one') throw { response: { status: 401, data: { error_code: 'OUT_OF_USAGE_CREDITS' }, headers: headers(500, 0) } };
    used[params.apiKey] += 3; billed.push(params.apiKey);
    return { data: [], headers: headers(used[params.apiKey], 3) };
  };
  global.fetch = async (url) => { const key = new URL(url).searchParams.get('apiKey'); probes.push(key);
    return { status: 200, json: async () => [], headers: new Headers(headers(key === 'test-key-one' ? 500 : used[key], 0)) }; };
  const service = new OddsApiService(getConfiguredOddsApiKey(), { store, operation: 'nightly', priority: 'essential', cacheMaxAgeMs: 0 });
  await service.getOdds('Serie A', ['h2h', 'totals', 'spreads']);
  await service.getOdds('Premier League', ['h2h', 'totals', 'spreads']);
  assert.deepEqual(billed, ['test-key-two', 'test-key-two']);
  assert.ok(probes.every((key) => key === 'test-key-one'), 'a probe for one scope must use that scope key');
  const rows = (await client.execute('SELECT account_scope s, measured_used u, measured_remaining r FROM smart_odds_budgets ORDER BY 1')).rows;
  assert.deepEqual(rows.map((r) => [r.s, Number(r.u), Number(r.r)]), [['one', 500, 0], ['two', 16, 484]]);
  for (const table of ['smart_odds_requests', 'smart_odds_results', 'smart_odds_events', 'smart_odds_cache']) {
    assert.doesNotMatch(JSON.stringify((await client.execute(`SELECT * FROM ${table}`)).rows), /test-key/);
  }
});

test('transport errors do not burn other accounts and total exhaustion stays an explicit failure', async (t) => {
  const { store } = await setup(t, [{ scope: 'one', key: 'test-key-one' }, { scope: 'two', key: 'test-key-two' }]);
  const keys = []; let status = 500;
  axios.get = async (url, { params }) => { keys.push(params.apiKey); throw { response: { status, headers: {} } }; };
  const service = new OddsApiService(getConfiguredOddsApiKey(), { store, priority: 'essential', cacheMaxAgeMs: 0 });
  await assert.rejects(service.getOdds('Serie A'), { code: 'odds_transport_failed' });
  assert.deepEqual(keys, ['test-key-one']);
  status = 401; keys.length = 0;
  await assert.rejects(service.getOdds('Serie A'), { code: 'odds_provider_authentication_failed' });
  assert.deepEqual(keys, ['test-key-one', 'test-key-two']);
});

test('without the account list the single configured account is used exactly as before', async (t) => {
  const { client, store } = await setup(t);
  process.env.ODDS_API_KEY = 'test-single'; process.env.ODDS_API_ACCOUNT_SCOPE = 'legacy-scope';
  const keys = [];
  axios.get = async (url, { params }) => { keys.push(params.apiKey); return { data: [], headers: headers(3, 3) }; };
  await new OddsApiService(getConfiguredOddsApiKey(), { store, priority: 'essential' }).getOdds('Serie A');
  assert.deepEqual(keys, ['test-single']);
  assert.equal((await client.execute('SELECT account_scope s FROM smart_odds_requests')).rows[0].s, 'legacy-scope');
  process.env.ODDS_API_ACCOUNTS_JSON = '{"key":"secret-value"';
  assert.throws(() => getConfiguredOddsApiKey(), (error) => error.message === 'odds_accounts_invalid');
});
