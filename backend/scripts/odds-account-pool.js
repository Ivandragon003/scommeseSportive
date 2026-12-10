'use strict';
// Ordered failover across the Odds API accounts the owner configured. Every account keeps its own scope,
// monthly count and cap in the shared persistent ledger. Keys never reach logs, errors or the database.
const FAILOVER = new Set(['odds_credit_budget_exhausted', 'odds_provider_quota_exhausted',
  'odds_provider_authentication_failed', 'odds_reset_unconfirmed']);

function parseAccounts(env = process.env) {
  const raw = String(env.ODDS_API_ACCOUNTS_JSON ?? '').trim();
  let accounts;
  if (raw) {
    try { accounts = JSON.parse(raw); } catch { throw new Error('odds_accounts_invalid'); }
  } else {
    accounts = [{ scope: String(env.ODDS_API_ACCOUNT_SCOPE ?? '').trim() || 'primary', key: String(env.ODDS_API_KEY ?? '').trim() }];
  }
  if (!Array.isArray(accounts) || !accounts.length || accounts.length > 10
    || accounts.some((a) => !a || typeof a.key !== 'string' || !a.key.trim() || typeof a.scope !== 'string' || !/^[a-zA-Z0-9_.:-]{1,120}$/.test(a.scope))
    || new Set(accounts.map((a) => a.scope)).size !== accounts.length
    || new Set(accounts.map((a) => a.key.trim())).size !== accounts.length) throw new Error('odds_accounts_invalid');
  return accounts.map(({ scope, key }) => ({ scope, key: key.trim() }));
}

/** createService(key, scopedStore) must return an OddsApiService-like client. */
function createAccountPool({ accounts, store, createService, log = () => {} }) {
  const clients = accounts.map(({ scope, key }) => ({ scope, service: createService(key, {
    execute: (request, fetcher) => store.execute({ ...request, accountScope: scope }, fetcher),
  }) }));
  let active = 0;
  return {
    activeScope: () => clients[active]?.scope ?? null,
    async run(work) {
      for (; active < clients.length; active++) {
        try { return await work(clients[active].service); }
        catch (error) {
          if (!FAILOVER.has(error?.code)) throw error;
          log({ event: 'odds_account_unavailable', scope: clients[active].scope, reason: error.code, next: clients[active + 1]?.scope ?? null });
        }
      }
      throw Object.assign(new Error('odds_all_accounts_unavailable'), { code: 'odds_all_accounts_unavailable' });
    },
  };
}
module.exports = { FAILOVER, createAccountPool, parseAccounts };
