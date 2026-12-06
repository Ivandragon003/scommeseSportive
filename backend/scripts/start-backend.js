'use strict';
const { join } = require('node:path');
const { selectedRuntime } = require('./model-a-release-runtime');

selectedRuntime().then(runtime => require(join(runtime, 'index.js'))).catch(() => {
  console.error('Backend startup or Model A release preflight failed.');
  process.exitCode = 1;
});
