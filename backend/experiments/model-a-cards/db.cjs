'use strict';
// Read-only DB access: TURSO_WATCHDOG_READONLY_TOKEN + TURSO_DATABASE_URL, SELECT/WITH only.
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../../..');

function env(name) {
  if (process.env[name]) return process.env[name];
  const match = fs.readFileSync(path.join(ROOT, '.env'), 'utf8').match(new RegExp(`^${name}='?([^'\r\n]*)`, 'm'));
  if (!match) throw new Error(`${name} missing`);
  return match[1];
}

function openReadOnly() {
  const { createClient } = require(path.join(ROOT, 'backend/node_modules/@libsql/client'));
  const client = createClient({ url: env('TURSO_DATABASE_URL'), authToken: env('TURSO_WATCHDOG_READONLY_TOKEN') });
  const select = async (sql, args = []) => {
    if (!/^\s*(SELECT|WITH|PRAGMA\s+table_info)\b/i.test(sql)) throw new Error('read-only experiment: SELECT only');
    return (await client.execute({ sql, args })).rows;
  };
  return { select, close: () => client.close() };
}

module.exports = { ROOT, openReadOnly };
