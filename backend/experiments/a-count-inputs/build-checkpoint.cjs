'use strict';

const { buildCheckpoint } = require('./checkpoint.cjs');
const { loadArchive } = require('./source.cjs');
const { writeExclusive } = require('./produce.cjs');

const [archiveDirectory, output, ...extras] = process.argv.slice(2);
if (!archiveDirectory || !output || extras.length) {
  console.error('usage: node build-checkpoint.cjs <private-archive-dir> <new-output.json>');
  process.exitCode = 1;
} else {
  try {
    const checkpoint = buildCheckpoint(loadArchive(archiveDirectory));
    writeExclusive(output, checkpoint);
    console.log(JSON.stringify({ contentSha256: checkpoint.contentSha256,
      admittedRows: checkpoint.admittedRows, leagueCount: Object.keys(checkpoint.leagues).length }));
  } catch (error) {
    console.error(error?.code ?? 'checkpoint_build_failed');
    process.exitCode = 1;
  }
}
