'use strict';
// One command: node backend/experiments/market-benchmark/run.cjs
// 1) read-only extraction into artifacts/market-benchmark/ (git-ignored, per-match rows);
// 2) both analyses; only aggregate JSON and the reliability SVG are written next to the report.
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../../..');
const date = process.argv[2] ?? new Date().toISOString().slice(0, 10);
const run = (command, args) => {
  const result = spawnSync(command, args, { cwd: ROOT, stdio: 'inherit' });
  if (result.status !== 0) process.exit(result.status ?? 1);
};
run(process.execPath, [path.join(__dirname, 'extract.cjs')]);
run(process.env.PYTHON || 'python', ['-B', path.join(__dirname, 'analyze.py'),
  '--output', path.join(ROOT, `docs/performance/market-benchmark-${date}.json`),
  '--svg', path.join(ROOT, `docs/performance/market-benchmark-${date}-calibrazione.svg`)]);
