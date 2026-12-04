'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { createClient } = require('@libsql/client');
const { notifyOddsQuota } = require('../scripts/notify-odds-quota');

const now = new Date('2026-12-04T21:00:00Z');
const scope = 'test-account';
const seed = async () => {
  const client = createClient({ url: ':memory:' });
  for (const file of ['018_smart_odds.sql', '037_odds_quota_email.sql']) {
    await client.executeMultiple(readFileSync(join(__dirname, '../migrations', file), 'utf8'));
  }
  return client;
};
const observed = (client, { account = scope, month = '2026-12', remaining = 0, at = '2026-12-04T20:00:00Z' } = {}) => client.execute({
  sql: 'INSERT OR REPLACE INTO smart_odds_budgets (provider,account_scope,month,measured_remaining,header_observed_at) VALUES (?,?,?,?,?)',
  args: ['odds_api', account, month, remaining, at],
});
async function rejected(client, { id = 'request-1', account = scope, code = 'odds_credit_budget_exhausted', at = '2026-12-04T19:00:00Z' } = {}) {
  await client.execute({ sql: 'INSERT INTO smart_odds_requests VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
    args: [id, 'odds_api', account, '2026-12', 'request-hash', '/sports', 'test', '[]', '[]', '[]', 1, 'essential', '2026-12-04T18:00:00Z'] });
  await client.execute({ sql: 'INSERT INTO smart_odds_results VALUES (?,?,?,?,?,?,?)',
    args: [id, 'ERROR', 1, null, '{}', at, code] });
}
const opts = { accountScope: scope, apiKey: 'fixture-only', from: 'FootPredictor <alerts@example.com>', to: 'one@example.com', now };
function accepted() { return new Response(JSON.stringify({ id: 'fixture-email-id' }), { status: 201 }); }

test('a provider zero sends once per account/month without contacting the odds provider', async t => {
  const client = await seed(); t.after(() => client.close());
  await observed(client);
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push({url, init}); return accepted(); };
  assert.deepEqual(await notifyOddsQuota(client, { ...opts, fetchImpl }), { status: 'accepted' });
  assert.deepEqual(await notifyOddsQuota(client, { ...opts, fetchImpl }), { status: 'already_sent' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.resend.com/emails');
  assert.match(calls[0].init.headers['Idempotency-Key'], /^footpredictor-quota\/[a-f0-9]{64}$/);
  assert.deepEqual(JSON.parse(calls[0].init.body).to, ['one@example.com']);
  await observed(client, { month: '2027-01', at: '2027-01-02T10:00:00Z' });
  assert.equal((await notifyOddsQuota(client, { ...opts, now: new Date('2027-01-02T11:00:00Z'), fetchImpl })).status, 'accepted');
  assert.notEqual(calls[0].init.headers['Idempotency-Key'], calls[1].init.headers['Idempotency-Key']);
});

test('missing evidence, a 429, other-account zero, and months outside current accounting do not send', async t => {
  const client = await seed(); t.after(() => client.close());
  const fetchImpl = async () => assert.fail('must not send');
  await observed(client, { account: 'not-this-account' });
  await observed(client, { month: '2026-11', at: '2026-11-30T20:00:00Z' });
  await observed(client, { remaining: null });
  await rejected(client, { code: 'odds_provider_rate_limited' });
  assert.equal((await notifyOddsQuota(client, { ...opts, fetchImpl })).status, 'not_exhausted');
});

test('a newer provider exhaustion error qualifies, but an older error does not override a measured positive quota', async t => {
  const client = await seed(); t.after(() => client.close());
  await observed(client, { remaining: 8 });
  await rejected(client);
  let calls = 0;
  const fetchImpl = async () => { calls++; return accepted(); };
  assert.equal((await notifyOddsQuota(client, { ...opts, fetchImpl })).status, 'not_exhausted');
  await rejected(client, { id: 'request-2', at: '2026-12-04T20:01:00Z' });
  assert.equal((await notifyOddsQuota(client, { ...opts, fetchImpl })).status, 'accepted');
  assert.equal(calls, 1);
});

test('ambiguous delivery retries with identical key and body; changed payload and old retries are blocked', async t => {
  const client = await seed(); t.after(() => client.close());
  await observed(client);
  const attempts = [];
  const lost = async (_url, init) => { attempts.push(init); throw Error('fixture disconnect'); };
  await assert.rejects(notifyOddsQuota(client, { ...opts, fetchImpl: lost }), { code: 'odds_email_transport_failed' });
  await assert.rejects(notifyOddsQuota(client, { ...opts, from: 'other@example.com', fetchImpl: lost }), { code: 'odds_email_configuration_changed' });
  await assert.rejects(notifyOddsQuota(client, { ...opts, now: new Date(now.getTime() + 24 * 3600000), fetchImpl: lost }), { code: 'odds_email_retry_window_expired' });
  assert.equal((await notifyOddsQuota(client, { ...opts, fetchImpl: async (_url, init) => { attempts.push(init); return accepted(); } })).status, 'accepted');
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0].headers['Idempotency-Key'], attempts[1].headers['Idempotency-Key']);
  assert.equal(attempts[0].body, attempts[1].body);
});

test('two recipients each get one separate message and a distinct idempotency key', async t => {
  const client = await seed(); t.after(() => client.close());
  await observed(client);
  const sent = [];
  const fetchImpl = async (_url, init) => { sent.push({ to: JSON.parse(init.body).to, key: init.headers['Idempotency-Key'] }); return accepted(); };
  for (const to of ['one@example.com', 'two@example.com', 'ONE@example.com', 'two@example.com']) {
    await notifyOddsQuota(client, { ...opts, to, fetchImpl });
  }
  assert.deepEqual(sent.map(row => row.to), [['one@example.com'], ['two@example.com']]);
  assert.notEqual(sent[0].key, sent[1].key);
});
