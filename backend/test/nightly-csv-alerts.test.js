const test = require('node:test');
const assert = require('node:assert/strict');
const { createClient } = require('@libsql/client');
const { csvCollectionWarning } = require('../scripts/nightly-csv-warning');
const { inspectCsvCollection } = require('../scripts/check-research-nightly');

test('the Nightly warns only when a reserved CSV collection downloads fewer files than requested', () => {
  assert.equal(csvCollectionWarning({ collection: { csv: { attemptId: null, successful: 0, reason: 'collection_budget_or_pending' } } }), null);
  assert.equal(csvCollectionWarning({ collection: { csv: { attemptId: 10, requested: 5, successful: 5, failures: [], reason: null } } }), null);
  assert.equal(csvCollectionWarning({ collection: { fdo: null, csv: null } }), null);
  assert.equal(csvCollectionWarning({ mode: 'error' }), null);
  const short = csvCollectionWarning({ collection: { csv: { attemptId: 10, requested: 5, successful: 3,
    failures: [{ code: 'I1', reason: 'http_404' }, { code: 'E0', reason: 'redirect_refused' }], reason: 'collection_incomplete' } } });
  assert.match(short, /3\/5 files \(attempt 10\): I1:http_404, E0:redirect_refused/);
  // Manifests written before failure reasons existed still produce a warning.
  assert.match(csvCollectionWarning({ collection: { csv: { attemptId: 9, successful: 0, reason: 'collection_incomplete' } } }), /0\/5 files.*collection_incomplete/);
  assert.match(csvCollectionWarning({ collection: { csv: { status: 'error', reason: 'csv_collection_failed' } } }), /error: csv_collection_failed/);
});

test('the watchdog flags a CSV supplement without a success in the last eight days', async () => {
  const client = createClient({ url: ':memory:' });
  const now = new Date('2026-12-09T12:00:00.000Z');
  try {
    assert.deepEqual(await inspectCsvCollection(client, now),
      { state: 'NOT_CONFIGURED', stale: false, lastSuccessAt: null, ageDays: null, thresholdDays: 8 });
    await client.execute("CREATE TABLE nightly_csv_attempts (id INTEGER PRIMARY KEY, season INTEGER, requested_at TEXT, finished_at TEXT, status TEXT)");
    await client.execute("INSERT INTO nightly_csv_attempts VALUES (1,2026,'2026-12-06T10:00:00.000Z','2026-12-06T10:00:02.000Z','failure')");
    assert.equal((await inspectCsvCollection(client, now)).stale, true);
    await client.execute("INSERT INTO nightly_csv_attempts VALUES (2,2026,'2026-11-05T21:17:34.046Z','2026-11-05T21:17:35.000Z','success')");
    const stale = await inspectCsvCollection(client, now);
    assert.equal(stale.state, 'STALE');
    assert.equal(stale.lastSuccessAt, '2026-11-05T21:17:35.000Z');
    await client.execute("INSERT INTO nightly_csv_attempts VALUES (3,2026,'2026-12-05T10:00:00.000Z','2026-12-05T10:00:03.000Z','success')");
    const recent = await inspectCsvCollection(client, now);
    assert.equal(recent.state, 'RECENT');
    assert.equal(recent.ageDays, 4.1);
  } finally { client.close(); }
});
