const test = require('node:test');
const assert = require('node:assert/strict');
const { checkFallback } = require('../scripts/nightly-fallback');

const now = new Date('2026-12-11T04:30:00Z');
const target = '.github/workflows/nightly-sync.yml';
const run = { id: 21, head_branch: 'main', path: target, event: 'schedule',
  status: 'completed', created_at: '2026-12-11T02:07:03Z' };

function fixture({ today = [], active = [], jobs = [], state = 'active', totalCount = today.length,
  dispatchStatus = 204, ...options } = {}) {
  const calls = [];
  const inspect = () => checkFallback({ now, repository: 'fixture/repo', token: 'test-token', dryRun: false,
    fetchImpl: async (url, request) => {
      calls.push({ url, request });
      assert.equal(request.redirect, 'error');
      assert.equal(request.headers.Authorization, 'Bearer test-token');
      const path = new URL(url).pathname;
      if (path.endsWith('/dispatches')) return new Response(null, { status: dispatchStatus });
      if (path.endsWith('/jobs')) return Response.json({ total_count: jobs.length, jobs });
      if (url.includes('status=in_progress')) return Response.json({ total_count: active.length, workflow_runs: active });
      if (path.endsWith('/runs')) return Response.json({ total_count: totalCount, workflow_runs: today });
      assert.ok(path.endsWith('/actions/workflows/nightly-sync.yml'));
      return Response.json({ state, path: target });
    }, ...options });
  return { calls, inspect };
}

test('before local 03:07 no calls are made, including on both changes of clock', async () => {
  for (const date of ['2026-03-29T01:06:59Z', '2026-10-25T02:06:59Z']) {
    const f = fixture({ now: new Date(date) });
    assert.equal((await f.inspect()).reason, 'before_primary_schedule');
    assert.equal(f.calls.length, 0);
    const at = new Date(Date.parse(date) + 1000);
    assert.equal((await fixture({ now: at, dryRun: true }).inspect()).reason, 'would_dispatch');
  }
});

test('missing ordinary run dispatches the canonical workflow with default inputs only', async () => {
  const f = fixture();
  assert.equal((await f.inspect()).reason, 'ordinary_nightly_dispatched');
  const posts = f.calls.filter((call) => call.request.method === 'POST');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].url, 'https://api.github.com/repos/fixture/repo/actions/workflows/nightly-sync.yml/dispatches');
  assert.deepEqual(JSON.parse(posts[0].request.body), { ref: 'main' });
  for (const status of ['completed', 'queued', 'in_progress']) {
    for (const event of ['workflow_dispatch', 'schedule']) {
      const existing = fixture({ today: [{ ...run, status, event }] });
      assert.equal((await existing.inspect()).reason, 'daily_run_present');
      assert.equal(existing.calls.length, 2);
    }
  }
});

test('a dry run and disabled workflow cannot dispatch; partial or invalid metadata fails closed', async () => {
  for (const [options, expected] of [[{ dryRun: true }, 'would_dispatch'],
    [{ state: 'disabled_manually' }, 'nightly_workflow_disabled']]) {
    const f = fixture(options);
    assert.equal((await f.inspect()).reason, expected);
    assert.ok(f.calls.every(({ request }) => request.method !== 'POST'));
  }
  await assert.rejects(fixture({ totalCount: 1 }).inspect(), /github_nightly_history_incomplete/);
  await assert.rejects(fixture({ today: [{ ...run, head_branch: 'untrusted' }] }).inspect(), /identity_invalid/);
  await assert.rejects(fixture({ dispatchStatus: 403 }).inspect(), /nightly_dispatch_failed_403/);
});

test('early additional run is distinct, late start of a pre-primary dispatch counts', async () => {
  const early = { ...run, event: 'workflow_dispatch', created_at: '2026-12-11T00:15:00Z' };
  const step = { name: 'Run nightly sync', started_at: early.created_at, conclusion: 'success' };
  for (const candidate of [step, { ...step, started_at: '2026-12-11T02:07:00Z', conclusion: 'skipped' }]) {
    assert.equal((await fixture({ today: [early], jobs: [{ steps: [candidate] }] }).inspect()).reason, 'ordinary_nightly_dispatched');
  }
  assert.equal((await fixture({ today: [early], jobs: [{ steps: [{ ...step, started_at: '2026-12-11T02:07:00Z' }] }] })
    .inspect()).reason, 'daily_run_present');
  assert.equal((await fixture({ today: [{ ...early, status: 'queued' }] }).inspect()).reason, 'daily_run_present');
});

test('previous-day orphan does not block; active cross-midnight work protects pending runs', async () => {
  const orphan = { ...run, status: 'queued', created_at: '2026-12-10T18:00:00Z' };
  assert.equal((await fixture({ today: [orphan] }).inspect()).reason, 'ordinary_nightly_dispatched');
  assert.equal((await fixture({ active: [{ ...orphan, status: 'in_progress' }] }).inspect()).reason, 'nightly_in_progress');
});
