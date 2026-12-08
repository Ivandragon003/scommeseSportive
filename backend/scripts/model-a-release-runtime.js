'use strict';
const { join } = require('node:path');
const { readFileSync } = require('node:fs');
const { COMPETITIONS, loadRuntime, preflightCalibration, readOnlyDatabase } = require('./calibration-preflight');

function correctedModelAEnabled(env = process.env) {
  const flag = env.MODEL_A_HOME_ADVANTAGE_FIX_ENABLED;
  if (flag === undefined || flag === '' || flag === 'false') return false;
  if (flag !== 'true') throw new Error('Invalid MODEL_A_HOME_ADVANTAGE_FIX_ENABLED');
  return true;
}

// Both identities must be admissible before the process can start selecting fixtures or opening the app.
async function checkModelARelease(client, env = process.env) {
  const legacy = loadRuntime(), corrected = loadRuntime(join(__dirname, '../dist-model-a'));
  const db = readOnlyDatabase(client, legacy), asOf = new Date().toISOString();
  const { readHomeAdvantage } = require('../dist-model-a/services/ModelAHomeAdvantage');
  const { createHash } = require('node:crypto');
  const targetHash = createHash('sha256').update((env.TURSO_DATABASE_URL ?? '').trim()).digest('hex');
  const params = [];
  for (const competition of COMPETITIONS) {
    const saved = await db.getLatestModelParams(competition);
    const evidence = saved && readHomeAdvantage(saved, corrected.predictionConfig.model.homeAdvantageScale, targetHash);
    params.push({ competition, compatible: !!evidence, encoding: evidence?.homeAdvantageEncoding ?? null });
  }
  const incumbent = await preflightCalibration(db, COMPETITIONS, { runtime: legacy, asOf });
  const candidate = await preflightCalibration(db, COMPETITIONS, { runtime: corrected, asOf });
  const receipt = JSON.parse(readFileSync(join(corrected.directory, '.generated-model-a'), 'utf8'));
  const pairedBuild = receipt.schema === 'model-a-paired-build-v1' && receipt.incumbent === incumbent.runtime.codeRevision
    && receipt.candidate === candidate.runtime.codeRevision && receipt.incumbent !== receipt.candidate;
  return { ready: params.every(row => row.compatible) && incumbent.ready && candidate.ready
    && pairedBuild, pairedBuild, params, incumbent, candidate };
}

class ModelAReleasePreflightError extends Error {
  constructor(check) {
    super('model_a_correction_or_rollback_preflight_failed');
    const summarize = (report) => ({
      codeRevision: report.runtime.codeRevision,
      configurationSha256: report.runtime.configurationSha256,
      competitions: report.competitions.map(({ competition, status, ready, cacheKey }) => ({ competition, status, ready, cacheKey })),
    });
    this.report = { pairedBuild: check.pairedBuild, parameters: check.params,
      incumbent: summarize(check.incumbent), corrected: summarize(check.candidate) };
  }
}

async function selectedRuntime(env = process.env) {
  if (!correctedModelAEnabled(env)) return join(__dirname, '../dist');
  const { createClient } = require('@libsql/client');
  const client = createClient({ url: env.TURSO_DATABASE_URL, authToken: env.TURSO_WATCHDOG_READONLY_TOKEN || env.TURSO_AUTH_TOKEN });
  try {
    const check = await checkModelARelease(client, env);
    if (!check.ready) throw new ModelAReleasePreflightError(check);
  } finally { client.close(); }
  return join(__dirname, '../dist-model-a');
}

// Pin one predictor for the entire cohort. A candidate preflight problem must not interrupt incumbent Nightly.
async function selectNightlyRuntime(env = process.env, report = console.log, select = selectedRuntime) {
  if (!correctedModelAEnabled(env)) return join(__dirname, '../dist');
  try {
    const selected = await select(env);
    report({ event: 'model_a_nightly_runtime_selected', runtime: 'corrected', preflight: 'ready' });
    return selected;
  } catch (error) {
    report({ event: 'model_a_nightly_runtime_degraded', runtime: 'incumbent', reason: 'release_preflight_failed' });
    if (error instanceof ModelAReleasePreflightError) report({ event: 'model_a_nightly_release_preflight', ...error.report });
    return join(__dirname, '../dist');
  }
}
module.exports = { correctedModelAEnabled, checkModelARelease, selectedRuntime, selectNightlyRuntime };
