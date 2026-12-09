'use strict';
// One command: node backend/experiments/price-edge/run.cjs [date]
// Read-only export to artifacts/price-edge/ (git-ignored), then the analysis with the three margin methods.
// Only aggregate JSON is written to docs/performance/.
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../../..');
const date = process.argv[2] ?? new Date().toISOString().slice(0, 10);
const run = (command, args) => {
  const result = spawnSync(command, args, { cwd: ROOT, stdio: 'inherit' });
  if (result.status !== 0) process.exit(result.status ?? 1);
};
run(process.execPath, [path.join(__dirname, 'extract.cjs')]);
const combined = {};
for (const method of ['proportional', 'power', 'shin']) {
  const output = path.join(ROOT, `artifacts/price-edge/results-${method}.json`);
  run(process.env.PYTHON || 'python', ['-B', path.join(__dirname, 'analyze.py'), '--method', method, '--output', output]);
  combined[method] = JSON.parse(fs.readFileSync(output, 'utf8'));
}
fs.writeFileSync(path.join(ROOT, `docs/performance/price-edge-${date}.json`), JSON.stringify(combined, null, 1) + '\n');
