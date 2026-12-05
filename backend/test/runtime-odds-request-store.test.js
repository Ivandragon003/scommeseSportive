const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { randomUUID } = require('node:crypto');
const { createClient } = require('@libsql/client');
const { RuntimeOddsRequestStore } = require('../dist/services/odds-provider/RuntimeOddsRequestStore');

const request = {
  provider: 'odds_api', accountScope: 'existing-subscription', endpoint: '/sports/soccer/odds', operation: 'nightly',
  markets: ['h2h', 'totals', 'spreads'], regions: ['eu'], requestKey: 'fixture', expectedCredits: 3,
  priority: 'essential', cacheMaxAgeMs: 300_000,
};
const quotaHeaders = (used, remaining, last) => ({
  'x-requests-used': `${used}`, 'x-requests-remaining': `${remaining}`, 'x-requests-last': `${last}`,
});

async function setup(t) {
  const previousFetch = global.fetch;
  const environmentNames = [
    'ODDS_API_KEY',
    'ODDS_API_T15_KEY',
    'ODDS_API_MONTHLY_CREDITS',
  ];
  const previousEnv = Object.fromEntries(environmentNames.map((key) => [key, process.env[key]]));
  process.env.ODDS_API_KEY = 'test-' + randomUUID();
  delete process.env.ODDS_API_T15_KEY;
  process.env.ODDS_API_MONTHLY_CREDITS = '1';
  const client = createClient({ url: `file:${join(tmpdir(), `runtime-odds-${randomUUID()}.db`)}` });
  t.after(() => {
    client.close();
    global.fetch = previousFetch;
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  await client.executeMultiple(readFileSync(join(__dirname, '../migrations/018_smart_odds.sql'), 'utf8'));
  let time = Date.parse('2026-12-05T12:00:00Z');
  const store = new RuntimeOddsRequestStore(client, async () => {}, () => new Date(time));
  await store.execute({ ...request, requestKey: 'already-billed', expectedCredits: 2 }, async () => ({ data: [], headers: quotaHeaders(500, 0, 2) }));
  time += 1;
  return { client, store, advance: (ms) => { time += ms; } };
}

test('a sole free quota probe refreshes an older exhausted observation and keeps shared charging history', async (t) => {
  const { client, store } = await setup(t);
  let probes = 0;
  global.fetch = async (url) => {
    probes++;
    assert.equal(url.origin + url.pathname, 'https://api.the-odds-api.com/v4/sports');
    assert.equal(url.searchParams.get('apiKey'), process.env.ODDS_API_KEY);
    return new Response('[]', { headers: quotaHeaders(206, 294, 0) });
  };
  const result = await store.execute(request, async () => ({ data: ['fixture'], headers: quotaHeaders(209, 291, 3) }));
  assert.deepEqual(result.data, ['fixture']);
  assert.equal(probes, 1);
  const { providers } = await store.overview();
  assert.equal(providers[0].accountScope, request.accountScope);
  assert.equal(providers[0].monthlyLimit, 500);
  assert.equal(providers[0].chargedCredits, 5);
  assert.equal(providers[0].observedRemaining, 291);
  const recorded = (await client.execute('SELECT endpoint, operation FROM smart_odds_requests ORDER BY reserved_at, operation')).rows;
  assert.equal(recorded.length, 3);
  assert.ok(recorded.some((row) => row.endpoint === '/sports' && row.operation === 'quota_reconciliation'));
  assert.ok(!JSON.stringify(recorded).includes(process.env.ODDS_API_KEY));
});

test('a cached probe at provider zero keeps paid requests denied', async (t) => {
  const { store, advance } = await setup(t);
  let probes = 0;
  global.fetch = async () => { probes++; return new Response('[]', { headers: quotaHeaders(500, 0, 0) }); };
  const paid = async () => { assert.fail('transport was admitted at zero provider quota'); };
  await assert.rejects(store.execute(request, paid), { code: 'odds_credit_budget_exhausted' });
  advance(1);
  await assert.rejects(store.execute(request, paid), { code: 'odds_credit_budget_exhausted' });
  assert.equal(probes, 1);
});

test('a provider exhaustion without headers stops later paid requests and keeps raw headers honest', async (t) => {
  const { client, store, advance } = await setup(t);
  let probes = 0;
  global.fetch = async () => {
    probes++;
    return new Response('[]', { headers: probes === 1 ? quotaHeaders(206, 294, 0) : quotaHeaders(500, 0, 0) });
  };
  await assert.rejects(store.execute(request, async () => {
    advance(1);
    throw { httpStatus: 401, providerErrorCode: 'OUT_OF_USAGE_CREDITS' };
  }), { code: 'odds_credit_budget_exhausted', httpStatus: 401 });
  assert.equal((await store.overview()).providers[0].observedRemaining, 0);
  const { rows } = await client.execute("SELECT headers_json FROM smart_odds_results WHERE error_code='odds_credit_budget_exhausted'");
  assert.deepEqual(JSON.parse(rows[0].headers_json), {});
  advance(60_001);
  await assert.rejects(store.execute({ ...request, requestKey: 'next-after-exhaustion' }, async () => {
    assert.fail('transport was admitted after a provider rejection');
  }), { code: 'odds_credit_budget_exhausted' });
  assert.equal(probes, 2);
});

test('a new UTC month admits paid requests only after the free probe observes the provider reset', async (t) => {
  const { store, advance } = await setup(t);
  advance(27 * 86_400_000);
  global.fetch = async () => new Response('[]', { headers: quotaHeaders(0, 500, 0) });
  await store.execute(request, async () => ({ data: [], headers: quotaHeaders(3, 497, 3) }));
  const { providers } = await store.overview();
  assert.equal(providers[0].month, '2027-01');
  assert.equal(providers[0].resetConfirmed, true);
  assert.equal(providers[0].observedRemaining, 497);
});

test('a non-free quota or a separate T15 key never reconciles the active ledger', async (t) => {
  const { store } = await setup(t);
  let probes = 0;
  global.fetch = async () => { probes++; return new Response('[]', { headers: quotaHeaders(1, 19999, 0) }); };
  const paid = async () => { assert.fail('transport was admitted with an incompatible quota'); };
  await assert.rejects(store.execute(request, paid), { code: 'odds_credit_budget_exhausted' });
  process.env.ODDS_API_T15_KEY = 'test-separate-key';
  await assert.rejects(store.execute(request, paid), { code: 'odds_credit_budget_exhausted' });
  assert.equal(probes, 1);
});

test('a delayed probe cannot overwrite a provider observation saved after it started', async (t) => {
  const { client, store, advance } = await setup(t);
  let release, started;
  const gate = new Promise((resolve) => { release = resolve; });
  const entered = new Promise((resolve) => { started = resolve; });
  global.fetch = async () => { started(); await gate; return new Response('[]', { headers: quotaHeaders(206, 294, 0) }); };
  const denied = assert.rejects(store.execute(request, async () => { assert.fail('delayed probe reopened admission'); }),
    { code: 'odds_credit_budget_exhausted' });
  await entered;
  advance(1);
  await client.execute(`UPDATE smart_odds_budgets SET header_observed_at='2026-12-05T12:00:00.002Z'`);
  advance(1);
  release();
  await denied;
});
