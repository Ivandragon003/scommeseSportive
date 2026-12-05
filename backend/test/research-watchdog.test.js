const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

test('watchdog workflow monitors nightly independently and uses a dedicated read-only database token', () => {
  const workflow = readFileSync(join(__dirname, '../../.github/workflows/research-watchdog.yml'), 'utf8');
  assert.match(workflow, /workflow_dispatch:/);
  assert.match(workflow, /^\s+schedule:/m);
  assert.match(workflow, /actions: read/);
  assert.match(workflow, /check-research-nightly\.js/);
  assert.doesNotMatch(workflow, /node scripts\/check-research-worker\.js/);
  assert.match(workflow, /secrets\.TURSO_WATCHDOG_READONLY_TOKEN/);
  assert.doesNotMatch(workflow, /secrets\.TURSO_AUTH_TOKEN/);
});
