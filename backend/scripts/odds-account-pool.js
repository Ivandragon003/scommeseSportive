'use strict';
// Ordered failover across the Odds API accounts the owner configured. Every account keeps its own scope,
// monthly count and cap in the shared persistent ledger. Keys never reach logs, errors or the database.
const { configuredOddsAccounts, ODDS_ACCOUNT_FAILOVER_CODES: FAILOVER } = require('../dist/services/odds-provider/OddsAccounts');

function parseAccounts(env = process.env) {
  const accounts = configuredOddsAccounts(env);
  if (accounts.length) return accounts;
  return configuredOddsAccounts({ ODDS_API_ACCOUNTS_JSON: JSON.stringify([{
    scope: String(env.ODDS_API_ACCOUNT_SCOPE ?? '').trim() || 'primary', key: String(env.ODDS_API_KEY ?? '').trim() }]) });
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
