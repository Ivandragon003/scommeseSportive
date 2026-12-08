'use strict';
const { join } = require('node:path');
const { createHash } = require('node:crypto');
const ALL = ['incumbent', 'candidate'];

async function state(client) {
  const rows = (await client.execute('SELECT role,active_keys,pending_keys,revision FROM runtime_calibration_retention ORDER BY role')).rows;
  if (rows.length !== 2) throw new Error('retention schema missing or incomplete');
  return Object.fromEntries(rows.map(row => [row.role, row]));
}

// Take the write lock only for the short compare-and-swap and payload check.
// A competing or abandoned different generation must be reconciled explicitly.
async function transition(client, mode, reports, before) {
  if (!['stage','promote'].includes(mode)) throw new Error('unknown retention operation');
  const roles = Object.keys(reports);
  if (!roles.includes('incumbent') || roles.some(role => !ALL.includes(role))) throw new Error('invalid roles');
  const tx = await client.transaction('write');
  try {
    const current = await state(tx);
    for (const role of roles) {
      if (current[role].revision !== before[role].revision) throw new Error('retention generation changed');
      const { rows, runtime } = reports[role];
      if (rows.length !== 5 || new Set(rows.map(r => r.cacheKey)).size !== 5 ||
          rows.some(r => !/^[0-9a-f]{64}$/.test(r.cacheKey) || !(r.ready || r.status === 'MISS'))) throw new Error('invalid preflight');
      const keys = JSON.stringify(rows.map(r => r.cacheKey));
      const { active_keys:active, pending_keys:pending } = current[role];
      if (pending !== '[]' && pending !== keys) throw new Error('different generation pending');
      if (mode === 'stage') {
        if (pending === keys || (active === keys && pending === '[]')) continue;
        await tx.execute({sql:'UPDATE runtime_calibration_retention SET pending_keys=?,revision=revision+1 WHERE role=?', args:[keys,role]});
      } else {
        if (pending !== keys && active !== keys) throw new Error('generation was not staged');
        for (const row of rows) {
          if (!row.ready) throw new Error('incomplete generation');
          const record = (await tx.execute({sql:'SELECT payload_json,payload_sha256 FROM runtime_calibration_profiles WHERE cache_key=?',args:[row.cacheKey]})).rows[0];
          const profile = record && runtime.cache.decodeCalibrationProfile(record.payload_json,record.payload_sha256);
          if (!profile || !(profile.nObservations > 0)) throw new Error('profile failed read-back');
        }
        if (pending !== '[]') await tx.execute({sql:"UPDATE runtime_calibration_retention SET active_keys=?,pending_keys='[]',revision=revision+1 WHERE role=?", args:[keys,role]});
      }
    }
    await tx.commit();
  } finally { tx.close(); }
}

async function protect(client, mode, paired, scripts = __dirname) {
  const pre = require(join(scripts, 'calibration-preflight'));
  const before = await state(client);
  const asOf = new Date().toISOString();
  const reports = {};
  for (const role of paired ? ALL : ['incumbent']) {
    const runtime = pre.loadRuntime(join(scripts, '..', role === 'incumbent' ? 'dist' : 'dist-model-a'));
    const report = await pre.preflightCalibration(pre.readOnlyDatabase(client,runtime),pre.COMPETITIONS,{runtime,asOf});
    reports[role] = {rows:report.competitions,runtime};
  }
  await transition(client,mode,reports,before);
  return Object.fromEntries(Object.entries(reports).map(([role,report]) => [role,report.rows.map(r => r.cacheKey)]));
}

async function main() {
  const [mode, scope, fingerprint] = process.argv.slice(2);
  const url = String(process.env.TURSO_DATABASE_URL ?? '').trim();
  if (!url || process.env.OPERATIONAL_CALIBRATION_ENABLED !== 'true' || !['paired','incumbent'].includes(scope) ||
      createHash('sha256').update(url).digest('hex') !== fingerprint) throw new Error('retention target or authorization mismatch');
  const client = require('@libsql/client').createClient({url,authToken:process.env.TURSO_AUTH_TOKEN});
  try { console.log(JSON.stringify({mode,scope,keys:await protect(client,mode,scope==='paired')})); }
  finally { client.close(); }
}
async function runWithRetention(options, run, {authorizeExecution,requireExistingTarget}) {
  const env = options.env ?? process.env;
  if (!options.execute || !options.prepareMissingLive || env.MODEL_A_CALIBRATION_RETENTION_ENABLED !== 'true') return run(options);
  authorizeExecution(options,env);
  requireExistingTarget(env.TURSO_DATABASE_URL);
  // The workflow passes the actual optional build step outcome in the fix flag.
  // Also check both local artifacts in case the command is launched independently.
  let paired = false;
  if (options.runtime || (env.MODEL_A_HOME_ADVANTAGE_FIX_ENABLED === 'true' &&
      env.MODEL_A_NIGHTLY_CALIBRATION_WARMUP_ENABLED === 'true')) {
    try {
      const { runtimeManifest } = require('./calibration-preflight');
      const target = join(__dirname, '../dist-model-a');
      const manifest = JSON.parse(require('node:fs').readFileSync(join(target,'.generated-model-a'),'utf8'));
      paired = manifest.schema === 'model-a-paired-build-v1' && manifest.incumbent !== manifest.candidate &&
        manifest.incumbent === runtimeManifest(join(__dirname,'../dist')).codeRevision &&
        manifest.candidate === runtimeManifest(target).codeRevision;
    } catch { paired = false; }
    if (!paired && options.runtime) throw new Error('corrected retention requires a verified paired build');
  }
  const client = require('@libsql/client').createClient({url:env.TURSO_DATABASE_URL,authToken:env.TURSO_AUTH_TOKEN});
  try {
    await protect(client,'stage',paired);
    const result = await run(options);
    // The first half of a paired run leaves the last successful pair pinned.
    if (!paired || options.runtime) await protect(client,'promote',paired);
    return result;
  } finally { client.close(); }
}
if (require.main === module) main().catch(() => { console.error('Calibration retention failed; inspect active and pending generations.'); process.exitCode = 1; });
module.exports = { protect, state, transition, runWithRetention };
