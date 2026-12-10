#!/usr/bin/env node
// GET /sports is the zero-credit quota probe. No odds requests or database access.
const ENDPOINT = 'https://api.the-odds-api.com/v4/sports/';
const TIMEOUT_MS = 20_000;
const PROVIDER_CODES = new Set(['INVALID_KEY', 'OUT_OF_USAGE_CREDITS']);

const emptyReport = (providerErrorCode) => ({ httpStatus: null, providerErrorCode,
  remaining: null, used: null, lastCost: null, date: null });
function quotaNumber(value) {
  if (typeof value !== 'string' || !/^(?:0|[1-9]\d*)$/.test(value)) return null;
  const result = Number(value);
  return Number.isSafeInteger(result) ? result : null;
}
function providerDate(value) {
  if (typeof value !== 'string'
    || !/^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(value)) return null;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) && parsed.toUTCString() === value ? parsed.toISOString() : null;
}

async function probeOddsQuota(options = {}) {
  const env = options.env ?? process.env;
  const key = typeof env.ODDS_API_KEY === 'string' ? env.ODDS_API_KEY.trim() : '';
  if (!key) return { success: false, report: emptyReport('probe_key_missing') };
  const report = emptyReport(null);
  let response, signal;
  try {
    const url = new URL(ENDPOINT);
    url.searchParams.set('apiKey', key);
    signal = (options.timeoutSignal ?? AbortSignal.timeout)(TIMEOUT_MS);
    // Refuse redirects so the credential can only reach the fixed provider host.
    response = await (options.fetchImpl ?? fetch)(url, { method: 'GET', redirect: 'error', signal });
    report.httpStatus = Number.isInteger(response.status) && response.status >= 100 && response.status <= 599
      ? response.status : null;
    report.remaining = quotaNumber(response.headers.get('x-requests-remaining'));
    report.used = quotaNumber(response.headers.get('x-requests-used'));
    report.lastCost = quotaNumber(response.headers.get('x-requests-last'));
    report.date = providerDate(response.headers.get('date'));
    if (report.httpStatus !== 200) {
      let code;
      try { code = (await response.json())?.error_code; } catch { /* Never expose a provider body or exception. */ }
      report.providerErrorCode = PROVIDER_CODES.has(code) ? code : 'probe_http_error';
      return { success: false, report };
    }
    if ([report.remaining, report.used, report.lastCost].some((value) => value === null)) {
      report.providerErrorCode = 'probe_quota_invalid';
      return { success: false, report };
    }
    if (report.lastCost !== 0) {
      report.providerErrorCode = 'probe_nonzero_cost';
      return { success: false, report };
    }
    return { success: true, report };
  } catch (error) {
    report.providerErrorCode = signal?.aborted || error?.name === 'TimeoutError' || error?.name === 'AbortError'
      ? 'probe_timeout' : 'probe_request_failed';
    return { success: false, report };
  } finally {
    // A successful sports catalogue is unnecessary: retain only quota metadata.
    try { await response?.body?.cancel(); } catch { /* Already consumed or aborted. */ }
  }
}

// ODDS_API_ACCOUNTS_JSON check. Same rules as src/services/odds-provider/OddsAccounts.ts, without a build.
// Reports position, scope and balance only: no key, key fragment or parser message.
async function probeOddsAccounts(options = {}) {
  const env = options.env ?? process.env;
  let accounts;
  try { accounts = JSON.parse(env.ODDS_API_ACCOUNTS_JSON); } catch { return { success: false, report: { accounts: 0, error: 'accounts_json_unreadable' } }; }
  if (!Array.isArray(accounts) || !accounts.length || accounts.length > 10) return { success: false, report: { accounts: 0, error: 'accounts_list_invalid' } };
  const invalid = accounts.flatMap((account, i) => typeof account?.key === 'string' && account.key.trim()
    && typeof account.scope === 'string' && /^[a-zA-Z0-9_.:-]{1,120}$/.test(account.scope) ? [] : [i + 1]);
  if (invalid.length) return { success: false, report: { accounts: accounts.length, error: 'accounts_entry_invalid', positions: invalid } };
  if (new Set(accounts.map((a) => a.scope)).size !== accounts.length) return { success: false, report: { accounts: accounts.length, error: 'accounts_scope_duplicated' } };
  if (new Set(accounts.map((a) => a.key.trim())).size !== accounts.length) return { success: false, report: { accounts: accounts.length, error: 'accounts_key_duplicated' } };
  const results = [];
  for (const [i, { scope, key }] of accounts.entries()) {
    const { success, report } = await probeOddsQuota({ ...options, env: { ODDS_API_KEY: key } });
    // A key pasted into the scope field must not reach a public log.
    results.push({ position: i + 1, scope: accounts.some((a) => scope.includes(a.key.trim())) || /^[a-f0-9]{32}$/i.test(scope) ? 'scope_looks_like_a_key' : scope,
      working: success, remaining: report.remaining, used: report.used, error: report.providerErrorCode });
  }
  const working = results.filter((r) => r.working);
  return { success: working.length === accounts.length, report: { accounts: accounts.length, working: working.length,
    totalRemaining: working.reduce((sum, r) => sum + r.remaining, 0), results } };
}

async function main(options = {}) {
  if (String((options.env ?? process.env).ODDS_API_ACCOUNTS_JSON ?? '').trim()) {
    const { success, report } = await probeOddsAccounts(options);
    (options.write ?? console.log)(JSON.stringify(report));
    return success ? 0 : 1;
  }
  const result = await probeOddsQuota(options);
  (options.write ?? console.log)(JSON.stringify(result.report));
  return result.success ? 0 : 1;
}

if (require.main === module) main().then((code) => { process.exitCode = code; }).catch(() => {
  console.log(JSON.stringify(emptyReport('probe_request_failed')));
  process.exitCode = 1;
});

module.exports = { probeOddsQuota, probeOddsAccounts, main };
