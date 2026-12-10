export type OddsAccount = { scope: string; key: string };
export const MAX_ODDS_ACCOUNTS = 30;

/** Failures that make one account unusable now, while another configured account may still serve the request. */
export const ODDS_ACCOUNT_FAILOVER_CODES: ReadonlySet<string> = new Set(['odds_credit_budget_exhausted',
  'odds_provider_quota_exhausted', 'odds_provider_authentication_failed', 'odds_reset_unconfirmed']);

/** Ordered accounts from ODDS_API_ACCOUNTS_JSON; empty when the single-account configuration applies. */
export function configuredOddsAccounts(env: NodeJS.ProcessEnv = process.env): OddsAccount[] {
  const raw = String(env.ODDS_API_ACCOUNTS_JSON ?? '').trim();
  if (!raw) return [];
  let parsed: unknown;
  // Never surface the parser message: it can quote part of the secret.
  try { parsed = JSON.parse(raw); } catch { throw new Error('odds_accounts_invalid'); }
  if (!Array.isArray(parsed) || !parsed.length || parsed.length > MAX_ODDS_ACCOUNTS) throw new Error('odds_accounts_invalid');
  const accounts = parsed.map((entry: { scope?: unknown; key?: unknown } | null) => {
    if (typeof entry?.key !== 'string' || !entry.key.trim() || typeof entry.scope !== 'string'
      || !/^[a-zA-Z0-9_.:-]{1,120}$/.test(entry.scope)) throw new Error('odds_accounts_invalid');
    return { scope: entry.scope, key: entry.key.trim() };
  });
  if (new Set(accounts.map((a) => a.scope)).size !== accounts.length
    || new Set(accounts.map((a) => a.key)).size !== accounts.length) throw new Error('odds_accounts_invalid');
  return accounts;
}
