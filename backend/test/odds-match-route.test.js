const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const axios = require('axios');
const { createClient } = require('@libsql/client');
const { readFileSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { randomUUID } = require('node:crypto');
const { SmartOddsRequestStore, SmartOddsRequestError } = require('../dist/services/odds-provider/SmartOddsRequestStore.js');
const { SystemObservabilityService } = require('../dist/services/SystemObservabilityService.js');
const {
  createApiRouter,
  getBulkOddsRouteTimeoutMs,
  getMatchOddsRouteTimeoutMs,
} = require('../dist/api/routes.js');
const {
  hasCurrentMatchMarketCoverage,
  MATCH_EVENT_ADDITIONAL_MARKETS,
} = require('../dist/services/OddsMarketPolicy.js');

test('match odds requests advanced markets but never imports correct score', () => {
  assert.equal(MATCH_EVENT_ADDITIONAL_MARKETS.includes('player_shots'), true);
  assert.equal(MATCH_EVENT_ADDITIONAL_MARKETS.includes('alternate_totals_cards'), true);
  assert.equal(MATCH_EVENT_ADDITIONAL_MARKETS.includes('alternate_totals_corners'), true);
  assert.equal(MATCH_EVENT_ADDITIONAL_MARKETS.includes('correct_score'), false);
  assert.equal(hasCurrentMatchMarketCoverage(MATCH_EVENT_ADDITIONAL_MARKETS), true);
  assert.equal(hasCurrentMatchMarketCoverage(['h2h', 'totals', 'spreads']), false);
});
const { OddsProviderCoordinator } = require('../dist/services/odds-provider/OddsProviderCoordinator.js');
const {
  getConfiguredFallbackProviderName,
  getConfiguredPrimaryProviderName,
} = require('../dist/services/odds-provider/providerRuntimeConfig.js');

const fixedFetchedAt = '2026-04-25T12:00:00.000Z';

const buildOddsApiMatch = () => ({
  matchId: 'odds_event_123',
  homeTeam: 'Inter',
  awayTeam: 'Milan',
  commenceTime: '2026-04-25T18:45:00.000Z',
  bookmakers: [
    {
      bookmakerKey: 'pinnacle',
      bookmakerName: 'Pinnacle',
      markets: [
        {
          marketKey: 'h2h',
          outcomes: [
            { name: 'Inter', price: 1.91 },
            { name: 'Draw', price: 3.45 },
            { name: 'Milan', price: 4.2 },
          ],
        },
        {
          marketKey: 'totals',
          outcomes: [
            { name: 'Over', price: 1.83, point: 2.5 },
            { name: 'Under', price: 2.05, point: 2.5 },
          ],
        },
      ],
    },
  ],
});

const startRouter = async ({ coordinator, bundleOverrides = {}, snapshots, dbOverrides = {}, kickoffSyncService = null, observability = null }) => {
  const app = express();
  app.use(express.json());
  app.use('/api', createApiRouter({
    db: {
      saveOddsSnapshot: async (snapshot) => {
        snapshots.push(snapshot);
      },
      getLatestOddsSnapshotForMatch: async () => null,
      getLatestRealOddsSnapshotForMatch: async () => null,
      findMatchByTeams: async () => null,
      getMatchById: async () => null,
      updateMatchKickoff: async () => undefined,
      getUpcomingMatches: async () => [],
      ...dbOverrides,
    },
    svc: {},
    ...(observability ? { observability } : {}),
    createOddsProviderCoordinatorBundle: () => ({
      coordinator,
      primaryProviderName: 'odds_api',
      fallbackProviderName: null,
      apiKey: 'test-odds-api-key',
      ...bundleOverrides,
    }),
    ...(kickoffSyncService
      ? { createOddsApiKickoffSyncService: () => kickoffSyncService }
      : {}),
  }));

  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}/api`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
};

const postMatchOdds = async (baseUrl, body) => {
  const response = await fetch(`${baseUrl}/scraper/odds/match`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return {
    status: response.status,
    json: await response.json(),
  };
};

test('a stalled saved-quote read returns a cache miss without contacting the provider', async (t) => {
  const snapshots = [];
  let releaseRead, reads = 0, providerCalls = 0;
  const pending = new Promise((resolve) => { releaseRead = resolve; });
  const server = await startRouter({
    snapshots,
    coordinator: {
      getMatchOdds: async () => { providerCalls++; throw new Error('unexpected provider call'); },
      getCompetitionOdds: async () => { providerCalls++; throw new Error('unexpected provider call'); },
    },
    dbOverrides: {
      getLatestRealOddsSnapshotForMatch: () => { reads++; return pending; },
    },
  });
  t.after(() => { releaseRead(null); return server.close(); });
  const response = await fetch(`${server.baseUrl}/scraper/odds/match`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ matchId: 'stalled-cache-only', competition: 'Serie A', homeTeam: 'Inter',
      awayTeam: 'Milan', cacheOnly: true }),
    signal: AbortSignal.timeout(8_000),
  });
  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.equal(payload.data.found, false);
  assert.equal(payload.data.cacheOnly, true);
  assert.match(payload.data.message, /senza quote/);
  assert.equal(reads, 1);
  assert.equal(providerCalls, 0);
  assert.deepEqual(snapshots, []);
});

for (const providerStatus of ['unhealthy', 'disabled', 'degraded']) {
  test(`bulk odds reports ${providerStatus} without confusing provider failure with an empty calendar`, async () => {
    const snapshots = [];
    const server = await startRouter({
      snapshots,
      coordinator: {
        getCompetitionOdds: async () => ({
          matches: [], fetchedAt: fixedFetchedAt, isMerged: false,
          warnings: [], fallbackReason: null, providerRuntime: {},
          providerHealth: { odds_api: { status: providerStatus, message: 'provider diagnostic' } },
        }),
      },
    });
    try {
      const result = await fetch(`${server.baseUrl}/scraper/odds`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ competition: 'Serie A' }),
      });
      const payload = await result.json();
      const failed = providerStatus !== 'degraded';
      assert.equal(result.status, failed ? 503 : 200);
      assert.equal(payload.success, !failed);
      assert.equal(snapshots.length, 0);
      if (failed) assert.equal(payload.providerHealth.odds_api.status, providerStatus);
    } finally {
      await server.close();
    }
  });
}

const getJson = async (baseUrl, path) => {
  const response = await fetch(`${baseUrl}${path}`);
  return {
    status: response.status,
    json: await response.json(),
  };
};

test('odds status reads persisted quota and calendar without touching a provider or inventing coverage', async () => {
  let providerCalls = 0, overviewCalls = 0;
  const server = await startRouter({ snapshots: [], coordinator: { getCompetitionOdds: async () => { providerCalls++; throw new Error('must not call provider'); } },
    dbOverrides: { oddsRequests: { overview: async () => {
      overviewCalls++;
      return { observedAt: null, providers: [], usage: [], events: [], plannedForecast: null };
    } } },
  });
  try {
    const result = await getJson(server.baseUrl, '/research/odds-status');
    assert.equal(result.status, 200);
    assert.equal(overviewCalls, 1); assert.equal(providerCalls, 0);
    assert.equal(result.json.data.configuredProviders[0].provider, 'odds_api');
    assert.ok(['CONFIGURED_NOT_PROBED', 'NOT_CONFIGURED'].includes(result.json.data.configuredProviders[0].status));
    assert.equal(result.json.data.fallback.status, 'UNAVAILABLE');
    assert.equal(result.json.data.plannedForecast.completeCalendarVerified, false);
    assert.equal(result.json.data.plannedForecast.futureKickoffsVerified, false);
    assert.equal(result.json.data.plannedForecast.measuredQuota, null);
    assert.equal(result.json.data.plannedForecast.estimatedCredits, 0);
    assert.equal(result.json.data.plannedForecast.projectedTotalCredits, 0);
    assert.equal(result.json.data.bookmakers, undefined);
  } finally { await server.close(); }
});

test('the production dashboard client is cache-only and shares the three-market T-15 request key semantics', async (t) => {
  const keys = ['ODDS_API_KEY', 'ODDS_INFORMATIONAL_NETWORK_ENABLED'];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  process.env.ODDS_API_KEY = 'unit-test-only'; delete process.env.ODDS_INFORMATIONAL_NETWORK_ENABLED;
  t.after(() => { for (const key of keys) { if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key]; } });
  let httpCalls = 0;
  const errors = [], warnings = [], infos = [], savedRuns = [], requests = [];
  t.mock.method(axios, 'get', async () => { httpCalls++; throw new Error('unexpected provider HTTP request'); });
  t.mock.method(console, 'error', (...args) => errors.push(args));
  t.mock.method(console, 'warn', (...args) => warnings.push(args));
  t.mock.method(console, 'info', (...args) => infos.push(args));
  const path = join(tmpdir(), `odds-route-cache-policy-${randomUUID()}.db`);
  const client = createClient({ url: `file:${path}` });
  t.after(() => {
    client.close();
    for (const suffix of ['', '-wal', '-shm']) {
      try { rmSync(path + suffix, { force: true }); }
      catch (error) { if (!['EPERM', 'EBUSY'].includes(error.code)) throw error; }
    }
  });
  await client.executeMultiple(readFileSync(join(__dirname, '../migrations/018_smart_odds.sql'), 'utf8'));
  const manager = new SmartOddsRequestStore(client, async () => {});
  const app = express(); app.use(express.json());
  const db = {
    getLatestOddsSnapshotForMatch: async () => null, getLatestRealOddsSnapshotForMatch: async () => null,
    findMatchByTeams: async () => null, getMatchById: async () => null,
    saveSystemRun: async (entry) => savedRuns.push(entry),
    oddsRequests: { execute: async (request, fetcher) => {
      requests.push(request); return manager.execute(request, fetcher);
    } },
  };
  app.use('/api', createApiRouter({ svc: {}, db, observability: new SystemObservabilityService(db) }));
  const server = app.listen(0); await new Promise((resolve) => server.once('listening', resolve));
  try {
    const response = await postMatchOdds(`http://127.0.0.1:${server.address().port}/api`, {
      competition: 'Serie A', homeTeam: 'Inter', awayTeam: 'Milan', commenceTime: '2026-11-01T19:45:00Z',
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.data.found, false);
    assert.equal(response.json.data.selectedOddsCount, 0);
    assert.deepEqual(response.json.data.selectedOdds, {});
    assert.equal(response.json.data.usedSyntheticOdds, false);
    assert.match(response.json.data.warnings.join(' '), /odds_cache_only/);
    assert.equal(response.json.data.providerHealth.odds_api.status, 'not_checked');
    assert.equal(httpCalls, 0);
    assert.equal(errors.length, 0);
    assert.equal(warnings.length, 0);
    assert.equal(savedRuns.length, 1);
    assert.equal(savedRuns[0].success, false);
    assert.equal(savedRuns[0].errorCategory, null);
    assert.equal(savedRuns[0].metadata.outcome, 'skipped');
    assert.equal(savedRuns[0].metadata.skipReason, 'odds_cache_only');
    const loggedRun = infos.map(([line]) => String(line).startsWith('{') ? JSON.parse(line) : null)
      .find((entry) => entry?.event === 'provider_run');
    assert.equal(loggedRun.level, 'info');
    assert.equal(loggedRun.outcome, 'skipped');
    assert.ok(infos.some(([line]) => String(line).includes('provider odds_api skipped')));
    assert.equal((await client.execute('SELECT COUNT(*) AS n FROM smart_odds_requests')).rows[0].n, 0);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].operation, 'dashboard');
    assert.equal(requests[0].priority, 'informational');
    assert.equal(requests[0].allowNetwork, false);
    assert.equal(requests[0].cacheMaxAgeMs, 1800000);
    assert.deepEqual(requests[0].markets, ['h2h', 'spreads', 'totals']);
  } finally { await new Promise((resolve) => server.close(resolve)); }
});

const withProviderEnv = (nextEnv, fn) => {
  const keys = ['ODDS_API_KEY', 'THE_ODDS_API_KEY', 'ODDS_PRIMARY_PROVIDER'];
  for (const key of Object.keys(nextEnv)) {
    if (!keys.includes(key)) keys.push(key);
  }
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const restore = () => {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  };

  try {
    for (const key of keys) delete process.env[key];
    Object.assign(process.env, nextEnv);
    const result = fn();
    if (result && typeof result.then === 'function') {
      return result.finally(restore);
    }
    restore();
    return result;
  } catch (error) {
    restore();
    throw error;
  }
};

const createRouteProvider = (name, options = {}) => ({
  getProviderName: () => name,
  async getCompetitionOdds() {
    return {
      matches: [],
      fetchedAt: fixedFetchedAt,
      fallbackReason: null,
      warnings: [],
    };
  },
  async getOddsForFixtures() {
    options.calls.count += 1;
    if (options.calls.count === 1 && options.firstNeverResolves) {
      return new Promise(() => {});
    }

    return {
      matches: options.matchesAfterFirst ?? [],
      fetchedAt: fixedFetchedAt,
      fallbackReason: options.fallbackReason ?? null,
      warnings: options.warnings ?? [],
    };
  },
  async healthCheck() {
    return {
      provider: name,
      status: 'healthy',
      checkedAt: fixedFetchedAt,
    };
  },
  extractBestOdds(match) {
    const result = {};
    for (const bookmaker of match.bookmakers ?? []) {
      for (const market of bookmaker.markets ?? []) {
        for (const outcome of market.outcomes ?? []) {
          if (market.marketKey === 'h2h' && outcome.name === match.homeTeam) result.homeWin = outcome.price;
          if (market.marketKey === 'h2h' && outcome.name === 'Draw') result.draw = outcome.price;
          if (market.marketKey === 'h2h' && outcome.name === match.awayTeam) result.awayWin = outcome.price;
        }
      }
    }
    return result;
  },
  compareBookmakers() {
    return {};
  },
  calculateMargin() {
    return null;
  },
  getRuntimeMetadata() {
    return {};
  },
  async close() {},
});

test('bulk cache-policy skip preserves HTTP 503 while its provider_run is informational', async (t) => {
  const errorLogs = [], snapshots = [], savedRuns = [];
  t.mock.method(console, 'error', (...args) => errorLogs.push(args));
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'info', () => {});
  const provider = createRouteProvider('odds_api', { calls: { count: 0 } });
  provider.getCompetitionOdds = async () => { throw new SmartOddsRequestError('odds_cache_only'); };
  const server = await startRouter({ snapshots, coordinator: new OddsProviderCoordinator(provider),
    observability: new SystemObservabilityService({ saveSystemRun: async (entry) => savedRuns.push(entry) }),
  });
  try {
    const response = await fetch(`${server.baseUrl}/scraper/odds`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ competition: 'Serie A' }),
    });
    const payload = await response.json();
    assert.equal(response.status, 503);
    assert.equal(payload.success, false);
    assert.match(payload.warnings.join(' '), /odds_cache_only/);
    assert.equal(errorLogs.length, 0);
    assert.equal(snapshots.length, 0);
    assert.equal(savedRuns[0].metadata.outcome, 'skipped');
    assert.equal(savedRuns[0].errorCategory, null);
  } finally { await server.close(); }
});

for (const scenario of [
  { name: 'transport failure', error: new SmartOddsRequestError('odds_transport_failed', 502) },
  { name: 'timeout', error: new Error('Provider odds_api timeout after 25ms') },
  { name: 'untyped cache-policy message', error: new Error('odds_cache_only') },
  { name: 'genuine missing fixture', error: null },
]) {
  test(`match odds retains technical ERROR logging for ${scenario.name}`, async (t) => {
    const errorLogs = [], savedRuns = [];
    t.mock.method(console, 'error', (line) => errorLogs.push(JSON.parse(line)));
    t.mock.method(console, 'warn', () => {});
    t.mock.method(console, 'info', () => {});
    const provider = createRouteProvider('odds_api', { calls: { count: 0 } });
    provider.getOddsForFixtures = async () => {
      if (scenario.error) throw scenario.error;
      return { matches: [], fetchedAt: fixedFetchedAt, fallbackReason: null, warnings: [] };
    };
    const server = await startRouter({ snapshots: [], coordinator: new OddsProviderCoordinator(provider),
      observability: new SystemObservabilityService({ saveSystemRun: async (entry) => savedRuns.push(entry) }),
    });
    try {
      const response = await postMatchOdds(server.baseUrl, {
        competition: 'Serie A', homeTeam: 'Inter', awayTeam: 'Milan', commenceTime: '2026-11-01T19:45:00Z',
      });
      assert.equal(response.status, 200);
      assert.equal(response.json.data.found, false);
      assert.equal(response.json.data.selectedOddsCount, 0);
      assert.equal(errorLogs.length, 1);
      assert.equal(errorLogs[0].event, 'provider_run');
      assert.equal(errorLogs[0].level, 'error');
      assert.equal(savedRuns[0].success, false);
      assert.equal(savedRuns[0].metadata.outcome, undefined);
      assert.equal(savedRuns[0].errorCategory, scenario.name === 'timeout' ? 'timeout' : 'fixture_matching_failed');
    } finally { await server.close(); }
  });
}

test('provider runtime defaulta a Odds API', () => {
  withProviderEnv({}, () => {
    assert.equal(getConfiguredPrimaryProviderName(), 'odds_api');
    assert.equal(getConfiguredFallbackProviderName(), null);
  });
});

test('provider runtime ignora provider primari non supportati e resta su Odds API', () => {
  withProviderEnv({
    ODDS_PRIMARY_PROVIDER: 'legacy_provider',
    ODDS_API_KEY: 'configured',
  }, () => {
    assert.equal(getConfiguredPrimaryProviderName(), 'odds_api');
    assert.equal(getConfiguredFallbackProviderName(), null);
  });
});

test('provider runtime rispetta ODDS_PRIMARY_PROVIDER=odds_api', () => {
  withProviderEnv({
    ODDS_PRIMARY_PROVIDER: 'odds_api',
    ODDS_API_KEY: 'configured',
  }, () => {
    assert.equal(getConfiguredPrimaryProviderName(), 'odds_api');
    assert.equal(getConfiguredFallbackProviderName(), null);
  });
});

test('provider runtime usa Odds API quando la chiave e configurata', () => {
  withProviderEnv({
    ODDS_API_KEY: 'configured',
  }, () => {
    assert.equal(getConfiguredPrimaryProviderName(), 'odds_api');
    assert.equal(getConfiguredFallbackProviderName(), null);
  });
});

test('bulk odds route timeout lascia budget al provider dopo timeout configurato', () => {
  withProviderEnv({
    ODDS_PROVIDER_COMPETITION_TIMEOUT_MS: '60000',
  }, () => {
    assert.ok(
      getBulkOddsRouteTimeoutMs() > 60000,
      'route timeout must exceed a single provider timeout so fallback can complete'
    );
  });
});

test('match odds route timeout non taglia il coordinatore prima del provider fixture-scoped', () => {
  withProviderEnv({
    ODDS_PROVIDER_MATCH_TIMEOUT_MS: '45000',
  }, () => {
    assert.ok(
      getMatchOddsRouteTimeoutMs() > 45000,
      'match route timeout must exceed fixture provider timeout so fallback can complete'
    );
  });
});

test('/scraper/odds/match ritorna selectedOdds da Odds API e salva snapshot con match locale', async () => {
  const snapshots = [];
  const oddsMatch = buildOddsApiMatch();
  oddsMatch.capturedAt = '2026-04-25T11:58:00.000Z';
  const selectedOdds = {
    homeWin: 1.91,
    draw: 3.45,
    awayWin: 4.2,
    over25: 1.83,
    under25: 2.05,
  };
  const requests = [];
  const coordinator = {
    async getOddsForFixtures(request) {
      requests.push(request);
      return {
        primaryProvider: 'odds_api',
        fetchedAt: fixedFetchedAt,
        fallbackReason: null,
        providerHealth: {
          odds_api: {
            provider: 'odds_api',
            status: 'healthy',
            checkedAt: fixedFetchedAt,
          },
        },
        providerRuntime: {
          odds_api: {
            remainingRequests: 499,
            fetchDetails: {
              marketsUsed: ['h2h', 'totals', 'spreads'],
              candidateCount: 1,
              matchesReceived: 1,
            },
          },
        },
        isMerged: false,
        warnings: [],
        matches: [
          {
            match: oddsMatch,
            providerMatches: {
              odds_api: oddsMatch,
            },
            oddsSource: 'odds_api',
            fallbackReason: null,
            providerHealth: {
              odds_api: {
                provider: 'odds_api',
                status: 'healthy',
                checkedAt: fixedFetchedAt,
              },
            },
            fetchedAt: fixedFetchedAt,
            isMerged: false,
            marketSources: { h2h: ['odds_api'], totals: ['odds_api'] },
            bestOddsByProvider: { odds_api: selectedOdds },
            selectedBookmakerKey: 'pinnacle',
            selectedBookmakerName: 'Pinnacle',
            bookmakerComparisonByProvider: { odds_api: { Pinnacle: selectedOdds } },
            marginsByProvider: { odds_api: {} },
          },
        ],
      };
    },
  };

  const server = await startRouter({ coordinator, snapshots });
  try {
    const { status, json } = await postMatchOdds(server.baseUrl, {
      matchId: 'understat_match_1',
      competition: 'Serie A',
      homeTeam: 'Inter',
      awayTeam: 'Milan',
      commenceTime: '2026-04-25T18:45:00.000Z',
    });

    assert.equal(status, 200);
    assert.equal(json.success, true);
    assert.equal(json.data.found, true);
    assert.equal(json.data.source, 'odds_api');
    assert.equal(json.data.oddsSource, 'odds_api');
    assert.equal(json.data.primaryProvider, 'odds_api');
    assert.equal(json.data.fallbackProvider, null);
    assert.equal(json.data.selectedProvider, 'odds_api');
    assert.equal(json.data.selectedBookmakerName, 'Pinnacle');
    assert.ok(json.data.timeoutMs >= 45000);
    assert.equal(json.data.providerHealth.odds_api.status, 'healthy');
    assert.deepEqual(json.data.warnings, []);
    assert.equal(json.data.marketCount, 2);
    assert.equal(json.data.selectedOddsCount, 5);
    assert.deepEqual(json.data.selectedOdds, selectedOdds);
    assert.deepEqual(json.data.oddsApiOdds, selectedOdds);
    assert.deepEqual(json.data.fallbackOdds, {});
    assert.equal(json.data.providerMatchId, 'event_123');
    assert.equal(json.data.matchedHomeTeam, 'Inter');
    assert.equal(json.data.matchedAwayTeam, 'Milan');
    assert.equal(json.data.commenceTime, '2026-04-25T18:45:00.000Z');
    assert.equal(json.data.match.commenceTime, '2026-04-25T18:45:00.000Z');
    // The competition endpoint only accepts the small, documented base set.
    // Extended markets are requested after fixture matching, per event.
    assert.deepEqual(requests[0].markets, ['h2h', 'totals', 'spreads']);
    assert.deepEqual(requests[0].fallbackMarkets, ['h2h', 'totals', 'spreads']);
    for (const eventOnlyMarket of [
      'h2h_3_way', 'alternate_totals', 'alternate_spreads', 'btts', 'double_chance',
      'draw_no_bet', 'team_totals', 'alternate_team_totals',
    ]) {
      assert.ok(!requests[0].markets.includes(eventOnlyMarket));
      assert.ok(!requests[0].fallbackMarkets.includes(eventOnlyMarket));
      assert.ok(requests[0].extraEventMarkets.includes(eventOnlyMarket));
    }
    // Solo chiavi VALIDE di the-odds-api (verificate live 2026-07).
    assert.ok(!requests[0].extraEventMarkets.includes('player_shots'));
    assert.ok(!requests[0].extraEventMarkets.includes('player_shots_on_target'));
    assert.ok(requests[0].extraEventMarkets.includes('alternate_totals_cards'));
    // Corner: prima non venivano mai richiesti (si usava 'corners', inesistente).
    assert.ok(requests[0].extraEventMarkets.includes('alternate_totals_corners'));
    assert.ok(requests[0].extraEventMarkets.includes('alternate_spreads_corners'));
    // Chiavi inesistenti sul provider: non devono piu' essere richieste.
    for (const invalid of ['shots', 'shots_on_target', 'cards', 'corners', 'fouls']) {
      assert.ok(
        !requests[0].extraEventMarkets.includes(invalid),
        `il mercato '${invalid}' non e' una chiave valida di the-odds-api e non va richiesto`
      );
    }
    assert.equal(requests[0].includeExtendedGroups, false);

    assert.equal(snapshots.length, 1);
    assert.equal(snapshots[0].matchId, 'understat_match_1');
    assert.equal(snapshots[0].oddsProviderMatchId, 'event_123');
    assert.equal(snapshots[0].source, 'odds_api');
    assert.equal(snapshots[0].capturedAt, oddsMatch.capturedAt);
    assert.equal(snapshots[0].selectedBookmakerKey, 'pinnacle');
    assert.equal(snapshots[0].selectedBookmakerName, 'Pinnacle');
    assert.equal(snapshots[0].commenceTime, '2026-04-25T18:45:00.000Z');
    assert.deepEqual(snapshots[0].selectedOdds, selectedOdds);
    assert.deepEqual(snapshots[0].liveSelectedOdds, selectedOdds);
    assert.equal(snapshots[0].usedFallbackBookmaker, false);
  } finally {
    await server.close();
  }
});

test('/scraper/odds/match riusa uno snapshot bookmaker reale recente quando la fixture non e piu live', async () => {
  const snapshots = [];
  let providerCalls = 0;
  const coordinator = {
    async getOddsForFixtures() {
      providerCalls += 1;
      throw new Error('il provider live non deve essere interrogato');
    },
  };
  const capturedAt = new Date().toISOString();
  const server = await startRouter({
    coordinator,
    snapshots,
    dbOverrides: {
      getLatestRealOddsSnapshotForMatch: async () => ({
        source: 'odds_api',
        captured_at: capturedAt,
        commence_time: '2026-04-25T18:45:00.000Z',
        selectedBookmakerKey: 'codere_it',
        selectedBookmakerName: 'Codere (IT)',
        selectedOdds: { homeWin: 1.91, draw: 3.4, awayWin: 4.2 },
        liveSelectedOdds: { homeWin: 1.91, draw: 3.4, awayWin: 4.2 },
        allBookmakerOdds: { 'Codere (IT)': { homeWin: 1.91, draw: 3.4, awayWin: 4.2 } },
        marketsRequested: MATCH_EVENT_ADDITIONAL_MARKETS,
        usedSyntheticOdds: false,
        usedFallbackBookmaker: false,
      }),
    },
  });
  try {
    const { status, json } = await postMatchOdds(server.baseUrl, {
      matchId: 'understat_match_snapshot',
      competition: 'Serie A',
      homeTeam: 'Roma',
      awayTeam: 'Fiorentina',
      commenceTime: '2026-04-25T18:45:00.000Z',
    });

    assert.equal(status, 200);
    assert.equal(json.data.found, true);
    assert.equal(json.data.snapshotReused, true);
    assert.equal(json.data.selectedBookmakerName, 'Codere (IT)');
    assert.deepEqual(json.data.selectedOdds, { homeWin: 1.91, draw: 3.4, awayWin: 4.2 });
    assert.equal(providerCalls, 0);
  } finally {
    await server.close();
  }
});

test('/scraper/odds/match usa commenceTime richiesto se il provider non lo espone', async () => {
  const snapshots = [];
  const providerMatch = {
    ...buildOddsApiMatch(),
    commenceTime: undefined,
  };
  const selectedOdds = { homeWin: 1.91, draw: 3.45, awayWin: 4.2 };
  const coordinator = {
    async getOddsForFixtures() {
      return {
        primaryProvider: 'odds_api',
        fetchedAt: fixedFetchedAt,
        fallbackReason: null,
        providerHealth: {
          odds_api: {
            provider: 'odds_api',
            status: 'healthy',
            checkedAt: fixedFetchedAt,
          },
        },
        providerRuntime: { odds_api: { remainingRequests: 499, fetchDetails: { candidateCount: 1 } } },
        isMerged: false,
        warnings: [],
        matches: [
          {
            match: providerMatch,
            providerMatches: { odds_api: providerMatch },
            oddsSource: 'odds_api',
            fallbackReason: null,
            providerHealth: {},
            fetchedAt: fixedFetchedAt,
            isMerged: false,
            marketSources: { h2h: ['odds_api'] },
            bestOddsByProvider: { odds_api: selectedOdds },
            selectedBookmakerKey: 'pinnacle',
            selectedBookmakerName: 'Pinnacle',
            bookmakerComparisonByProvider: { odds_api: { Pinnacle: selectedOdds } },
            marginsByProvider: { odds_api: {} },
          },
        ],
      };
    },
  };

  const server = await startRouter({ coordinator, snapshots });
  try {
    const { status, json } = await postMatchOdds(server.baseUrl, {
      matchId: 'understat_match_1',
      competition: 'Serie A',
      homeTeam: 'Inter',
      awayTeam: 'Milan',
      commenceTime: '2026-04-25T18:45:00.000Z',
    });

    assert.equal(status, 200);
    assert.equal(json.data.found, true);
    assert.equal(json.data.commenceTime, '2026-04-25T18:45:00.000Z');
    assert.equal(json.data.match.commenceTime, '2026-04-25T18:45:00.000Z');
    assert.equal(snapshots[0].commenceTime, '2026-04-25T18:45:00.000Z');
  } finally {
    await server.close();
  }
});

test('/scraper/odds/match ritorna diagnostica quando Odds API non trova la fixture', async () => {
  const snapshots = [];
  const coordinator = {
    async getOddsForFixtures() {
      return {
        primaryProvider: 'odds_api',
        fetchedAt: fixedFetchedAt,
        fallbackReason: 'Fixture non trovata',
        providerHealth: {
          odds_api: {
            provider: 'odds_api',
            status: 'degraded',
            checkedAt: fixedFetchedAt,
            message: 'Nessun match compatibile',
          },
        },
        providerRuntime: {
          odds_api: {
            remainingRequests: 498,
            fetchDetails: {
              marketsUsed: ['h2h', 'totals', 'spreads'],
              candidateCount: 2,
              matchesReceived: 2,
              fixtureDiagnostics: [
                {
                  matched: false,
                  candidateCount: 2,
                  bestScore: 0.7,
                  warnings: ['home_away_inverted_candidate'],
                  candidates: [
                    {
                      candidate: {
                        matchId: 'odds_other_1',
                        homeTeam: 'Roma',
                        awayTeam: 'Lazio',
                        commenceTime: '2026-04-25T18:45:00.000Z',
                      },
                      score: 0.7,
                      reason: 'team_pair_weak',
                    },
                  ],
                },
              ],
            },
          },
        },
        isMerged: false,
        warnings: ['Fixture non trovate in Odds API: 1/1'],
        matches: [],
      };
    },
  };

  const server = await startRouter({ coordinator, snapshots });
  try {
    const { status, json } = await postMatchOdds(server.baseUrl, {
      matchId: 'understat_match_missing',
      competition: 'Serie A',
      homeTeam: 'Inter',
      awayTeam: 'Milan',
      commenceTime: '2026-04-25T18:45:00.000Z',
    });

    assert.equal(status, 200);
    assert.equal(json.success, true);
    assert.equal(json.data.found, false);
    assert.equal(json.data.source, 'odds_api');
    assert.equal(json.data.primaryProvider, 'odds_api');
    assert.equal(json.data.fallbackProvider, null);
    assert.equal(json.data.selectedProvider, null);
    assert.ok(json.data.timeoutMs >= 45000);
    assert.equal(json.data.providerHealth.odds_api.status, 'degraded');
    assert.equal(json.data.marketCount, 0);
    assert.equal(json.data.selectedOddsCount, 0);
    assert.equal(json.data.candidateCount, 2);
    assert.equal(json.data.requestedFixture.homeTeam, 'Inter');
    assert.match(json.data.message, /Quote non trovate/i);
    assert.match(json.data.warnings.join(' '), /Fixture non trovate/i);
    assert.equal(snapshots.length, 0);
  } finally {
    await server.close();
  }
});

test('/scraper/odds/match ritenta una volta dopo sync kickoff se il primo matching e fuori finestra 36h', async () => {
  const snapshots = [];
  const selectedOdds = { homeWin: 1.91, draw: 3.45, awayWin: 4.2 };
  const calls = [];
  const oddsMatch = {
    ...buildOddsApiMatch(),
    commenceTime: '2026-05-23T16:00:00.000Z',
  };
  const coordinator = {
    async getOddsForFixtures(request) {
      calls.push(request);
      if (calls.length === 1) {
        return {
          primaryProvider: 'odds_api',
          fetchedAt: fixedFetchedAt,
          fallbackReason: 'Copertura parziale Odds API sulle fixture richieste',
          providerHealth: {
            odds_api: {
              provider: 'odds_api',
              status: 'degraded',
              checkedAt: fixedFetchedAt,
            },
          },
          providerRuntime: {
            odds_api: {
              remainingRequests: 498,
              fetchDetails: {
                candidateCount: 1,
                matchesReceived: 1,
                fixtureDiagnostics: [
                  {
                    matched: false,
                    candidateCount: 1,
                    bestScore: 0,
                    warnings: [],
                    candidates: [
                      {
                        candidate: {
                          matchId: 'odds_event_123',
                          homeTeam: 'Inter',
                          awayTeam: 'Milan',
                          commenceTime: '2026-05-23T16:00:00.000Z',
                        },
                        score: 0,
                        straightTeamScore: 2,
                        timeDiffHours: 792,
                        reason: 'kickoff_outside_36h_window',
                        warnings: [],
                      },
                    ],
                  },
                ],
              },
            },
          },
          isMerged: false,
          warnings: ['Fixture non trovate in Odds API: 1/1'],
          matches: [],
        };
      }

      return {
        primaryProvider: 'odds_api',
        fetchedAt: fixedFetchedAt,
        fallbackReason: null,
        providerHealth: {
          odds_api: {
            provider: 'odds_api',
            status: 'healthy',
            checkedAt: fixedFetchedAt,
          },
        },
        providerRuntime: {
          odds_api: {
            remainingRequests: 497,
            fetchDetails: { candidateCount: 1, matchesReceived: 1 },
          },
        },
        isMerged: false,
        warnings: [],
        matches: [
          {
            match: oddsMatch,
            providerMatches: { odds_api: oddsMatch },
            oddsSource: 'odds_api',
            fallbackReason: null,
            providerHealth: {},
            fetchedAt: fixedFetchedAt,
            isMerged: false,
            marketSources: { h2h: ['odds_api'] },
            bestOddsByProvider: { odds_api: selectedOdds },
            selectedBookmakerKey: 'pinnacle',
            selectedBookmakerName: 'Pinnacle',
            bookmakerComparisonByProvider: { odds_api: { Pinnacle: selectedOdds } },
            marginsByProvider: { odds_api: {} },
          },
        ],
      };
    },
  };
  let syncCalls = 0;
  let getMatchCalls = 0;
  const kickoffSyncService = {
    async syncSingleMatchKickoffFromOddsApi() {
      syncCalls += 1;
      return {
        corrected: true,
        correction: {
          matchId: 'understat_match_wrong_kickoff',
          oldDate: '2026-04-20T16:00:00.000Z',
          newDate: '2026-05-23T16:00:00.000Z',
          homeTeam: 'Inter',
          awayTeam: 'Milan',
          providerMatchId: 'odds_event_123',
        },
        warnings: ['kickoff_outside_36h_window_corrected:understat_match_wrong_kickoff'],
      };
    },
    async syncUpcomingKickoffsFromOddsApi() {
      throw new Error('not used in this test');
    },
  };
  const server = await startRouter({
    coordinator,
    snapshots,
    kickoffSyncService,
    dbOverrides: {
      async getMatchById() {
        getMatchCalls += 1;
        return {
          match_id: 'understat_match_wrong_kickoff',
          home_team_name: 'Inter',
          away_team_name: 'Milan',
          competition: 'Serie A',
          date: getMatchCalls === 1 ? '2026-04-20T16:00:00.000Z' : '2026-05-23T16:00:00.000Z',
        };
      },
    },
  });

  try {
    const { status, json } = await postMatchOdds(server.baseUrl, {
      matchId: 'understat_match_wrong_kickoff',
      competition: 'Serie A',
      homeTeam: 'Inter',
      awayTeam: 'Milan',
      commenceTime: '2026-04-20T16:00:00.000Z',
    });

    assert.equal(status, 200);
    assert.equal(json.data.found, true);
    assert.deepEqual(json.data.selectedOdds, selectedOdds);
    assert.equal(json.data.commenceTime, '2026-05-23T16:00:00.000Z');
    assert.equal(calls.length, 2);
    assert.equal(syncCalls, 1);
    assert.equal(calls[0].fixtures[0].commenceTime, '2026-04-20T16:00:00.000Z');
    assert.equal(calls[1].fixtures[0].commenceTime, '2026-05-23T16:00:00.000Z');
    assert.ok(json.data.warnings.includes('retry_after_kickoff_sync'));
    assert.ok(json.data.warnings.includes('kickoff_corrected_before_odds_lookup'));
    assert.equal(snapshots.length, 1);
  } finally {
    await server.close();
  }
});

test('/scraper/odds/match non salva in cache una risposta found=false', async () => {
  const snapshots = [];
  const selectedOdds = { homeWin: 1.91, draw: 3.45, awayWin: 4.2 };
  let calls = 0;
  const coordinator = {
    async getOddsForFixtures() {
      calls += 1;
      if (calls === 1) {
        return {
          primaryProvider: 'odds_api',
          fetchedAt: fixedFetchedAt,
          fallbackReason: 'Timeout provider',
          providerHealth: {
            odds_api: {
              provider: 'odds_api',
              status: 'degraded',
              checkedAt: fixedFetchedAt,
              message: 'Timeout provider',
            },
          },
          providerRuntime: {
            odds_api: {
              remainingRequests: 498,
              fetchDetails: { candidateCount: 0, matchesReceived: 0 },
            },
          },
          isMerged: false,
          warnings: ['Timeout provider'],
          matches: [],
        };
      }

      const oddsMatch = buildOddsApiMatch();
      return {
        primaryProvider: 'odds_api',
        fetchedAt: fixedFetchedAt,
        fallbackReason: null,
        providerHealth: {
          odds_api: {
            provider: 'odds_api',
            status: 'healthy',
            checkedAt: fixedFetchedAt,
          },
        },
        providerRuntime: {
          odds_api: {
            remainingRequests: 497,
            fetchDetails: { candidateCount: 1, matchesReceived: 1 },
          },
        },
        isMerged: false,
        warnings: [],
        matches: [
          {
            match: oddsMatch,
            providerMatches: { odds_api: oddsMatch },
            oddsSource: 'odds_api',
            fallbackReason: null,
            providerHealth: {
              odds_api: {
                provider: 'odds_api',
                status: 'healthy',
                checkedAt: fixedFetchedAt,
              },
            },
            fetchedAt: fixedFetchedAt,
            isMerged: false,
            marketSources: { h2h: ['odds_api'] },
            bestOddsByProvider: { odds_api: selectedOdds },
            selectedBookmakerKey: 'pinnacle',
            selectedBookmakerName: 'Pinnacle',
            bookmakerComparisonByProvider: { odds_api: { Pinnacle: selectedOdds } },
            marginsByProvider: { odds_api: {} },
          },
        ],
      };
    },
  };

  const server = await startRouter({ coordinator, snapshots });
  const body = {
    matchId: 'understat_match_retry_after_timeout',
    competition: 'Serie A',
    homeTeam: 'Inter',
    awayTeam: 'Milan',
    commenceTime: '2026-04-25T18:45:00.000Z',
  };

  try {
    const first = await postMatchOdds(server.baseUrl, body);
    const second = await postMatchOdds(server.baseUrl, body);

    assert.equal(first.status, 200);
    assert.equal(first.json.data.found, false);
    assert.equal(second.status, 200);
    assert.equal(second.json.data.found, true);
    assert.deepEqual(second.json.data.selectedOdds, selectedOdds);
    assert.equal(calls, 2);
  } finally {
    await server.close();
  }
});

test('/scraper/odds/match risponde found=false dopo timeout primario senza fallback e non cachea', async () => {
  await withProviderEnv({
    ODDS_PROVIDER_MATCH_TIMEOUT_MS: '25',
    ODDS_MATCH_ROUTE_TIMEOUT_MS: '1000',
  }, async () => {
    const snapshots = [];
    const calls = { count: 0 };
    const provider = createRouteProvider('odds_api', {
      calls,
      firstNeverResolves: true,
      matchesAfterFirst: [buildOddsApiMatch()],
    });
    const coordinator = new OddsProviderCoordinator(provider, null);
    const server = await startRouter({
      coordinator,
      snapshots,
      bundleOverrides: {
        primaryProviderName: 'odds_api',
        fallbackProviderName: null,
      },
    });
    const body = {
      matchId: 'understat_match_timeout_no_fallback',
      competition: 'Serie A',
      homeTeam: 'Inter',
      awayTeam: 'Milan',
      commenceTime: '2026-04-25T18:45:00.000Z',
    };

    try {
      const first = await postMatchOdds(server.baseUrl, body);
      const second = await postMatchOdds(server.baseUrl, body);

      assert.equal(first.status, 200);
      assert.equal(first.json.success, true);
      assert.equal(first.json.data.found, false);
      assert.match(first.json.data.warnings.join(' '), /Provider odds_api timeout after 25ms/i);
      assert.equal(first.json.data.primaryProvider, 'odds_api');
      assert.equal(first.json.data.fallbackProvider, null);
      assert.equal(second.status, 200);
      assert.equal(second.json.data.found, true);
      assert.equal(second.json.data.source, 'odds_api');
      assert.equal(calls.count, 2);
      assert.equal(snapshots.length, 1);
    } finally {
      await server.close();
    }
  });
});

test('/scraper/odds/debug-config espone configurazione runtime senza segreti', async () => {
  await withProviderEnv({
    ODDS_API_KEY: 'super-secret-key',
    ODDS_PRIMARY_PROVIDER: 'odds_api',
    ODDS_PROVIDER_MATCH_TIMEOUT_MS: '45000',
    ODDS_EVENT_TIMEOUT_MS: '60000',
  }, async () => {
    const snapshots = [];
    const coordinator = { async getOddsForFixtures() { return { matches: [] }; } };
    const server = await startRouter({
      coordinator,
      snapshots,
      bundleOverrides: {
        primaryProviderName: 'odds_api',
        fallbackProviderName: null,
        apiKey: 'super-secret-key',
      },
    });

    try {
      const { status, json } = await getJson(server.baseUrl, '/scraper/odds/debug-config');
      const serialized = JSON.stringify(json);

      assert.equal(status, 200);
      assert.equal(json.success, true);
      assert.equal(json.data.hasOddsApiKey, true);
      assert.equal(json.data.ODDS_PRIMARY_PROVIDER, 'odds_api');
      assert.equal(json.data.primaryProvider, 'odds_api');
      assert.equal(json.data.fallbackProvider, null);
      assert.equal(json.data.ODDS_PROVIDER_MATCH_TIMEOUT_MS, 45000);
      assert.equal(json.data.ODDS_EVENT_TIMEOUT_MS, 60000);
      assert.equal(serialized.includes('super-secret-key'), false);
      assert.equal(Object.prototype.hasOwnProperty.call(json.data, 'ODDS_API_KEY'), false);
      assert.equal(Object.prototype.hasOwnProperty.call(json.data, 'THE_ODDS_API_KEY'), false);
    } finally {
      await server.close();
    }
  });
});

test('/scraper/odds/match ritorna errore chiaro se ODDS_API_KEY manca con Odds API primario', async () => {
  const snapshots = [];
  let called = false;
  const coordinator = {
    async getOddsForFixtures() {
      called = true;
      return { matches: [] };
    },
  };

  const server = await startRouter({
    coordinator,
    snapshots,
    bundleOverrides: {
      apiKey: '',
      primaryProviderName: 'odds_api',
      fallbackProviderName: null,
    },
  });
  try {
    const { status, json } = await postMatchOdds(server.baseUrl, {
      matchId: 'understat_match_no_key',
      competition: 'Serie A',
      homeTeam: 'Inter',
      awayTeam: 'Milan',
      commenceTime: '2026-04-25T18:45:00.000Z',
    });

    assert.equal(status, 503);
    assert.equal(json.success, false);
    assert.match(json.error, /ODDS_API_KEY non configurata/i);
    assert.equal(json.data.found, false);
    assert.equal(json.data.source, 'odds_api');
    assert.equal(json.data.primaryProvider, 'odds_api');
    assert.equal(json.data.fallbackProvider, null);
    assert.equal(json.data.selectedProvider, null);
    assert.ok(json.data.timeoutMs >= 45000);
    assert.equal(json.data.providerHealth.odds_api.status, 'disabled');
    assert.match(json.data.warnings.join(' '), /ODDS_API_KEY non configurata/i);
    assert.equal(called, false);
    assert.equal(snapshots.length, 0);
  } finally {
    await server.close();
  }
});
