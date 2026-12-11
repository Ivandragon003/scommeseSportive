#!/usr/bin/env node
'use strict';
// A-prezzo Pinnacle closing (backend/experiments/a-price/PROTOCOLLO.md). About ten minutes before kickoff, one request per
// league and kickoff time with bookmakers=pinnacle and h2h,totals (2 credits), only for matches with a proposal.
// Account failover through odds-account-pool. GitHub schedules run late, so one run waits for the kickoffs it can reach.
const LEAD_MS = 10 * 60_000, MAX_ATTEMPTS = 3, HORIZON_MS = 12 * 3600_000;
const id = (value) => String(value).replace(/^odds_/, '');

/** service: APriceService-like; pool.run(work) gives an OddsApiService-like client. */
async function collect({ pool, service, clock = () => new Date(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  maxRunMs = 330 * 60_000, log = console.log }) {
  const started = clock().getTime(), deadline = started + maxRunMs, attempts = new Map();
  const summary = { requests: 0, recorded: 0, missed: 0, errors: {} };
  const fail = (error) => { const code = /^[a-z][a-z0-9_]{0,80}$/.test(error?.code ?? '') ? error.code : 'a_price_closing_failed';
    summary.errors[code] = (summary.errors[code] ?? 0) + 1; return code; };
  for (;;) {
    const now = clock().getTime();
    const pending = await service.pendingPinnacleClosings(new Date(now).toISOString(), new Date(deadline + LEAD_MS).toISOString());
    const groups = new Map();
    for (const p of pending) {
      const key = `${p.competition}|${p.kickoffAt}`;
      if ((attempts.get(key) ?? 0) >= MAX_ATTEMPTS) continue;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(p);
    }
    for (const [key, items] of groups) {
      const kickoff = Date.parse(items[0].kickoffAt);
      if (kickoff - clock().getTime() > LEAD_MS || kickoff <= clock().getTime()) continue;
      attempts.set(key, (attempts.get(key) ?? 0) + 1);
      try {
        const events = await pool.run((s) => s.getOdds(items[0].competition, ['h2h', 'totals'], ['pinnacle']));
        summary.requests++;
        for (const item of items) {
          const event = events.find((e) => id(e.matchId) === id(item.eventId));
          if (event && await service.recordPinnacleClosing(item.proposalId, event)) summary.recorded++;
        }
      } catch (error) { if (fail(error) === 'odds_all_accounts_unavailable') { summary.handover = false; return finish(); } }
      if (attempts.get(key) >= MAX_ATTEMPTS) summary.missed += (await service.pendingPinnacleClosings(
        new Date(kickoff - 1).toISOString(), new Date(kickoff).toISOString())).filter((p) => `${p.competition}|${p.kickoffAt}` === key).length;
    }
    const after = clock().getTime();
    const wakes = (await service.pendingPinnacleClosings(new Date(after).toISOString(), new Date(deadline + LEAD_MS).toISOString()))
      .filter((p) => (attempts.get(`${p.competition}|${p.kickoffAt}`) ?? 0) < MAX_ATTEMPTS)
      .map((p) => Math.max(after + 60_000, Date.parse(p.kickoffAt) - LEAD_MS));
    const wake = Math.min(...wakes);
    if (!Number.isFinite(wake) || wake > deadline) break;
    await sleep(Math.max(1000, wake - after));
  }
  return finish();

  async function finish() {
    const end = clock().getTime();
    if (summary.handover === undefined) summary.handover = (await service.pendingPinnacleClosings(new Date(end).toISOString(),
      new Date(end + HORIZON_MS).toISOString())).length > 0;
    log(JSON.stringify({ event: 'a_price_pinnacle_closing', activeScope: pool.activeScope?.() ?? null, ...summary }));
    return summary;
  }
}

async function main() {
  if (process.env.A_PRICE_ENABLED !== 'true') { console.log('A-prezzo closing disabled.'); return; }
  const fs = require('node:fs');
  const { parseAccounts, createAccountPool } = require('./odds-account-pool');
  const accounts = parseAccounts();
  for (const name of ['ODDS_API_KEY', 'THE_ODDS_API_KEY', 'ODDS_API_ACCOUNTS_JSON']) delete process.env[name];
  const { DatabaseService } = require('../dist/db/DatabaseService');
  const { OddsApiService } = require('../dist/services/OddsApiService');
  const { APriceService } = require('../dist/research/APriceService');
  const db = new DatabaseService({ skipSchemaBootstrap: true });
  try {
    const pool = createAccountPool({ accounts, store: db.oddsRequests, log: (x) => console.log(JSON.stringify(x)),
      createService: (key, store) => new OddsApiService(key, { store, operation: 'a_price_closing', priority: 'informational',
        allowNetwork: true, cacheMaxAgeMs: 60_000 }) });
    const summary = await collect({ pool, service: new APriceService(db.research) });
    if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `handover=${summary.handover}\n`);
    if (Object.keys(summary.errors).length) console.log(`::warning title=A-prezzo closing::${JSON.stringify(summary.errors)}`);
    if (summary.errors.odds_all_accounts_unavailable) process.exitCode = 1;
  } finally { await db.close(); }
}

module.exports = { collect, LEAD_MS, MAX_ATTEMPTS };
if (require.main === module) main().catch((error) => {
  console.error(/^[a-z][a-z0-9_]{0,80}$/.test(error?.message ?? '') ? error.message : 'a_price_closing_failed'); process.exitCode = 1;
});
