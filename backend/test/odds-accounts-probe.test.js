const test = require('node:test');
const assert = require('node:assert/strict');
const { main } = require('../scripts/probe-odds-quota');

const quota = { one: ['482', '18'], two: ['0', '500'] };
async function run(value) {
  const lines = [], urls = [];
  const code = await main({ env: { ODDS_API_ACCOUNTS_JSON: typeof value === 'string' ? value : JSON.stringify(value) }, write: (line) => lines.push(line),
    fetchImpl: async (url) => { urls.push(url); const name = url.searchParams.get('apiKey').replace('secret-', ''); const known = quota[name];
      return new Response(known ? '[]' : '{"error_code":"INVALID_KEY"}', { status: known ? 200 : 401,
        headers: known ? { 'x-requests-used': known[0], 'x-requests-remaining': known[1], 'x-requests-last': '0' } : {} }); } });
  assert.doesNotMatch(lines.join('\n'), /secret-/);
  assert.ok(urls.every((url) => url.origin === 'https://api.the-odds-api.com' && url.pathname === '/v4/sports/'));
  return { code, report: JSON.parse(lines[0]), requests: urls.length };
}

test('every configured account is checked on the free endpoint without printing keys', async () => {
  const good = await run([{ scope: 'a', key: 'secret-one' }, { scope: 'b', key: 'secret-two' }]);
  assert.equal(good.code, 0); assert.equal(good.report.working, 2); assert.equal(good.report.totalRemaining, 518);
  assert.deepEqual(good.report.results.map((r) => [r.position, r.scope, r.remaining]), [[1, 'a', 18], [2, 'b', 500]]);
  const bad = await run([{ scope: 'a', key: 'secret-one' }, { scope: 'b', key: 'secret-wrong' }]);
  assert.equal(bad.code, 1); assert.equal(bad.report.working, 1); assert.equal(bad.report.results[1].error, 'INVALID_KEY');
  const swapped = await run([{ scope: 'secret-one', key: 'secret-one' }]);
  assert.equal(swapped.report.results[0].scope, 'scope_looks_like_a_key');
});

test('the free check and the application accept the same number of accounts', async () => {
  const { configuredOddsAccounts, MAX_ODDS_ACCOUNTS } = require('../dist/services/odds-provider/OddsAccounts');
  const list = (n) => Array.from({ length: n }, (_, i) => ({ scope: `account-${i}`, key: `secret-none-${i}` }));
  const parse = (n) => configuredOddsAccounts({ ODDS_API_ACCOUNTS_JSON: JSON.stringify(list(n)) });
  assert.ok(MAX_ODDS_ACCOUNTS >= 11); assert.equal(parse(MAX_ODDS_ACCOUNTS).length, MAX_ODDS_ACCOUNTS);
  assert.throws(() => parse(MAX_ODDS_ACCOUNTS + 1), /odds_accounts_invalid/);
  assert.equal((await run(list(MAX_ODDS_ACCOUNTS))).report.accounts, MAX_ODDS_ACCOUNTS);
  assert.equal((await run(list(MAX_ODDS_ACCOUNTS + 1))).report.error, 'accounts_list_invalid');
});

test('an unusable list is rejected before any request', async () => {
  for (const [value, error] of [['[{"scope":"a","key":"secret-one"', 'accounts_json_unreadable'], [[], 'accounts_list_invalid'],
    [[{ scope: 'a b', key: 'secret-one' }], 'accounts_entry_invalid'],
    [[{ scope: 'a', key: 'secret-one' }, { scope: 'a', key: 'secret-two' }], 'accounts_scope_duplicated'],
    [[{ scope: 'a', key: 'secret-one' }, { scope: 'b', key: 'secret-one ' }], 'accounts_key_duplicated']]) {
    const result = await run(value);
    assert.equal(result.code, 1); assert.equal(result.report.error, error); assert.equal(result.requests, 0);
  }
});
