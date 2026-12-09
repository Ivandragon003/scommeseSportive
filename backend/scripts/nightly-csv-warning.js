#!/usr/bin/env node
// Reads the nightly source manifest and prints a GitHub warning when a reserved
// football-data CSV collection downloaded fewer files than requested. Never fails the Nightly.
const fs = require('node:fs');

const EXPECTED_FILES = 5;

function csvCollectionWarning(manifest) {
  const csv = manifest?.collection?.csv;
  if (!csv || typeof csv !== 'object') return null;
  if (csv.status === 'error' || csv.status === 'unavailable') return `football-data CSV collection ${csv.status}: ${csv.reason ?? 'unknown'}.`;
  if (csv.attemptId === null || csv.attemptId === undefined) return null; // weekly budget not due: nothing downloaded on purpose
  const requested = Number.isInteger(csv.requested) ? csv.requested : EXPECTED_FILES;
  const successful = Number(csv.successful ?? 0);
  if (successful >= requested && successful > 0) return null;
  const failures = Array.isArray(csv.failures) && csv.failures.length
    ? csv.failures.map((f) => `${f.code}:${f.reason}`).join(', ') : csv.reason ?? 'unknown';
  return `football-data CSV collection downloaded ${successful}/${requested} files (attempt ${csv.attemptId}): ${failures}.`;
}

function main(file) {
  let manifest = null;
  try { manifest = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return; }
  const warning = csvCollectionWarning(manifest);
  if (warning) console.log(`::warning title=football-data CSV::${warning}`);
}

module.exports = { csvCollectionWarning };
if (require.main === module) main(process.argv[2]);
