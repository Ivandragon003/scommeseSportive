import { DatabaseService } from '../db/DatabaseService';
import { OddsApiService, OddsMatch } from '../services/OddsApiService';
import { getConfiguredOddsApiKey } from '../services/odds-provider/providerRuntimeConfig';
import { normalizeTeamForOdds, scoreFixtureCandidate } from '../services/odds-provider/oddsProviderUtils';
import { researchProviderTeamNames, verifiedBookmakerNames } from './ResearchFixtureOdds';
import { baselineManifest, buildForecastInput, ForecastInput, ResearchMatch, TOP5_COMPETITIONS } from './ForecastCore';
import { HybridArtifact, predictHybrid, validateArtifact } from './CatBoostModel';
import { CalibrationSample, explainResearchDecision, ResearchQuote } from './ResearchEvaluation';
import { GoalSettlement, normalizeScoreMatrix, scoreMatrixMarkets, settleGoalQuote } from './GoalSettlement';
import { isChallengerTeamMarketPolicy, challengerAllowedMarkets, usesChallengerTeamMarkets } from './ChallengerMarketCoverage';
import { appQuoteSettlementSupported } from './AppRecommendationQuotes';
import { appQuoteMissingStatisticFields, assessStoredAppQuote } from './ResearchSettlementQuotes';
import { CoherentCalibrationMode, CoherentCalibrationProfile, COHERENT_PROBABILITY_PROTOCOL, applyCoherentProbabilityPipeline, coherentProbabilityPipelineHash } from './CoherentProbabilityPipeline';
import { researchHash } from './ResearchStore';
import { buildProbabilityConfiguration } from './ProbabilityConfiguration';
import { buildJointHeadProbabilityConfiguration } from './JointHeadConfiguration';
import { jointHeadMarkets, restoreJointHeadSpread } from './JointHeadProbability';
import { PreparedT15Job, quoteFreshnessReason, safeOddsFailureCode, T15Decision, T15Job, T15Scheduler, T15TickSummary } from './T15Scheduler';
import { reconcileResearchMonitoring } from './ResearchMonitoring';
import { rollbackUnhealthyChampion } from './ResearchLifecycle';
import { randomUUID } from 'node:crypto';
import { ResearchWorkerCoordinator, WorkerLease, WORKER_RENEWAL_MS } from './ResearchWorkerCoordinator';
import { buildFrozenProspectiveObservations, FrozenProspectiveObservation } from './ResearchProspectiveEvidence';
import { CHALLENGER_FEATURE_SCHEMA_VERSION, withChallengerFeatures, ChallengerFeatureBlock } from './ChallengerFeatures';
import type { ChallengerExecutionDeployment } from './ResearchRecommendationPolicy';
import { CHALLENGER_DATA_QUALITY_POLICY_HASH, challengerDataQualityReason, filterChallengerHistory,
  getChallengerDataQualityEvidence, hasCleanChallengerBaseline, ChallengerDataQualityTag } from './ChallengerDataQuality';

/** Explicit transport codes only: never inspect or log messages containing private URLs. */
export function previewInterruptedReadCode(error: unknown): 'UND_ERR_SOCKET' | 'ECONNRESET' | 'EPIPE' | null {
  const visited = new Set<unknown>();
  let current = error;
  for (let depth = 0; depth < 6 && current && typeof current === 'object' && !visited.has(current); depth++) {
    visited.add(current);
    const failure = current as { code?: unknown; cause?: unknown };
    if (failure.code === 'UND_ERR_SOCKET' || failure.code === 'ECONNRESET' || failure.code === 'EPIPE') return failure.code;
    if (typeof failure.code === 'string' && failure.code.startsWith('SQLITE_')) return null;
    current = failure.cause;
  }
  return null;
}

type RuntimeDb = Pick<DatabaseService, 'research' | 'getUpcomingMatches' | 'getMatchById' | 'getMatches'
  | 'updateMatchKickoff' | 'saveSchedulerRun'> & Partial<Pick<DatabaseService, 'researchMonitoring' | 'listRecentSchedulerRuns' | 'listRecentSchedulerRunsByName' | 'oddsRequests' | 'challengerAdoption'>>;
type OddsFeed = Pick<OddsApiService, 'getOdds'> & Partial<Pick<OddsApiService, 'getQuotaStatus'>>;
type LiveResearchQuote = ResearchQuote & { updatedAt: string };
type RuntimeModelContext = { championC: any; latestCandidate: any; candidateC: any; cacheable: boolean;
  benchmarks?: { A: any; C: any } };

export function researchMatchFromRow(row: Record<string, any>): ResearchMatch {
  const result: any = { matchId: row.match_id, homeTeamId: row.home_team_id, awayTeamId: row.away_team_id,
    date: row.date, competition: row.competition, season: row.season };
  for (const [field, column] of Object.entries({ homeGoals: 'home_goals', awayGoals: 'away_goals', homeXG: 'home_xg', awayXG: 'away_xg',
    homeTotalShots: 'home_shots', awayTotalShots: 'away_shots', homeShotsOnTarget: 'home_shots_on_target', awayShotsOnTarget: 'away_shots_on_target',
    homeYellowCards: 'home_yellow_cards', awayYellowCards: 'away_yellow_cards', homeRedCards: 'home_red_cards', awayRedCards: 'away_red_cards',
    homeFouls: 'home_fouls', awayFouls: 'away_fouls' })) result[field] = row[column] ?? null;
  return result;
}

/** Preserve provider update times. A successful HTTP fetch does not make an old price fresh. */
export function researchQuotesFromEvent(event: OddsMatch, capturedAt: string, options: { allSheets?: boolean } = {}): LiveResearchQuote[] {
  const preferred = [...event.bookmakers].sort((a, b) => {
    const priority = (key: string) => /eurobet/i.test(key) ? 0 : /(?:_it$|ital)/i.test(key) ? 1 : 2;
    return priority(a.bookmakerKey) - priority(b.bookmakerKey) || a.bookmakerKey.localeCompare(b.bookmakerKey);
  });
  const groups = new Map<string, { quotes: LiveResearchQuote[]; fresh: boolean; complete: boolean }>();
  const allSheets: LiveResearchQuote[] = [];
  for (const bookmaker of preferred) for (const market of bookmaker.markets) {
    const quotes: LiveResearchQuote[] = [];
    for (const outcome of market.outcomes) {
      const base = { odds: outcome.price, bookmaker: bookmaker.bookmakerName, source: event.provider ?? 'odds_api',
        capturedAt: event.capturedAt ?? capturedAt,
        updatedAt: market.updatedAt ?? bookmaker.updatedAt ?? '', priceType: 't15' as const };
      if (market.marketKey === 'h2h') {
        const side = outcome.name === event.homeTeam ? 'home' : outcome.name === event.awayTeam ? 'away'
          : outcome.name.toLowerCase() === 'draw' ? 'draw' : null;
        if (side) quotes.push({ ...base, selection: side === 'home' ? 'homeWin' : side === 'away' ? 'awayWin' : 'draw', market: '1x2', side });
      } else if (market.marketKey === 'totals' && ['Over', 'Under'].includes(outcome.name) && Number.isFinite(outcome.point)) {
        const side = outcome.name.toLowerCase() as 'over' | 'under';
        quotes.push({ ...base, selection: `${side}${String(outcome.point).replace('.', '')}`, market: 'totals', side, line: outcome.point });
      } else if (market.marketKey === 'spreads' && Number.isFinite(outcome.point)) {
        const side = outcome.name === event.homeTeam ? 'home' : outcome.name === event.awayTeam ? 'away' : null;
        if (side) quotes.push({ ...base, selection: `ahcp_${side === 'away' ? 'away_' : ''}${outcome.point}`, market: 'asian_handicap', side, line: outcome.point });
      }
    }
    // A market's mutually exclusive outcomes come from one actual price sheet.
    const priceSheets = new Map<string, LiveResearchQuote[]>();
    for (const quote of quotes) {
      const group = `${quote.market}:${quote.market === 'asian_handicap' && quote.side === 'away' ? -quote.line! : quote.line ?? ''}`;
      const sheet = priceSheets.get(group) ?? []; sheet.push(quote); priceSheets.set(group, sheet);
    }
    for (const [group, sheet] of priceSheets) {
      if (options.allSheets) allSheets.push(...sheet);
      const fresh = sheet.every((quote) => !quoteFreshnessReason(quote, Date.parse(capturedAt)));
      const complete = sheet.length === (sheet[0].market === '1x2' ? 3 : 2);
      const existing = groups.get(group);
      if (!existing || (fresh && !existing.fresh) || (fresh === existing.fresh && complete && !existing.complete)) {
        groups.set(group, { quotes: sheet, fresh, complete });
      }
    }
  }
  return options.allSheets ? allSheets : [...groups.values()].flatMap((sheet) => sheet.quotes);
}

// Verified Understat/provider names from cached responses.
// Keep these aliases local: the app's quote matching and prediction engine remain unchanged.
const researchTeamAliases = new Map([
  ['Atalanta', 'Atalanta BC'],
  ['Parma Calcio 1913', 'Parma'],
  ['Borussia M.Gladbach', 'Borussia Monchengladbach'],
  ['Paderborn', 'SC Paderborn'],
  ['Ipswich', 'Ipswich Town'],
  ['Schalke 04', 'FC Schalke 04'],
  ['RasenBallsport Leipzig', 'RB Leipzig'],
  ...verifiedBookmakerNames.entries(),
].flatMap(group => group.map(name => [normalizeTeamForOdds(name), normalizeTeamForOdds(group[0])] as const)));
const researchTeamForOdds = (name: string): string => researchTeamAliases.get(normalizeTeamForOdds(name)) ?? name;

export function matchingResearchEvent(row: Record<string, any>, events: OddsMatch[]): OddsMatch | null {
  const homeTeam = researchTeamForOdds(row.home_team_name), awayTeam = researchTeamForOdds(row.away_team_name);
  const ranked = events.map((event) => ({ event, evidence: scoreFixtureCandidate({ ...event,
    homeTeam: researchTeamForOdds(event.homeTeam), awayTeam: researchTeamForOdds(event.awayTeam) }, homeTeam, awayTeam, row.date) }))
    .filter(({ evidence }) => evidence.straightTeamScore >= 1.8 && !evidence.warnings.includes('home_away_inverted_candidate') && evidence.score > 0)
    .sort((a, b) => b.evidence.score - a.evidence.score);
  if (!ranked.length || (ranked[1] && ranked[0].evidence.score - ranked[1].evidence.score < .15)) return null;
  return ranked[0].event;
}

export function researchBookmakerProbabilities(quotes: ResearchQuote[]): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  for (const quote of quotes) {
    const line = quote.market === 'asian_handicap' && quote.side === 'away' ? -quote.line! : quote.line;
    const companions = quotes.filter((other) => other.bookmaker === quote.bookmaker && other.market === quote.market
      && other.capturedAt === quote.capturedAt && (other.market === 'asian_handicap' && other.side === 'away' ? -other.line! : other.line) === line);
    const complete = quote.market === '1x2' ? companions.length === 3 : companions.length === 2;
    output[quote.selection] = { bookmaker: quote.bookmaker, source: quote.source, raw: 1 / quote.odds,
      noVig: complete ? (1 / quote.odds) / companions.reduce((sum, companion) => sum + 1 / companion.odds, 0) : null };
  }
  return output;
}

type UnresolvedResearchSettlement =
  | { reason: 'match_not_found' | 'quote_missing' | 'quote_unsupported' | 'settlement_rule_unresolved'; missingFields?: never }
  | { reason: 'final_score_missing_or_invalid' | 'match_statistics_missing_or_invalid'; missingFields: string[] };
type ResearchSettlementAssessment = UnresolvedResearchSettlement
  | { outcome: GoalSettlement & { returnMultiplier: number }; homeGoals: number; awayGoals: number; appExecution: boolean };
type ResearchSettlementReadDb = { research: Pick<RuntimeDb['research'], 'listPendingSettlementBets'>; getMatchById: RuntimeDb['getMatchById'] };
type ResearchSettlementDetailMetadata = { betId: string; matchId: string; family: string; market: string | null;
  selection: string | null; kickoffAt: string | null; matchLabel: string | null };
export type ResearchPendingSettlementDetail = ResearchSettlementDetailMetadata
  & (UnresolvedResearchSettlement | { reason: 'ready_for_settlement'; missingFields?: never });

const observedSettlementGoals = (value: unknown): number | null => {
  if ((typeof value !== 'number' && typeof value !== 'string') || (typeof value === 'string' && !value.trim())) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
};

function assessResearchSettlement(bet: Record<string, any>, match: Record<string, any> | null): ResearchSettlementAssessment {
  if (!match) return { reason: 'match_not_found' };
  const homeGoals = observedSettlementGoals(match.home_goals), awayGoals = observedSettlementGoals(match.away_goals);
  if (homeGoals === null || awayGoals === null) {
    const missingFields = [];
    if (homeGoals === null) missingFields.push('home_goals');
    if (awayGoals === null) missingFields.push('away_goals');
    return { reason: 'final_score_missing_or_invalid', missingFields };
  }
  const quote = bet.snapshot?.quote;
  if (!quote) return { reason: 'quote_missing' };
  const appExecution = (!!bet.executionDecisionId || bet.snapshot?.decisionMode === 'MANUAL')
    && (bet.family === 'A' || bet.family === 'C' && (isChallengerTeamMarketPolicy(bet.snapshot?.marketPolicyVersion)
      || isChallengerTeamMarketPolicy(bet.snapshot?.probabilityConfiguration?.marketPolicyVersion)
      || isChallengerTeamMarketPolicy(quote.marketPolicyVersion)));
  const outcome = appExecution ? assessStoredAppQuote(quote, { ...match, home_goals: homeGoals, away_goals: awayGoals })
    : settleGoalQuote(quote, homeGoals, awayGoals);
  const multiplier = outcome.returnMultiplier;
  if (multiplier !== null) return { outcome: { ...outcome, returnMultiplier: multiplier }, homeGoals, awayGoals, appExecution };
  if (!appExecution || !appQuoteSettlementSupported(quote)) return { reason: 'quote_unsupported' };
  const missingFields = appQuoteMissingStatisticFields(quote, match);
  return missingFields.length ? { reason: 'match_statistics_missing_or_invalid', missingFields } : { reason: 'settlement_rule_unresolved' };
}

/** Only reads frozen pending bets and already-stored fixture evidence. Never schedules or settles. */
export async function inspectPendingResearchSettlements(db: ResearchSettlementReadDb): Promise<{
  checked: number; ready: number; unresolved: number; pendingDetails: ResearchPendingSettlementDetail[];
}> {
  const bets = await db.research.listPendingSettlementBets();
  const pendingDetails: ResearchPendingSettlementDetail[] = [];
  const matches = new Map<string, Record<string, any> | null>();
  let ready = 0;
  for (const bet of bets) {
    if (!matches.has(bet.matchId)) matches.set(bet.matchId, await db.getMatchById(bet.matchId));
    const match = matches.get(bet.matchId) ?? null, assessment = assessResearchSettlement(bet, match);
    const quote = bet.snapshot?.quote;
    const safeText = (value: unknown): string | null => typeof value === 'string' && value.trim() ? value : null;
    const home = safeText(match?.home_team_name), away = safeText(match?.away_team_name);
    const metadata = { betId: bet.id, matchId: bet.matchId, family: bet.family,
      market: safeText(quote?.market), selection: safeText(quote?.selection) ?? safeText(bet.selection),
      kickoffAt: safeText(match?.date) ?? safeText(bet.snapshot?.kickoffAt),
      matchLabel: home && away ? home + ' - ' + away : safeText(bet.snapshot?.matchLabel) };
    if ('reason' in assessment) pendingDetails.push({ ...metadata, ...assessment });
    else { ready++; pendingDetails.push({ ...metadata, reason: 'ready_for_settlement' }); }
  }
  return { checked: bets.length, ready, unresolved: bets.length - ready, pendingDetails };
}

/** This performs no registration; completed results settle only existing research bets. */
export async function settleResearchBets(db: RuntimeDb): Promise<{ checked: number; settled: number; unresolved: number }> {
  const bets = await db.research.listBets({ status: 'PENDING' });
  const summary = { checked: bets.length, settled: 0, unresolved: 0 };
  for (const bet of bets) {
    const match = await db.getMatchById(bet.matchId);
    const assessment = assessResearchSettlement(bet, match);
    if ('reason' in assessment) { summary.unresolved++; continue; }
    const { outcome, homeGoals, awayGoals, appExecution } = assessment;
    const quote = bet.snapshot?.quote;
    let resultObservation: any = null;
    try { const observed = JSON.parse(match.raw_json || '{}').resultObservation;
      if (['football_data_csv','official_club_report','football_data_org'].includes(observed?.source)) resultObservation = observed;
    } catch { /* Older fixtures may not contain a result provenance wrapper. */ }
    const result = await db.research.settleBet(bet.id, outcome.returnMultiplier, { matchId: bet.matchId,
      homeGoals, awayGoals, source: resultObservation?.source || match.source,
      ...(resultObservation ? {resultSourceUrl:resultObservation.sourceUrl,resultObservedAt:resultObservation.observedAt} : {}),
      resultKickoffAt: match.date, status: outcome.status,
      ...(appExecution && ['cards_total', 'yellow_cards', 'shots', 'shots_on_target'].includes(quote?.market)
        ? { market: quote.market, selection: quote.selection, statistics: Object.fromEntries([
          'home_shots', 'away_shots', 'home_shots_on_target', 'away_shots_on_target',
          'home_yellow_cards', 'away_yellow_cards', 'home_red_cards', 'away_red_cards',
        ].filter((field) => match[field] !== undefined).map((field) => [field, match[field]])) } : {}) });
    if (result.settled) summary.settled++;
  }
  return summary;
}

/** Final decision marginals must describe the exact joint distribution used for EV. */
function coherentMatrixProbabilities(matrix: number[][], probabilities: Record<string, number>): boolean {
  try {
    const normalized = normalizeScoreMatrix(matrix);
    const mass = matrix.flat().reduce((sum, value) => sum + value, 0);
    if (Math.abs(mass - 1) > 1e-8) return false;
    return Object.entries(scoreMatrixMarkets(normalized)).every(([key, value]) =>
      Number.isFinite(probabilities[key]) && Math.abs(probabilities[key] - value) <= 1e-8);
  } catch { return false; }
}

export class ResearchRuntime {
  readonly scheduler: T15Scheduler;
  private readonly clock: () => Date;
  private readonly odds: OddsFeed;
  private lastFixtureSync = 0;
  private lastSettlement = 0;
  private historyCache: { at: number; rows: ResearchMatch[] } | undefined;
  private readonly competitionRequests = new Map<string, { at: number; value: Promise<{ events: OddsMatch[]; capturedAt: string }> }>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private heartbeatAt = 0;
  private readonly errorRecordedAt = new Map<string, number>();
  private tickRunning = false;
  private lease: WorkerLease | null = null;
  private readonly ownerId: string;
  private readonly coordinator?: ResearchWorkerCoordinator;
  private readonly onTick?: (summary: T15TickSummary) => void;
  private claimedJobs: T15Job[] = [];
  private readonly nightly?: { quoteMaxAgeMs: number; minEv: number; minPrudentialEv: number };
  private readonly candidateVersionC?: string;
  private readonly allowChampionRollback: boolean;
  private readonly collectChallengerForecasts: boolean;
  private readonly paperMode: boolean;
  private deploymentC?: ChallengerExecutionDeployment;
  private collectingCandidates: ReturnType<NonNullable<RuntimeDb['challengerAdoption']>['listCollectingCandidates']> | undefined;
  private readonly pairedForecastMatches = new Set<string>();
  private readonly pairedForecastReports = new Map<string, Record<string, unknown>>();
  private readonly prospectiveSamples = new Map<string, { asOf: string; samples: CalibrationSample[] }>();
  private nightlyCohortId: string | undefined;
  private nightlyModelContext: Promise<RuntimeModelContext> | undefined;
  private readonly state: { enabled: boolean; lastTick: T15TickSummary | null; lastError: string | null;
    targetLeadMinutes: number; toleranceSeconds: number; quoteMaxAgeSeconds: number } = {
      enabled: false, lastTick: null, lastError: null, targetLeadMinutes: 15, toleranceSeconds: 60, quoteMaxAgeSeconds: 300,
    };

  constructor(private readonly db: RuntimeDb, options: { clock?: () => Date; odds?: OddsFeed;
    coordinator?: ResearchWorkerCoordinator; ownerId?: string; onTick?: (summary: T15TickSummary) => void;
    nightly?: { quoteMaxAgeMs: number; minEv: number; minPrudentialEv: number }; candidateVersionC?: string;
    deploymentC?: ChallengerExecutionDeployment; allowChampionRollback?: boolean; collectChallengerForecasts?: boolean; paperMode?: boolean } = {}) {
    this.clock = options.clock ?? (() => new Date());
    this.coordinator = options.coordinator;
    this.ownerId = options.ownerId ?? randomUUID();
    this.onTick = options.onTick;
    this.nightly = options.nightly;
    this.paperMode = options.paperMode === true;
    this.allowChampionRollback = options.allowChampionRollback !== false;
    this.collectChallengerForecasts = options.collectChallengerForecasts !== false;
    if (options.candidateVersionC !== undefined && !/^C-[a-zA-Z0-9._-]{1,128}$/.test(options.candidateVersionC)) {
      throw new Error('Invalid pinned C model version');
    }
    this.candidateVersionC = options.candidateVersionC;
    if (options.deploymentC) this.pinChallengerDeployment(options.deploymentC);
    this.odds = options.odds ?? new OddsApiService(getConfiguredOddsApiKey(options.nightly ? 'default' : 't15'), {
      store: this.db.oddsRequests, operation: options.nightly ? 'nightly' : 't15', priority: 'essential',
      cacheMaxAgeMs: options.nightly?.quoteMaxAgeMs ?? 300_000,
    });
    this.scheduler = new T15Scheduler({ clock: this.clock,
      synchronize: (now) => this.synchronize(now),
      claimDueJobs: async (now) => {
        await this.assertWorkerLease();
        this.claimedJobs = await this.db.research.claimDueJobs(now);
        return this.claimedJobs;
      },
      prepare: (job, now) => this.prepare(job, now),
      commitBatch: async (jobs, now, order) => { await this.assertWorkerLease(); return this.db.research.commitBatch(jobs.map((prepared) => ({ jobId: prepared.job.id,
        leaseToken: prepared.job.leaseToken, inputSnapshot: prepared.inputSnapshot as Record<string, any>,
        decisions: prepared.decisions.map((decision) => ({ ...decision, market: String(decision.market ?? '') })) })), now, order); },
      finishJob: async (job, outcome) => {
        try { await this.db.research.finishJob(job.id, job.leaseToken, outcome); }
        catch (error) {
          // Persisting an official kickoff change deliberately revokes the old
          // lease. Verify that exact transition rather than reporting a spurious
          // failure or changing the newly scheduled job with the old token.
          if (outcome.reason !== 'kickoff_changed' || !/Research job lease lost/.test(String((error as Error)?.message ?? error))) throw error;
          const current = (await this.db.research.listJobs()).find((entry) => entry.id === job.id);
          const changed = current && Date.parse(current.kickoffAt) !== Date.parse(job.kickoffAt);
          const replacedClaim = current?.status === 'CLAIMED' && current.leaseToken !== job.leaseToken;
          if (!changed || (!['PENDING', 'MISSED', 'CANCELLED'].includes(current.status) && !replacedClaim)) throw error;
        }
      },
      recordError: async ({ operation, at }) => {
        // Provider exceptions may contain authenticated request URLs; persist a safe error category.
        this.state.lastError = `t15_${operation}_failed`;
        const lastRecorded = this.errorRecordedAt.get(operation);
        if (lastRecorded !== undefined && Date.parse(at) - lastRecorded < 10 * 60_000) return;
        this.errorRecordedAt.set(operation, Date.parse(at));
        await this.db.saveSchedulerRun({ schedulerName: 'research_t15', trigger: 'remote', startedAt: at,
          endedAt: at, success: false, error: this.state.lastError });
      },
    });
  }

  status() { return { ...this.state }; }

  /** One approved C tuple is held for the entire batch; A's input and engine are untouched. */
  pinChallengerDeployment(deployment: ChallengerExecutionDeployment): void {
    if (!/^C-[a-zA-Z0-9._-]{1,128}$/.test(deployment.modelVersion) || !deployment.baselineVersion?.trim()
      || !['canonical-binary-v1', 'payout-aware-v1', 'c-resolved-engine-ranking-v1'].includes(deployment.selectorPolicy)
      || [deployment.probabilityConfigurationHash, deployment.artifactHash]
        .some((hash) => hash !== null && !/^[a-f0-9]{64}$/i.test(hash))) throw new Error('Invalid pinned C deployment');
    this.deploymentC = Object.freeze({ ...deployment });
    this.nightlyModelContext = undefined;
  }

  private async assertWorkerLease(): Promise<void> {
    if (!this.coordinator) return;
    if (!this.lease) throw new Error('Research worker lease lost');
    await this.coordinator.assertOwned(this.lease);
  }

  async tick(): Promise<T15TickSummary> {
    if (this.tickRunning) return { at: this.clock().toISOString(), busy: true, claimed: 0, completed: 0,
      missed: 0, skipped: 0, retried: 0, errors: 0, allocationOrder: [] };
    this.tickRunning = true;
    let renewal: ReturnType<typeof setInterval> | undefined;
    let renewing = false;
    try {
      if (this.coordinator) {
        this.lease = await this.coordinator.acquire(this.ownerId, this.lease);
        if (!this.lease) return { at: this.clock().toISOString(), busy: true, claimed: 0, completed: 0,
          missed: 0, skipped: 0, retried: 0, errors: 0, allocationOrder: [] };
        const lease = this.lease;
        renewal = setInterval(() => {
          if (renewing) return;
          renewing = true;
          void this.coordinator!.renew(lease).then(async (owned) => {
            if (!owned && this.lease?.token === lease.token) this.lease = null;
            if (owned) await this.db.research.renewJobLeases(this.claimedJobs);
          }).catch(() => { if (this.lease?.token === lease.token) this.lease = null; }).finally(() => { renewing = false; });
        }, WORKER_RENEWAL_MS);
        renewal.unref?.();
      }
      const summary = await this.scheduler.tick();
      this.state.lastTick = summary;
      if (!summary.errors) this.state.lastError = null;
      const now = this.clock().getTime();
      if (now - this.heartbeatAt >= 60_000 || summary.claimed || summary.errors) {
        this.heartbeatAt = now;
        await this.db.saveSchedulerRun({ schedulerName: 'research_t15', trigger: 'remote', startedAt: summary.at,
          endedAt: this.clock().toISOString(), success: summary.errors === 0, summary });
      }
      if (now - this.lastSettlement >= 60_000) {
        this.lastSettlement = now;
        const startedAt = this.clock().toISOString();
        try {
          const settlement = await settleResearchBets(this.db);
          await this.db.saveSchedulerRun({ schedulerName: 'research_settlement', trigger: 'remote', startedAt,
            endedAt: this.clock().toISOString(), success: true, summary: settlement });
        } catch {
          await this.db.saveSchedulerRun({ schedulerName: 'research_settlement', trigger: 'remote', startedAt,
            endedAt: this.clock().toISOString(), success: false, error: 'research_settlement_failed' });
          this.state.lastError = 'research_settlement_failed';
        }
        if (this.db.researchMonitoring && this.db.listRecentSchedulerRuns) {
          await reconcileResearchMonitoring({ research: this.db.research, researchMonitoring: this.db.researchMonitoring,
            listRecentSchedulerRuns: this.db.listRecentSchedulerRuns.bind(this.db),
            listRecentSchedulerRunsByName: this.db.listRecentSchedulerRunsByName?.bind(this.db) }, this.clock(), { schedulerEnabled: true });
        }
      }
      if (this.coordinator && this.lease) await this.coordinator.complete(this.lease, summary, this.state.lastError);
      this.onTick?.(summary);
      return summary;
    } catch (error) {
      this.state.lastError = 'research_runtime_failed';
      if (this.coordinator && this.lease) await this.coordinator.complete(this.lease, this.state.lastTick, this.state.lastError).catch(() => undefined);
      throw error;
    } finally { if (renewal) clearInterval(renewal); this.claimedJobs = []; this.tickRunning = false; }
  }

  async start(): Promise<void> {
    if (this.timer) return;
    await this.db.research.initializePortfolios();
    const baseline = baselineManifest();
    await this.db.research.saveModel({ family: 'A', version: baseline.version, artifact: baseline });
    this.state.enabled = true;
    const run = () => { void this.tick().catch(() => { this.state.lastError = 'research_runtime_failed'; }); };
    this.timer = setInterval(run, 15_000); this.timer.unref?.(); run();
  }

  stop(): void { if (this.timer) clearInterval(this.timer); this.timer = undefined; this.state.enabled = false; }

  /** Drain an in-flight transaction before releasing ownership and closing libSQL. */
  async shutdown(): Promise<void> {
    this.stop();
    while (this.tickRunning) await new Promise((resolve) => setTimeout(resolve, 25));
    if (this.coordinator && this.lease) await this.coordinator.release(this.lease);
    this.lease = null;
  }

  private async synchronize(nowIso: string): Promise<void> {
    const now = Date.parse(nowIso);
    if (now - this.lastFixtureSync < 60_000) return;
    const fixtures = await this.db.getUpcomingMatches({ nowIso, untilIso: new Date(now + 48 * 3600_000).toISOString(), limit: 1000 });
    await this.db.research.syncJobs(fixtures.filter((row) => TOP5_COMPETITIONS.includes(row.competition)).map((row) => ({
      matchId: row.match_id, kickoffAt: row.date,
    })));
    this.lastFixtureSync = now;
  }

  private sharedOdds(competition: string, inferenceOnlyC = false): Promise<{ events: OddsMatch[]; capturedAt: string }> {
    const cacheKey = inferenceOnlyC ? `preview-c:${competition}` : competition;
    const now = this.clock().getTime(); const cached = this.competitionRequests.get(cacheKey);
    if (cached && now - cached.at < (this.nightly?.quoteMaxAgeMs ?? 30_000)) return cached.value;
    const startedAt = this.clock().toISOString();
    const markets = ['h2h', 'totals', 'spreads'];
    const record = async (success: boolean, eventCount?: number, failureCode?: string | null) => {
      if (inferenceOnlyC) return;
      try {
        await this.db.saveSchedulerRun({ schedulerName: 'research_provider', trigger: 'remote', startedAt,
          endedAt: this.clock().toISOString(), success,
          summary: { provider: 'odds_api', competition, markets, regions: ['eu'], eventCount,
            quota: this.odds.getQuotaStatus?.() ?? null },
          ...(success ? {} : { error: failureCode ?? 'research_odds_provider_unavailable' }) });
      } catch {
        // Provider observability cannot replace usable prices with an apparent fetch failure.
      }
    };
    const value: Promise<{ events: OddsMatch[]; capturedAt: string }> = this.odds.getOdds(competition, markets).then(async (events) => {
      const observedTimes = events.map((event) => Date.parse(event.capturedAt ?? '')).filter(Number.isFinite);
      const capturedAt = observedTimes.length ? new Date(Math.min(...observedTimes)).toISOString() : this.clock().toISOString();
      await record(true, events.length);
      return { events, capturedAt };
    }).catch(async (error) => {
      // A transient error is not a reusable price snapshot: the next scheduled
      // retry gets a real recovery attempt instead of the same rejected promise.
      if (this.competitionRequests.get(cacheKey)?.value === value) this.competitionRequests.delete(cacheKey);
      await record(false, undefined, safeOddsFailureCode(error));
      throw error;
    });
    this.competitionRequests.set(cacheKey, { at: now, value });
    return value;
  }

  private async prepare(job: T15Job, _nowIso: string, inferenceOnlyC = false): Promise<PreparedT15Job> {
    const row = await this.db.getMatchById(job.matchId);
    const base = { job, kickoffAt: row?.date ?? job.kickoffAt, quotes: [], inputSnapshot: {}, decisions: [] };
    if (!row) return { ...base, status: 'unknown' };
    if (row.home_goals != null || row.away_goals != null) return { ...base, status: 'finished' };
    if (inferenceOnlyC && !Number.isFinite(Date.parse(row.date))) return { ...base, status: 'unknown' };
    if (inferenceOnlyC && Date.parse(row.date) <= this.clock().getTime()) return { ...base, status: 'started' };
    if (Date.parse(row.date) !== Date.parse(job.kickoffAt)) {
      if (!this.nightly && !inferenceOnlyC) await this.db.research.syncJobs([{ matchId: job.matchId, kickoffAt: row.date }]);
      return { ...base, status: 'upcoming' };
    }
    const feed = await this.sharedOdds(row.competition, inferenceOnlyC);
    const event = matchingResearchEvent(row, feed.events);
    if (!event || !Number.isFinite(Date.parse(event.commenceTime))) return { ...base, status: 'unknown' };
    if (event.completed || event.live) return { ...base, status: 'started' };
    if (Date.parse(event.commenceTime) !== Date.parse(row.date)) {
      if (!inferenceOnlyC) await this.db.updateMatchKickoff(job.matchId, event.commenceTime);
      if (!this.nightly && !inferenceOnlyC) await this.db.research.syncJobs([{ matchId: job.matchId, kickoffAt: event.commenceTime }]);
      return { ...base, kickoffAt: event.commenceTime, status: 'upcoming' };
    }
    if (Date.parse(event.commenceTime) <= this.clock().getTime()) return { ...base, status: 'started' };
    if (!this.historyCache || this.clock().getTime() - this.historyCache.at >= 60_000) {
      this.historyCache = { at: this.clock().getTime(), rows: (await this.db.getMatches()).map(researchMatchFromRow) };
    }
    const snapshotAt = this.clock().toISOString();
    if (inferenceOnlyC && Date.parse(snapshotAt) >= Date.parse(row.date)) return { ...base, status: 'started' };
    const input = buildForecastInput(this.historyCache.rows, researchMatchFromRow(row), snapshotAt);
    const quotes = researchQuotesFromEvent(event, feed.capturedAt).map((quote) => this.nightly
      ? { ...quote, priceType: 'prematch' as const } : quote);
    const allSheetsC = researchQuotesFromEvent(event, feed.capturedAt, { allSheets: true })
      .filter((quote) => !quoteFreshnessReason(quote, Date.parse(snapshotAt)))
      .map((quote) => this.nightly ? { ...quote, priceType: 'prematch' as const } : quote);
    const paperQuotes = this.paperMode && this.nightly ? researchQuotesFromEvent(event, feed.capturedAt, { allSheets: true })
      .map((quote) => ({ ...quote, priceType: 'prematch' as const })) : undefined;
    const context = inferenceOnlyC ? await this.modelsForPreviewC()
      : this.nightly ? await this.modelsForNightlyCohort(input.baselineVersion) : await this.loadModelContext();
    const { championC, latestCandidate, candidateC } = context;
    const decisions: T15Decision[] = [];
    const prospectiveObservations: FrozenProspectiveObservation[] = [];
    let challengerInput: ForecastInput | undefined;
    let challengerDataQuality: Record<string, unknown> | undefined;
    const families: readonly ('A' | 'C')[] = inferenceOnlyC ? ['C'] : ['A', 'C'];
    for (const family of families) {
      const modelVersion = family === 'A' ? input.baselineVersion : candidateC?.version ?? 'C-unavailable';
      const artifact = candidateC?.artifact as HybridArtifact | undefined;
      let familyInput = input;
      let matrix = input.baselineMatrix; let probabilities = input.baselineProbabilities;
      let failure: string | undefined;
      if (family === 'C') {
        if (artifact?.diagnosticOnly === true || artifact?.runtimeCompatible === false) failure = 'diagnostic_model_not_operational';
        else try {
          if (artifact?.dataQualityPolicyHash !== undefined && artifact.dataQualityPolicyHash !== CHALLENGER_DATA_QUALITY_POLICY_HASH) {
            failure = 'challenger_data_quality_policy_mismatch'; throw new Error(failure);
          }
          validateArtifact(artifact);
          if (artifact!.version !== modelVersion) throw new Error('registry_model_version_mismatch');
          if (this.deploymentC?.artifactHash && researchHash(artifact) !== this.deploymentC.artifactHash) throw new Error('deployment_artifact_mismatch');
          if (inferenceOnlyC) {
            const availableAtSnapshot = (value: unknown): boolean => typeof value === 'string'
              && /(?:z|[+-]\d{2}:\d{2})$/i.test(value) && Number.isFinite(Date.parse(value))
              && Date.parse(value) <= Date.parse(snapshotAt);
            if (!availableAtSnapshot(artifact!.createdAt)) {
              failure = 'challenger_artifact_not_available_at_forecast'; throw new Error(failure);
            }
            if (!availableAtSnapshot(candidateC?.createdAt)) {
              failure = 'challenger_registration_not_available_at_forecast'; throw new Error(failure);
            }
          }
          if (artifact!.dataQualityPolicyHash !== undefined) {
            if (challengerDataQualityReason(input.matchId)) {
              failure = 'challenger_target_data_quality_quarantined'; throw new Error(failure);
            }
            familyInput = this.buildCleanChallengerBaseline(input);
            challengerDataQuality = { policyHash: CHALLENGER_DATA_QUALITY_POLICY_HASH, baselineClean: true,
              evidence: getChallengerDataQualityEvidence(this.historyCache.rows, [researchMatchFromRow(row)]) };
            challengerInput = familyInput;
          }
          if (artifact!.featureSchema === CHALLENGER_FEATURE_SCHEMA_VERSION) {
            familyInput = withChallengerFeatures(familyInput, this.historyCache.rows, artifact!.featureBlocks as ChallengerFeatureBlock[]);
            challengerInput = familyInput;
          }
          if (artifact!.dataQualityPolicyHash !== undefined && !hasCleanChallengerBaseline(familyInput as ForecastInput & ChallengerDataQualityTag)) {
            failure = 'challenger_data_quality_baseline_not_clean'; throw new Error(failure);
          }
          const predicted = predictHybrid(familyInput, artifact!);
          matrix = predicted.matrix; probabilities = predicted.probabilities;
        } catch { failure ??= 'hybrid_model_unavailable_or_incompatible'; }
      }
      const inferenceSucceeded = !failure;
      const rawProbabilities = inferenceSucceeded ? { ...probabilities } : {};
      const stages: { raw: Record<string, number>; calibrated: Record<string, number> | null; decision: Record<string, number> | null } = {
        raw: rawProbabilities, calibrated: null, decision: null,
      };
      const currentCoverageC = family === 'C' && usesChallengerTeamMarkets(this.deploymentC);
      const markets = currentCoverageC ? [] : await this.db.research.listMarkets({ family, modelVersion });
      const evidence = context.benchmarks ? context.benchmarks[family] : await this.db.research.getLatestBenchmark(family, modelVersion);
      const calibrationEvidence = family === 'C' && this.deploymentC?.probabilityConfigurationHash ? artifact
        : evidence?.report?.probabilityProtocol === COHERENT_PROBABILITY_PROTOCOL
        ? evidence.report : artifact;
      // Historical/T15 protocols retain their frozen inputs. The nightly must
      // never recycle labels used to fit an artifact's calibration profile.
      let samples = this.nightly ? undefined : calibrationEvidence?.calibrationSamples?.[family] as CalibrationSample[] | undefined;
      let prudentialEvidenceAsOf: string | null = null;
      const profile = calibrationEvidence?.calibrationProfilesV2?.[family] as CoherentCalibrationProfile | undefined;
      const mode = (calibrationEvidence?.probabilityCalibrationMode ?? 'isotonic_1x2') as CoherentCalibrationMode;
      if (!failure && (calibrationEvidence?.diagnosticOnly === true || calibrationEvidence?.runtimeCompatible === false)) failure = 'diagnostic_model_not_operational';
      if (!failure && calibrationEvidence?.probabilityProtocol !== COHERENT_PROBABILITY_PROTOCOL) failure = 'coherent_probability_protocol_required';
      if (!failure && calibrationEvidence?.pipelineHashV2 !== coherentProbabilityPipelineHash()) failure = 'calibration_pipeline_version_mismatch';
      if (!failure && calibrationEvidence?.baselineVersion !== input.baselineVersion
        && calibrationEvidence?.validation?.baselineHash !== baselineManifest().fingerprint) failure = 'calibration_baseline_version_mismatch';
      const configurationTimes = calibrationEvidence === artifact
        ? [artifact?.createdAt, artifact?.validationThrough, ...(candidateC?.createdAt ? [candidateC.createdAt] : [])]
        : [evidence?.createdAt];
      const configurationAvailable = configurationTimes.every((value) => typeof value === 'string'
        && /(?:z|[+-]\d{2}:\d{2})$/i.test(value) && Number.isFinite(Date.parse(value)) && Date.parse(value) <= Date.parse(snapshotAt));
      if (!failure && !configurationAvailable) failure = 'calibration_configuration_not_available_at_forecast';
      if (!failure && mode === 'isotonic_1x2' && !profile) failure = 'validated_calibration_unavailable';
      if (!failure) {
        try {
          const pipelineQuotes = family === 'C' && artifact?.candidateKind === 'joint_head_v1' ? allSheetsC : quotes;
          const pipeline = applyCoherentProbabilityPipeline({ matrix, rawProbabilities: probabilities, profile,
            quotes: pipelineQuotes, forecastAt: snapshotAt, mode, temperature: calibrationEvidence?.probabilityTemperature });
          stages.calibrated = pipeline.calibrated; stages.decision = pipeline.decision;
          probabilities = pipeline.decision; matrix = pipeline.matrix;
          if (family === 'C' && artifact?.candidateKind === 'joint_head_v1') {
            matrix = restoreJointHeadSpread(matrix);
            probabilities = jointHeadMarkets(matrix, pipelineQuotes, pipeline.decision);
            stages.decision = probabilities;
          }
        } catch { failure = 'validated_calibration_unavailable'; }
      }
      let probabilityConfiguration: { descriptor: any; hash: string } | null = null;
      if (!failure) {
        try {
          const configurationInput = { family, baselineVersion: input.baselineVersion,
            pipelineHashV2: calibrationEvidence.pipelineHashV2, mode,
            temperature: calibrationEvidence.probabilityTemperature, profile };
          probabilityConfiguration = family === 'C' && artifact?.candidateKind === 'joint_head_v1'
            ? buildJointHeadProbabilityConfiguration(configurationInput, (artifact.jointHeadIdentity as any).classifierHash)
            : buildProbabilityConfiguration(configurationInput);
          if (family === 'C' && this.deploymentC && (this.deploymentC.baselineVersion !== input.baselineVersion
            || this.deploymentC.probabilityConfigurationHash !== null
              && this.deploymentC.probabilityConfigurationHash !== probabilityConfiguration.hash)) {
            failure = 'deployment_probability_configuration_mismatch';
          }
        } catch { failure = 'invalid_probability_configuration'; }
      }
      if (!inferenceOnlyC && (family === 'A' || candidateC)) {
        const checks = { inference: inferenceSucceeded,
          calibrationCompatible: !failure && stages.decision !== null,
          finiteProbabilities: !failure && Object.values(probabilities).every((value) => Number.isFinite(value) && value >= 0 && value <= 1),
          coherentProbabilities: !failure && coherentMatrixProbabilities(matrix, probabilities),
          preKickoff: Date.parse(snapshotAt) < Date.parse(row.date), sharedSnapshot: true };
        await this.db.saveSchedulerRun({ schedulerName: 'research_model_check', trigger: 'remote', startedAt: snapshotAt,
          endedAt: this.clock().toISOString(), success: Object.values(checks).every(Boolean),
          summary: { family, modelVersion, matchId: input.matchId, snapshotHash: researchHash({ forecast: familyInput, quotes, observedAt: snapshotAt }),
            baselineVersion: input.baselineVersion, featureSchema: familyInput.featureSchema,
            ...(family === 'C' && this.deploymentC ? { selectorPolicy: this.deploymentC.selectorPolicy,
              expectedProbabilityConfigurationHash: this.deploymentC.probabilityConfigurationHash,
              artifactHash: candidateC?.artifactHash ?? researchHash(artifact ?? null) } : {}),
            ...(family === 'C' && artifact?.dataQualityPolicyHash !== undefined ? {
              dataQualityPolicyHash: artifact.dataQualityPolicyHash, dataQualityBaselineClean: !failure && !!challengerDataQuality,
            } : {}),
            probabilityProtocol: calibrationEvidence?.probabilityProtocol ?? null,
            pipelineHashV2: calibrationEvidence?.pipelineHashV2 ?? null,
            probabilityConfigurationHash: family === 'C' && this.deploymentC?.probabilityConfigurationHash
              ? this.deploymentC.probabilityConfigurationHash : probabilityConfiguration?.hash ?? null,
            ...(family === 'C' && this.deploymentC?.probabilityConfigurationHash
              ? { observedProbabilityConfigurationHash: probabilityConfiguration?.hash ?? null } : {}), checks,
            ...(failure ? { errorCode: failure } : {}) } });
        if (this.allowChampionRollback && family === 'C' && failure && !this.deploymentC?.probabilityConfigurationHash && this.db.listRecentSchedulerRuns) {
          await rollbackUnhealthyChampion({ research: this.db.research,
            listRecentSchedulerRuns: this.db.listRecentSchedulerRuns.bind(this.db),
            listRecentSchedulerRunsByName: this.db.listRecentSchedulerRunsByName?.bind(this.db),
            saveSchedulerRun: this.db.saveSchedulerRun.bind(this.db) }, this.clock());
        }
      }
      const advertisedMarkets = markets.filter((market) => (this.nightly
        ? ['EXPERIMENTAL', 'SHADOW', 'ACTIVE'] : ['SHADOW', 'ACTIVE']).includes(market.state));
      const matchingConfiguration = (market: { evidence?: { approvedProbabilityConfigurationHash?: string } }) =>
        probabilityConfiguration !== null && market.evidence?.approvedProbabilityConfigurationHash === probabilityConfiguration.hash;
      // Economic validation remains unchanged in the registry. The nightly virtual
      // comparison needs technical calibration coherence, not a prior ROI result.
      const allowed = currentCoverageC ? probabilityConfiguration ? challengerAllowedMarkets(this.deploymentC) : []
        : advertisedMarkets.filter((market) => this.nightly ? probabilityConfiguration !== null
          : matchingConfiguration(market)).map((market) => market.market);
      if (this.nightly && !failure && probabilityConfiguration) {
        if (!coherentMatrixProbabilities(matrix, probabilities)) failure = 'incoherent_probability_distribution';
        else {
          const key = `${inferenceOnlyC ? 'preview-c:' : ''}${job.runId ?? job.id}:${family}:${modelVersion}:${probabilityConfiguration.hash}`;
          const cached = this.prospectiveSamples.get(key);
          if (cached && Date.parse(cached.asOf) <= Date.parse(snapshotAt)) {
            samples = cached.samples; prudentialEvidenceAsOf = cached.asOf;
          } else {
            samples = await this.db.research.listProspectiveCalibrationSamples({ family, modelVersion,
              probabilityConfigurationHash: probabilityConfiguration.hash, asOf: snapshotAt });
            if (this.prospectiveSamples.size >= 8) this.prospectiveSamples.delete(this.prospectiveSamples.keys().next().value!);
            this.prospectiveSamples.set(key, { asOf: snapshotAt, samples }); prudentialEvidenceAsOf = snapshotAt;
          }
          if (!inferenceOnlyC) prospectiveObservations.push(...buildFrozenProspectiveObservations({ matchId: row.match_id, family, modelVersion,
            probabilityConfigurationHash: probabilityConfiguration.hash, matrix, probabilities, quotes, allowedMarkets: allowed,
            forecastAt: snapshotAt, kickoffAt: row.date, quoteMaxAgeMs: this.nightly.quoteMaxAgeMs }));
        }
      }
      const result = failure ? null : explainResearchDecision({ matrix, probabilities, quotes, calibrationSamples: samples,
        allowedMarkets: allowed, now: snapshotAt, historical: false,
        ...(this.nightly ? { minEv: this.nightly.minEv, minPrudentialEv: this.nightly.minPrudentialEv } : {}) });
      const selected = result?.decision;
      decisions.push({ family, modelVersion, validated: !failure, action: selected ? 'BET' : 'ABSTAIN',
        ...(family === 'C' && artifact?.candidateKind === 'joint_head_v1' ? { opportunityGuard: artifact.opportunityGuard,
          opportunityGuardQuality: { evidenceSource: 'forecast_input', evidenceAsOf: snapshotAt,
            hasXg: (familyInput.features[6] ?? 0) >= .5 && (familyInput.features[22] ?? 0) >= .5,
            hasPlayerData: false, hasRefereeData: false,
            teamSampleSize: { home: familyInput.features[1] ?? 0, away: familyInput.features[17] ?? 0 } } } : {}),
        ...(family === 'C' && artifact?.dataQualityPolicyHash !== undefined ? {
          dataQualityPolicyHash: artifact.dataQualityPolicyHash, dataQualityBaselineClean: !!challengerDataQuality,
          dataQualityEvidence: challengerDataQuality?.evidence ?? null,
        } : {}),
        ...(family === 'C' && this.deploymentC?.selectorPolicy === 'payout-aware-v1' ? { challengerQuality: {
          homeHistorySample: familyInput.features[familyInput.featureNames.indexOf('home_sample')] ?? null,
          awayHistorySample: familyInput.features[familyInput.featureNames.indexOf('away_sample')] ?? null,
          homeXgCoverage: familyInput.features[familyInput.featureNames.indexOf('home_xg_coverage')] ?? null,
          awayXgCoverage: familyInput.features[familyInput.featureNames.indexOf('away_xg_coverage')] ?? null,
          historyAvailableThrough: familyInput.maxTrainingAvailableAt, modelFitAt: familyInput.modelFitAt,
        } } : {}),
        market: selected?.quote.market ?? '', selection: selected?.quote.selection,
        quote: selected?.quote, quoteIndex: selected ? quotes.findIndex((quote) => quote === selected.quote) : undefined,
        ...(!currentCoverageC ? { marketState: selected ? markets.find((market) => market.market === selected.quote.market)?.state : undefined } : {}),
        probability: selected?.probability, ev: selected?.ev, prudentialEv: selected?.prudentialEv,
        probabilityProtocol: calibrationEvidence?.probabilityProtocol ?? null,
        probabilityConfiguration: probabilityConfiguration?.descriptor ?? null,
        probabilityConfigurationHash: probabilityConfiguration?.hash ?? null,
        calibrationPipelineHash: calibrationEvidence?.pipelineHashV2 ?? null,
        calibrationArtifactVersion: calibrationEvidence?.version ?? evidence?.modelVersion ?? null,
        calibrationAvailableAt: configurationAvailable ? new Date(Math.max(...configurationTimes.map((value) => Date.parse(value)))).toISOString() : null,
        ...(this.nightly && !failure ? { prospectiveMatrix: matrix, prudentialEvidenceAsOf,
          prudentialEvidenceProtocol: 'prospective-residual-v1', prudentialSamplesAvailable: samples?.length ?? 0 } : {}),
        probabilityStages: stages, bookmakerProbabilities: researchBookmakerProbabilities(quotes), forecastAt: snapshotAt,
        score: selected?.score ?? 0, reason: failure ?? (selected ? undefined
          : !this.nightly && advertisedMarkets.some((market) => !matchingConfiguration(market)) ? 'probability_configuration_not_validated'
            : JSON.stringify(result?.reasons ?? { model_unavailable: 1 })),
      });
    }
    if (!inferenceOnlyC && championC && latestCandidate && latestCandidate.version !== championC.version
      && latestCandidate.artifact?.diagnosticOnly !== true && latestCandidate.artifact?.runtimeCompatible !== false) {
      await this.probeChallenger(input, latestCandidate.version, latestCandidate.artifact, quotes, snapshotAt);
    }
    const challengerCollection = inferenceOnlyC ? null : await this.recordCollectingChallengers(input, quotes);
    if (inferenceOnlyC) {
      const current = await this.db.getMatchById(job.matchId);
      if (!current) return { ...base, status: 'unknown' };
      if (current.home_goals != null || current.away_goals != null) return { ...base, status: 'finished' };
      if (Date.parse(current.date) !== Date.parse(row.date)) return { ...base, kickoffAt: current.date, status: 'upcoming' };
      if (Date.parse(row.date) <= this.clock().getTime()) return { ...base, status: 'started' };
    }
    const providerTeamNames = researchProviderTeamNames(row.home_team_name, row.away_team_name, event.homeTeam, event.awayTeam);
    return { job, kickoffAt: row.date, status: 'upcoming', quotes, decisions, ...(paperQuotes ? { paperQuotes } : {}),
      ...(this.nightly && !inferenceOnlyC ? { prospectiveObservations } : {}),
      inputSnapshot: { observedAt: snapshotAt, forecast: input, quotes, providerEventId: event.matchId, providerKickoffAt: event.commenceTime,
        ...(providerTeamNames ? { providerTeamNames } : {}),
        ...(challengerInput ? { challengerForecast: challengerInput } : {}),
        ...(challengerDataQuality ? { challengerDataQuality } : {}),
        ...(challengerCollection ? { challengerCollection } : {}),
        ...(this.nightly ? { mode: inferenceOnlyC ? 'C_PREVIEW' : 'NIGHTLY', match: { matchId: row.match_id, competition: row.competition,
          kickoffAt: row.date, homeTeamName: row.home_team_name, awayTeamName: row.away_team_name,
          matchLabel: [row.home_team_name, row.away_team_name].filter(Boolean).join(' – ') } } : {}) } };
  }

  /** One finite nightly preparation: does not start polling, train or register bets. */
  async prepareNightly(job: T15Job): Promise<PreparedT15Job> {
    if (!this.nightly) throw new Error('Nightly preparation requires the nightly policy');
    const cohortId = String(job.runId ?? job.id);
    if (this.nightlyCohortId !== cohortId) this.beginNightlyCohort(cohortId);
    return this.prepare(job, this.clock().toISOString());
  }

  /** Uses the operational C pipeline without jobs, forecasts, residuals or lifecycle writes. */
  async preparePreviewC(job: T15Job): Promise<PreparedT15Job> {
    if (!this.nightly || !this.deploymentC) throw new Error('C preview requires the nightly policy and a pinned deployment');
    return this.prepare(job, this.clock().toISOString(), true);
  }

  private async modelsForPreviewC(): Promise<RuntimeModelContext> {
    const candidateC = await this.readPreviewC('model', () => this.db.research.getPreviewModelC(this.deploymentC!.modelVersion));
    const context: RuntimeModelContext = { championC: null, latestCandidate: candidateC, candidateC, cacheable: true };
    const C = this.deploymentC?.probabilityConfigurationHash ? null
      : await this.readPreviewC('benchmark', () => this.db.research.getLatestPreviewBenchmarkC(context.candidateC?.version ?? 'C-unavailable'));
    return { ...context, benchmarks: { A: null, C } };
  }

  /** Retry the interrupted C read, never the forecast preparation or quote acquisition. */
  private async readPreviewC<T>(stage: 'model' | 'benchmark', read: () => Promise<T>): Promise<T> {
    try { return await read(); }
    catch (error) {
      const code = previewInterruptedReadCode(error);
      if (!code) throw error;
      console.warn(JSON.stringify({ event: 'challenger_preview_read_retry', stage, code, attempt: 2 }));
      await new Promise<void>((resolve) => setTimeout(resolve, 100));
      return read();
    }
  }

  /** New attempts may explicitly reset the same run; ordinary fixture calls share one snapshot. */
  beginNightlyCohort(cohortId: string): void {
    if (!this.nightly || !cohortId.trim()) throw new Error('A nightly cohort identity is required');
    this.nightlyCohortId = cohortId;
    this.nightlyModelContext = undefined;
    this.prospectiveSamples.clear();
    this.collectingCandidates = undefined;
  }

  private async loadModelContext(): Promise<RuntimeModelContext> {
    const pinnedVersion = this.deploymentC?.modelVersion ?? this.candidateVersionC;
    if (pinnedVersion) {
      const candidateC = await this.db.research.getModelByVersion('C', pinnedVersion);
      // A fixed execution policy never follows a champion change, a weekly candidate or an optional probe.
      return { championC: null, latestCandidate: candidateC, candidateC, cacheable: true };
    }
    const championC = await this.db.research.getChampion('C');
    let cacheable = true;
    const candidatesC = await this.db.research.getModels('C').catch((error) => {
      if (!championC) throw error;
      cacheable = false;
      return [];
    });
    const latestCandidate = candidatesC[candidatesC.length - 1];
    return { championC, latestCandidate, candidateC: championC ?? latestCandidate, cacheable };
  }

  private modelsForNightlyCohort(baselineVersion: string): Promise<RuntimeModelContext> {
    if (this.nightlyModelContext) return this.nightlyModelContext;
    const pending = (async () => {
      const context = await this.loadModelContext();
      const [A, C] = await Promise.all([
        this.db.research.getLatestBenchmark('A', baselineVersion),
        this.deploymentC?.probabilityConfigurationHash ? Promise.resolve(null)
          : this.db.research.getLatestBenchmark('C', context.candidateC?.version ?? 'C-unavailable'),
      ]);
      return { ...context, benchmarks: { A, C } };
    })();
    this.nightlyModelContext = pending;
    // Rejected reads and a degraded optional-candidate read remain retryable.
    // Never let an older request clear the snapshot of a newer cohort.
    void pending.then((context) => {
      if (!context.cacheable && this.nightlyModelContext === pending) this.nightlyModelContext = undefined;
    }, () => { if (this.nightlyModelContext === pending) this.nightlyModelContext = undefined; });
    return pending;
  }

  getQuotaStatus(): unknown { return this.odds.getQuotaStatus?.() ?? null; }

  /** Refit only the opted-in C input. The baseline supplied to A remains untouched. */
  private buildCleanChallengerBaseline(input: ForecastInput): ForecastInput {
    if (challengerDataQualityReason(input.matchId)) throw new Error('challenger_target_data_quality_quarantined');
    const target: ResearchMatch = { matchId: input.matchId, homeTeamId: input.homeTeamId, awayTeamId: input.awayTeamId,
      competition: input.competition, season: input.season, date: input.kickoffAt };
    return { ...buildForecastInput(filterChallengerHistory(this.historyCache?.rows ?? []), target, input.forecastAt),
      dataQualityPolicyHash: CHALLENGER_DATA_QUALITY_POLICY_HASH, dataQualityBaselineClean: true } as ForecastInput;
  }

  /** Candidate evidence never selects a bet or changes either operational model. */
  private async recordCollectingChallengers(input: ForecastInput, quotes: ResearchQuote[]): Promise<Record<string, unknown> | null> {
    if (!this.collectChallengerForecasts) return null;
    const adoption = this.db.challengerAdoption;
    if (!this.nightly || !adoption) return null;
    const previous = this.pairedForecastReports.get(input.matchId);
    if (previous) return previous;
    const failures: Array<{ candidateId?: string; reason: string }> = [], results: unknown[] = [];
    try {
      this.collectingCandidates ??= adoption.listCollectingCandidates();
      for (const dossier of await this.collectingCandidates) {
        const key = `${dossier.id}:${input.matchId}`;
        if (this.pairedForecastMatches.has(key)) continue;
        this.pairedForecastMatches.add(key);
        try {
          results.push(await adoption.recordPairedChallengerForecast({ candidateId: dossier.id, input, quotes,
            history: this.historyCache?.rows ?? [] }));
        } catch { failures.push({ candidateId: dossier.id, reason: 'paired_challenger_forecast_failed' }); }
      }
    } catch { failures.push({ reason: 'collecting_challengers_unavailable' }); }
    if (failures.length) {
      this.state.lastError = 'challenger_collection_failed';
      try {
        await this.db.saveSchedulerRun({ schedulerName: 'research_challenger_collection', trigger: 'remote',
          startedAt: input.forecastAt, endedAt: this.clock().toISOString(), success: false,
          error: 'challenger_collection_failed', summary: { matchId: input.matchId, failures } });
      } catch { failures.push({ reason: 'challenger_collection_error_recording_failed' }); }
    }
    const report = results.length || failures.length ? { results, failures } : null;
    if (report) this.pairedForecastReports.set(input.matchId, report);
    return report;
  }

  /** One bounded compatibility probe; challenger output never enters a portfolio or replaces the champion here. */
  private async probeChallenger(input: ForecastInput, modelVersion: string, artifact: HybridArtifact, quotes: ResearchQuote[], snapshotAt: string): Promise<void> {
    const checks = { inference: false, calibrationCompatible: false, finiteProbabilities: false, coherentProbabilities: false,
      preKickoff: Date.parse(snapshotAt) < Date.parse(input.kickoffAt), sharedSnapshot: true };
    let errorCode: string | undefined;
    let probabilityConfigurationHash: string | null = null;
    let probeInput = input;
    try {
      validateArtifact(artifact);
      if (artifact.version !== modelVersion) throw new Error('registry_model_version_mismatch');
      if (artifact.probabilityProtocol !== COHERENT_PROBABILITY_PROTOCOL
        || artifact.pipelineHashV2 !== coherentProbabilityPipelineHash()) throw new Error('pipeline_mismatch');
      if (artifact.baselineVersion !== input.baselineVersion) throw new Error('calibration_baseline_version_mismatch');
      if (!Number.isFinite(Date.parse(artifact.createdAt)) || Date.parse(artifact.createdAt) > Date.parse(snapshotAt)) throw new Error('future_model_configuration');
      const profile = (artifact.calibrationProfilesV2 as { C?: CoherentCalibrationProfile } | undefined)?.C;
      const mode = (artifact.probabilityCalibrationMode ?? 'isotonic_1x2') as CoherentCalibrationMode;
      if (mode === 'isotonic_1x2' && !profile) throw new Error('calibration_missing');
      let challengerInput = input;
      if (artifact.dataQualityPolicyHash !== undefined) {
        if (artifact.dataQualityPolicyHash !== CHALLENGER_DATA_QUALITY_POLICY_HASH) throw new Error('challenger_data_quality_policy_mismatch');
        challengerInput = this.buildCleanChallengerBaseline(input);
      }
      if (artifact.featureSchema === CHALLENGER_FEATURE_SCHEMA_VERSION) {
        challengerInput = withChallengerFeatures(challengerInput, this.historyCache?.rows ?? [], artifact.featureBlocks as ChallengerFeatureBlock[]);
      }
      probeInput = challengerInput;
      if (artifact.dataQualityPolicyHash !== undefined
        && !hasCleanChallengerBaseline(challengerInput as ForecastInput & ChallengerDataQualityTag)) {
        throw new Error('challenger_data_quality_baseline_not_clean');
      }
      const predicted = predictHybrid(challengerInput, artifact);
      const pipeline = applyCoherentProbabilityPipeline({ matrix: predicted.matrix, rawProbabilities: predicted.probabilities,
        profile, quotes, forecastAt: snapshotAt, mode, temperature: artifact.probabilityTemperature as number | undefined });
      const configurationInput = { family: 'C' as const, baselineVersion: input.baselineVersion,
        pipelineHashV2: artifact.pipelineHashV2 as string, mode, profile,
        temperature: artifact.probabilityTemperature as number | undefined };
      probabilityConfigurationHash = (artifact.candidateKind === 'joint_head_v1'
        ? buildJointHeadProbabilityConfiguration(configurationInput, (artifact.jointHeadIdentity as any).classifierHash)
        : buildProbabilityConfiguration(configurationInput)).hash;
      const finalMatrix = artifact.candidateKind === 'joint_head_v1' ? restoreJointHeadSpread(pipeline.matrix) : pipeline.matrix;
      const finalProbabilities = artifact.candidateKind === 'joint_head_v1'
        ? jointHeadMarkets(finalMatrix, quotes, pipeline.decision) : pipeline.decision;
      checks.inference = true;
      checks.calibrationCompatible = true;
      checks.finiteProbabilities = Object.values(finalProbabilities).every((value) => Number.isFinite(value) && value >= 0 && value <= 1);
      checks.coherentProbabilities = coherentMatrixProbabilities(finalMatrix, finalProbabilities);
    } catch { errorCode = 'challenger_compatibility_probe_failed'; }
    try {
      await this.db.saveSchedulerRun({ schedulerName: 'research_model_check', trigger: 'remote', startedAt: snapshotAt,
        endedAt: this.clock().toISOString(), success: Object.values(checks).every(Boolean), summary: {
          family: 'C', role: 'CHALLENGER', modelVersion, matchId: input.matchId,
          snapshotHash: researchHash({ forecast: probeInput, quotes, observedAt: snapshotAt }),
          probabilityProtocol: artifact?.probabilityProtocol ?? null, pipelineHashV2: artifact?.pipelineHashV2 ?? null,
          probabilityConfigurationHash,
          baselineVersion: input.baselineVersion,
          featureSchema: probeInput.featureSchema,
          ...(artifact?.dataQualityPolicyHash !== undefined ? { dataQualityPolicyHash: artifact.dataQualityPolicyHash,
            dataQualityBaselineClean: (probeInput as ForecastInput & { dataQualityBaselineClean?: boolean }).dataQualityBaselineClean === true } : {}),
          checks, ...(errorCode ? { errorCode } : {}),
        } });
    } catch {
      // Failure to record a candidate probe cannot alter an already prepared champion decision.
    }
  }
}
