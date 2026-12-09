const test = require('node:test');
const assert = require('node:assert/strict');
const { buildBacktestReport } = require('../dist/services/BacktestReportService.js');

const sampleResult = {
  kind: 'classic',
  competition: 'Serie A',
  season: '2025-26',
  usedSyntheticOddsOnly: false,
  detailedBets: [
    {
      matchId: 'm1',
      matchDate: '2026-01-10T19:45:00.000Z',
      competition: 'Serie A',
      season: '2025-26',
      marketName: 'Esito - 1',
      marketCategory: 'goal_1x2',
      selection: 'homeWin',
      odds: 2.1,
      impliedProbability: 1 / 2.1,
      ourProbability: 0.56,
      expectedValue: 0.08,
      edge: 0.0838,
      edgeNoVig: 0.09,
      confidence: 'HIGH',
      stake: 20,
      profit: 22,
      outcome: 'WON',
      won: true,
      isSynthetic: false,
      oddsSource: 'eurobet_scraper',
      snapshotSource: 'eurobet_scraper_bulk',
      oddsCapturedAt: '2026-01-10T18:00:00.000Z',
    },
    {
      matchId: 'm2',
      matchDate: '2026-01-12T19:45:00.000Z',
      competition: 'Serie A',
      season: '2025-26',
      marketName: 'Tiri Tot Over 25.5',
      marketCategory: 'shots',
      selection: 'shots_total_over_25.5',
      odds: 1.9,
      impliedProbability: 1 / 1.9,
      ourProbability: 0.6,
      expectedValue: 0.04,
      edge: 0.0737,
      edgeNoVig: 0.08,
      confidence: 'MEDIUM',
      stake: 10,
      profit: -10,
      outcome: 'LOST',
      won: false,
      isSynthetic: false,
      oddsSource: 'fallback',
      snapshotSource: 'the_odds_api_bulk_fallback_bookmaker',
      oddsCapturedAt: '2026-01-12T18:30:00.000Z',
    },
    {
      matchId: 'm3',
      matchDate: '2026-01-20T19:45:00.000Z',
      competition: 'Serie A',
      season: '2025-26',
      marketName: 'Over 2.5',
      marketCategory: 'goal_ou',
      selection: 'over25',
      odds: 2.5,
      impliedProbability: 1 / 2.5,
      ourProbability: 0.51,
      expectedValue: 0.275,
      edge: 0.11,
      edgeNoVig: 0.12,
      confidence: 'HIGH',
      stake: 15,
      profit: 22.5,
      outcome: 'WON',
      won: true,
      isSynthetic: true,
      oddsSource: 'synthetic',
      snapshotSource: 'model_estimated',
      oddsCapturedAt: null,
    },
  ],
};

test('buildBacktestReport aggrega metriche, segmenti e bucket', () => {
  const report = buildBacktestReport(sampleResult, {});

  assert.equal(report.run.kind, 'classic');
  assert.equal(report.dataset.legacyData, false);
  assert.equal(report.summary.totalBets, 3);
  assert.equal(report.summary.totalStaked, 45);
  assert.equal(report.summary.netProfit, 34.5);
  assert.equal(report.summary.hitRatePct, 66.67);
  assert.equal(report.summary.yieldPct, 76.67);
  assert.equal(report.summary.roiPct, 3.45);
  assert.equal(report.segments.bySource.length, 3);
  assert.equal(report.segments.byMarket.length, 3);
  assert.equal(report.calibration.probabilityBuckets.length >= 2, true);
  assert.equal(report.clv.available, false);
});

test('buildBacktestReport applica i filtri per market, source e data', () => {
  const report = buildBacktestReport(sampleResult, {
    market: 'shots',
    source: 'fallback',
    dateFrom: '2026-01-11T00:00:00.000Z',
    dateTo: '2026-01-15T23:59:59.000Z',
  });

  assert.equal(report.dataset.filteredBets, 1);
  assert.equal(report.summary.totalBets, 1);
  assert.equal(report.summary.netProfit, -10);
  assert.equal(report.segments.bySource[0].key, 'fallback');
  assert.equal(report.segments.byMarket[0].key, 'shots');
});

test('buildBacktestReport mantiene il filtro per marketName oltre al marketCategory', () => {
  const report = buildBacktestReport(sampleResult, {
    market: 'over 2.5',
  });

  assert.equal(report.dataset.filteredBets, 1);
  assert.equal(report.summary.totalBets, 1);
  assert.equal(report.summary.netProfit, 22.5);
  assert.equal(report.segments.byMarket[0].key, 'goal_ou');
});

test('buildBacktestReport conta i record invalidi senza scartarli dal report', () => {
  const report = buildBacktestReport({
    kind: 'classic',
    competition: 'Serie A',
    season: '2025-26',
    usedSyntheticOddsOnly: false,
    detailedBets: [
      {
        matchId: '',
        predictionId: 'pred-1',
        matchDate: 'not-a-date',
        competition: 'Serie A',
        season: '2025-26',
        marketName: 'Over 2.5',
        marketCategory: 'goal_ou',
        selection: 'over25',
        odds: 'bad-odds',
        impliedProbability: 0.5,
        ourProbability: 'bad-probability',
        expectedValue: 0.1,
        edge: 0.04,
        edgeNoVig: 0.04,
        confidence: 'LOW',
        stake: 10,
        profit: -10,
        outcome: 'LOST',
        won: false,
        isSynthetic: false,
        oddsSource: 'fallback',
      },
      {
        matchId: 'm-valid',
        predictionId: '',
        matchDate: '2026-02-12T19:45:00.000Z',
        competition: 'Serie A',
        season: '2025-26',
        marketName: 'Esito - 1',
        marketCategory: 'goal_1x2',
        selection: 'homeWin',
        odds: 2,
        impliedProbability: 0.5,
        ourProbability: 0.52,
        expectedValue: 0.04,
        edge: 0.02,
        edgeNoVig: 0.02,
        confidence: 'MEDIUM',
        stake: 12,
        profit: 12,
        outcome: 'WON',
        won: true,
        isSynthetic: false,
        oddsSource: 'eurobet_scraper',
      },
    ],
  });

  assert.equal(report.summary.totalBets, 2);
  assert.equal(report.dataset.quality.invalidMatchDates, 1);
  assert.equal(report.dataset.quality.invalidProbabilities, 1);
  assert.equal(report.dataset.quality.invalidOdds, 1);
  assert.equal(report.dataset.quality.missingMatchIds, 1);
  assert.equal(report.dataset.quality.missingPredictionIds, 1);
});

test('buildBacktestReport segnala run legacy senza detailed bets', () => {
  const report = buildBacktestReport({
    kind: 'classic',
    competition: 'Serie A',
    season: '2024-25',
    betsPlaced: 40,
    totalStaked: 120,
    totalReturn: 132,
    netProfit: 12,
    averageEV: 4.2,
    averageOdds: 1.98,
    winRate: 52.5,
    brierScore: 0.2012,
    logLoss: 0.6554,
  });

  assert.equal(report.dataset.legacyData, true);
  assert.equal(report.summary.totalBets, 40);
  assert.equal(report.alerts[0].type, 'legacy_data');
});

test('buildBacktestReport mantiene odds_api distinta da fallback e synthetic', () => {
  const report = buildBacktestReport({
    ...sampleResult,
    detailedBets: [
      { ...sampleResult.detailedBets[0], oddsSource: 'odds_api' },
      { ...sampleResult.detailedBets[1], oddsSource: 'fallback' },
      sampleResult.detailedBets[2],
    ],
  }, {});

  assert.deepEqual(report.dataset.availableSources, ['fallback', 'odds_api', 'synthetic']);
  assert.equal(buildBacktestReport({ ...sampleResult, detailedBets: [{ ...sampleResult.detailedBets[0], oddsSource: 'odds_api' }] }, { source: 'odds_api' }).summary.totalBets, 1);
});

test('buildBacktestReport non conta come Eurobet gli snapshot bulk con etichetta Eurobet errata', () => {
  const report = buildBacktestReport({
    ...sampleResult,
    detailedBets: [
      { ...sampleResult.detailedBets[0], oddsSource: 'the_odds_api_bulk_eurobet' },
      { ...sampleResult.detailedBets[1], oddsSource: 'eurobet_scraper_bulk' },
    ],
  }, {});

  assert.deepEqual(report.dataset.availableSources, ['eurobet_scraper', 'odds_api_unattributed']);
});

test('buildBacktestReport conta odds_api con bookmaker nominato come quota reale', () => {
  const report = buildBacktestReport({
    ...sampleResult,
    detailedBets: [{
      ...sampleResult.detailedBets[0],
      oddsSource: 'odds_api',
      snapshotSource: 'odds_api',
      isRealEurobetOdds: false,
      isRealBookmakerOdds: true,
      isSynthetic: false,
    }],
  }, {});

  assert.equal(report.oddsReliability.betsWithRealEurobetOdds, 1);
  assert.equal(report.oddsReliability.betsWithSyntheticOdds, 0);
});

test('buildBacktestReport calcola CLV aggregato e segmentato quando disponibile', () => {
  const resultWithClv = {
    kind: 'classic',
    competition: 'Serie A',
    season: '2025-26',
    usedSyntheticOddsOnly: false,
    detailedBets: [
      {
        ...sampleResult.detailedBets[0],
        clv: 0.05,
        closingOdds: 2.0,
        closingOddsCapturedAt: '2026-01-10T19:30:00.000Z',
        clvMissingReason: null,
      },
      {
        ...sampleResult.detailedBets[1],
        competition: 'Premier League',
        clv: -0.02,
        closingOdds: 1.94,
        closingOddsCapturedAt: '2026-01-12T19:30:00.000Z',
        clvMissingReason: null,
      },
      {
        ...sampleResult.detailedBets[2],
        clv: null,
        closingOdds: null,
        clvMissingReason: 'missing_closing_odds',
      },
    ],
  };

  const report = buildBacktestReport(resultWithClv);

  assert.equal(report.clv.available, true);
  assert.equal(report.clv.betsWithClv, 2);
  assert.equal(report.clv.missingClosingOddsCount, 1);
  assert.equal(report.clv.averageClv, 0.015);
  assert.equal(report.clv.positiveClvRate, 50);
  assert.equal(report.clv.byMarket.some((row) => row.key === 'goal_1x2'), true);
  assert.equal(report.clv.byCompetition.some((row) => row.key === 'Premier League'), true);
});

test('buildBacktestReport does not fabricate CLV when closing odds are missing', () => {
  const report = buildBacktestReport(sampleResult);

  assert.equal(report.clv.available, false);
  assert.equal(report.clv.averageClv, null);
  assert.equal(report.clv.positiveClvRate, null);
  assert.equal(report.clv.betsWithClv, 0);
  assert.equal(report.clv.missingClosingOddsCount, sampleResult.detailedBets.length);
});

test('buildBacktestReport espone diagnostica separata per over e under cartellini', () => {
  const report = buildBacktestReport({
    ...sampleResult,
    roiYellowCardsOver: 4.2,
    roiYellowCardsUnder: -7.5,
    clvYellowCardsOver: 0.018,
    clvYellowCardsUnder: -0.011,
    averageLineErrorYellowCardsUnder: 0.5,
    missSeverityBreakdown: { NONE: 2, LOW: 1, MEDIUM: 0, HIGH: 1 },
    underCardsCloseToLineCount: 1,
    underCardsFragilePickedCount: 2,
  });

  assert.equal(report.cardsDiagnostics.roiYellowCardsOver, 4.2);
  assert.equal(report.cardsDiagnostics.roiYellowCardsUnder, -7.5);
  assert.equal(report.cardsDiagnostics.clvYellowCardsUnder, -0.011);
  assert.equal(report.cardsDiagnostics.averageLineErrorYellowCardsUnder, 0.5);
  assert.equal(report.cardsDiagnostics.missSeverityBreakdown.LOW, 1);
  assert.equal(report.cardsDiagnostics.underCardsCloseToLineCount, 1);
  assert.equal(report.cardsDiagnostics.underCardsFragilePickedCount, 2);
});

test('buildBacktestReport espone diagnostica calibrazione e blending walk-forward', () => {
  const report = buildBacktestReport({
    ...sampleResult,
    calibrationDiagnostics: {
      global: { averageGap: -0.04, sampleSize: 80, reliability: 0.7 },
      byMarket: {
        yellow_cards_under: { averageGap: -0.08, sampleSize: 24, reliability: 0.52 },
      },
    },
    blendedVsRawComparison: {
      betsWithBlending: 3,
      averageModelProbability: 0.61,
      averageBlendedProbability: 0.57,
      averageDelta: -0.04,
      byMarket: {
        goal_ou: {
          bets: 1,
          averageModelProbability: 0.62,
          averageBlendedProbability: 0.59,
          averageDelta: -0.03,
        },
      },
    },
    categoryOverfittingRisk: {
      yellow_cards_under: 'HIGH',
      goal_ou: 'LOW',
    },
  });

  assert.equal(report.calibrationDiagnostics.byMarket.yellow_cards_under.averageGap, -0.08);
  assert.equal(report.blendedVsRawComparison.betsWithBlending, 3);
  assert.equal(report.categoryOverfittingRisk.yellow_cards_under, 'HIGH');
});
