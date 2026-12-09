const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const dir = join(__dirname, '../experiments/cards-pinnacle-protocol');

test('the Pinnacle cards protocol stays frozen at its recorded hash', () => {
  const bytes = readFileSync(join(dir, 'protocol.json'));
  const digest = createHash('sha256').update(bytes).digest('hex');
  assert.equal(digest, 'ca94541af39c5f74f7e384383f48ef3775e86b22cafa7dc27f96ac35512dd5e6');
  assert.ok(readFileSync(join(dir, 'PROTOCOL.md'), 'utf8').includes(digest));
  const protocol = JSON.parse(bytes);
  assert.equal(protocol.sampleSize.minimumEligibleMatches, 1000);
  assert.equal(protocol.prices.marginRemoval.primary, 'shin');
});
