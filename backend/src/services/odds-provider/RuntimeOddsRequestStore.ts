import type { Client } from '@libsql/client';
import { configuredOddsAccounts } from './OddsAccounts';
import { SmartOddsRequestError, SmartOddsRequestStore, type SmartOddsRequest } from './SmartOddsRequestStore';

export const ODDS_API_FREE_PLAN_CREDITS = 500;
const QUOTA_PROBE_CACHE_MS = 60_000;

export class RuntimeOddsRequestStore extends SmartOddsRequestStore {
  constructor(private readonly ledger: Client, ready: () => Promise<void>, private readonly now = () => new Date()) {
    super(ledger, ready, { monthlyLimit: ODDS_API_FREE_PLAN_CREDITS, clock: now });
  }

  override async execute<T>(request: SmartOddsRequest, fetcher: () => Promise<{ data: T; headers?: unknown }>) {
    try { return await this.executeWithExhaustion(request, fetcher); }
    catch (error: unknown) {
      if (!(error instanceof SmartOddsRequestError) || error.httpStatus !== undefined
        || !['odds_credit_budget_exhausted', 'odds_reset_unconfirmed'].includes(error.code)
        || request.provider !== 'odds_api' || request.expectedCredits <= 0) throw error;
      // With several accounts the probe must use the key of the scope whose balance it records.
      const accounts = configuredOddsAccounts();
      const key = accounts.length ? accounts.find((account) => account.scope === request.accountScope)?.key ?? ''
        : String(process.env.ODDS_API_KEY || process.env.THE_ODDS_API_KEY || '').trim();
      const separateKey = process.env.ODDS_API_T15_KEY?.trim();
      if (!key || (!accounts.length && separateKey && separateKey !== key)) throw error;

      // Reuse the same lease and cache across competing callers. The probe never runs for
      // cache-only denials, rate limiting, authentication errors or a billed request's rejection.
      await this.executeWithExhaustion({ ...request, endpoint: '/sports', operation: 'quota_reconciliation',
        markets: [], regions: [], bookmakers: [], requestKey: 'odds_api_free_sports_quota_probe',
        expectedCredits: 0, cacheMaxAgeMs: QUOTA_PROBE_CACHE_MS }, () => this.probeQuota(key, request));
      return this.executeWithExhaustion(request, fetcher);
    }
  }

  private async executeWithExhaustion<T>(request: SmartOddsRequest, fetcher: () => Promise<{ data: T; headers?: unknown }>) {
    try { return await super.execute(request, fetcher); }
    catch (error: unknown) {
      if (request.provider === 'odds_api' && error instanceof SmartOddsRequestError
        && error.code === 'odds_credit_budget_exhausted' && error.httpStatus !== undefined) {
        const month = this.now().toISOString().slice(0, 7);
        const account = [request.provider, request.accountScope, month];
        // Keep the rejection in immutable results. An explicit provider exhaustion is a zero
        // balance even when its HTTP response did not contain the numeric quota headers.
        await this.ledger.execute({ sql: `WITH exhaustion AS (
          SELECT MAX(s.finished_at) AS observed_at
          FROM smart_odds_requests r JOIN smart_odds_results s ON s.request_id=r.id
          WHERE r.provider=? AND r.account_scope=? AND r.month=? AND s.error_code='odds_credit_budget_exhausted'
        ) UPDATE smart_odds_budgets
        SET measured_remaining=0, header_observed_at=(SELECT observed_at FROM exhaustion)
        WHERE provider=? AND account_scope=? AND month=?
          AND COALESCE(header_observed_at,'')<=(SELECT observed_at FROM exhaustion)`, args: [...account, ...account] });
      }
      throw error;
    }
  }

  private async probeQuota(key: string, request: SmartOddsRequest) {
    const started = this.now().toISOString();
    const url = new URL('https://api.the-odds-api.com/v4/sports');
    url.searchParams.set('apiKey', key);
    const response = await fetch(url, { signal: AbortSignal.timeout(10_000), redirect: 'error', cache: 'no-store' });
    if (response.status !== 200) {
      const body = await response.json().catch(() => null) as { error_code?: unknown } | null;
      throw Object.assign(new Error('odds_quota_probe_failed'), { httpStatus: response.status, headers: response.headers,
        providerErrorCode: body?.error_code === 'OUT_OF_USAGE_CREDITS' ? 'OUT_OF_USAGE_CREDITS' : undefined });
    }
    const catalogue: unknown = await response.json();
    const observed = this.now().toISOString();
    const month = started.slice(0, 7);
    const used = response.headers.get('x-requests-used');
    const remaining = response.headers.get('x-requests-remaining');
    const lastCost = response.headers.get('x-requests-last');
    if (Array.isArray(catalogue) && month === observed.slice(0, 7) && lastCost === '0'
      && used !== null && /^\d+$/.test(used) && remaining !== null && /^\d+$/.test(remaining)
      && Number(used) + Number(remaining) <= ODDS_API_FREE_PLAN_CREDITS) {
      // A newer observation wins over a probe that was already in flight. Only measured
      // requests that finished before this probe began can be included in the header anchor.
      const account = [request.provider, request.accountScope, month];
      await this.ledger.execute({ sql: `UPDATE smart_odds_budgets
        SET measured_used=?, measured_remaining=?, header_observed_at=?,
          header_charged_anchor=MAX(header_charged_anchor, COALESCE((
            SELECT SUM(s.charged_credits) FROM smart_odds_requests r JOIN smart_odds_results s ON s.request_id=r.id
            WHERE r.provider=? AND r.account_scope=? AND r.month=? AND s.measured_cost IS NOT NULL AND s.finished_at<?
          ), 0))
        WHERE provider=? AND account_scope=? AND month=? AND reset_confirmed=1
          AND (header_observed_at IS NULL OR header_observed_at<?)
          AND NOT EXISTS (
            SELECT 1 FROM smart_odds_requests r JOIN smart_odds_results s ON s.request_id=r.id
            WHERE r.provider=? AND r.account_scope=? AND r.month=?
              AND s.error_code='odds_credit_budget_exhausted' AND s.finished_at>=?
          )`, args: [Number(used), Number(remaining), observed, ...account, started, ...account, started, ...account, started] });
      return { data: null, headers: response.headers };
    }
    return { data: null, headers: { 'x-requests-last': lastCost } };
  }
}
