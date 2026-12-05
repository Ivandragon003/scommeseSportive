import { DixonColesModel, MatchData, FullMatchProbabilities, SupplementaryData } from '../models/core/DixonColesModel';
import { PoissonXgModel, PoissonXgParams } from '../models/core/PoissonXgModel';
import { prepareSharedForecast, finishSharedForecast } from './SharedForecastCalculator';
import { applyModelAOneXTwoForm, historicalModelAFormAdjustments, modelAFormAdjustments, modelARecentForm } from './ModelARecentForm';
import { modelAProspectiveEnabled, scheduleModelAProspective, startModelAProspectiveRecovery, ModelAProspectiveReceipt } from '../research/ModelAProspectiveRecorder';
import { ModelAInputCapture, modelASourceTimestampEvidence, modelAParameterSourceMetadata, modelATrainingInputEvidence } from '../research/ModelAProspectiveInputs';
import { buildChronologicalForecastsAsync, HISTORICAL_RESULT_DELAY_MS } from './ChronologicalForecastService';
import { CalibrationProfile, calibrationPayloadHash, calibrationProfileFingerprint, decodeCalibrationProfile } from './CalibrationProfileCache';
import {
  CanonicalRecommendationPacket,
  SharedPredictionOdds,
  operationalPredictionCodeHash,
  pickCanonicalBetRecommendation,
  recommendationStateHash,
  validateSharedPredictionOdds,
} from './CanonicalBetRecommendation';
import {
  ValueBettingEngine,
  BetOpportunity,
  ComboBetOpportunity,
  SelectionDiagnostics,
  AdaptiveEngineTuningProfile,
  MarketCategory,
  SingleMatchBetDecision,
  SingleMatchBetStatus,
  ValueAnalysisContext,
} from '../models/value/ValueBettingEngine';
import {
  analyzeMarketsEnhanced,
  FamilyCalibrationCurve,
} from '../models/value/EnhancedMarketAnalysis';
import { learnBlendWeights, noVigProbability, BlendLearningSample } from './MarketBlendLearningService';
import { computeLineupXgAdjustment, LineupXgAdjustment } from './LineupXgAdjustmentService';
import {
  buildPromotedTeamPrior,
  destinationCompetitionIdFor,
  effectiveCoverageWithPromotedPrior,
  sourceCompetitionIdFor,
} from './PromotedTeamPriorService';
import { assessPlayerLineup, completeOfficialTeamIds } from './PlayerLineupProbabilityService';
import { isPlayerAvailabilityEnabled } from './PlayerAvailabilityConfig';
import { isPlayerDataEnabled } from './PlayerDataConfig';
import { predictionEngineConfig } from '../config/PredictionEngineConfig';
import { BacktestingEngine, BacktestProbabilityMetrics, HistoricalOddsContextEntry, WalkForwardBacktestResult } from '../models/backtesting/BacktestingEngine';
import { DatabaseService } from '../db/DatabaseService';
import { v4 as uuidv4 } from 'uuid';
import { PredictionContextBuilder } from './PredictionContextBuilder';
import { AdaptiveTuningService } from './AdaptiveTuningService';
import { clamp } from '../models/utils/MathUtils';
import { bookingPoints } from '../utils/dataHelpers';
import { historicalTimestamp } from '../utils/historicalTime';
import { predictionConfig, resolveLeagueAvgYellowPerMatch } from '../config/predictionConfig';
import { buildBacktestReport } from './BacktestReportService';
import { PlayerCardsModel, PlayerCardRole } from '../models/markets/PlayerCardsModel';
import {
  buildPlayerPropSelectionKey,
  formatPlayerPropLine,
  isPlayerPropSelection,
  normalizePlayerNameForProp,
  parseLegacyPlayerPropOddsKey,
  parsePlayerPropSelectionKey,
  PlayerPropMarketType,
  PlayerPropSide,
} from './playerProps';
import {
  ALGORITHM_VERSION,
  BACKTEST_ENGINE_VERSION,
  RANKING_VERSION,
} from '../config/algorithmVersions';
import {
  hasValidUnderstatMatchDetails,
  UnderstatMatchPayload,
  UnderstatScraper,
} from './UnderstatScraper';

export function applyCalibrationSampleGate(opportunity: any, minimumCalibrationSample: number): any {
  const ev = Number(opportunity.expectedValue ?? 0);
  const rawSampleSize = opportunity.calibrationSampleSize;
  const sampleSize = Number(rawSampleSize);
  const sampleUnknown = rawSampleSize === null || rawSampleSize === undefined || !Number.isFinite(sampleSize);
  const insufficientSample = opportunity.categoryCalibrationStatus === 'insufficient_sample'
    || sampleUnknown
    || sampleSize < minimumCalibrationSample;
  const warnings = new Set<string>(opportunity.dataWarnings ?? []);
  if (insufficientSample) warnings.add('calibration_sample_insufficient');
  return {
    ...opportunity,
    confidence: insufficientSample ? 'LOW' : opportunity.confidence,
    isValueBet: ev <= 0 ? false : opportunity.isValueBet,
    dataWarnings: Array.from(warnings),
  };
}

/**
 * `analyzeMarketsEnhanced` calibra le probabilita con le curve isotoniche
 * calcolate per la previsione live. Il motore value, invece, espone anche una
 * seconda diagnostica per l'eventuale profilo di calibrazione storico dei
 * mercati. Quando quel secondo profilo non e configurato, i suoi campi sono
 * `none/0`: non significa che la calibrazione live manchi.
 *
 * Manteniamo quindi l'evidenza della curva effettivamente usata accanto
 * all'opportunita, prima di applicare il gate prudenziale del campione.
 */
export function attachIsotonicCalibrationEvidence(
  opportunity: any,
  profile: {
    calibrationPoints: Array<{ x: number; y: number }>;
    nObservations: number;
    byFamily: Record<string, FamilyCalibrationCurve>;
  },
  categorizeSelection: (selection: string) => string,
): any {
  const existingSampleSize = Number(opportunity?.calibrationSampleSize);
  const existingStatus = String(opportunity?.categoryCalibrationStatus ?? 'none');
  if (existingStatus !== 'none' && Number.isFinite(existingSampleSize) && existingSampleSize > 0) {
    return opportunity;
  }

  const family = categorizeSelection(String(opportunity?.selection ?? ''));
  const familyCurve = profile.byFamily?.[family];
  const familySampleSize = Number(familyCurve?.nObservations ?? 0);
  const hasFamilyCurve = Array.isArray(familyCurve?.points)
    && familyCurve.points.length >= 2
    && Number.isFinite(familySampleSize)
    && familySampleSize > 0;
  const globalSampleSize = Number(profile.nObservations ?? 0);
  const hasGlobalCurve = Array.isArray(profile.calibrationPoints)
    && profile.calibrationPoints.length >= 2
    && Number.isFinite(globalSampleSize)
    && globalSampleSize > 0;

  if (hasFamilyCurve) {
    return {
      ...opportunity,
      categoryCalibrationStatus: 'applied',
      calibrationSampleSize: familySampleSize,
      calibrationReliability: Number(Math.min(1, familySampleSize / 120).toFixed(3)),
    };
  }
  if (hasGlobalCurve) {
    return {
      ...opportunity,
      categoryCalibrationStatus: 'global_fallback',
      calibrationSampleSize: globalSampleSize,
      calibrationReliability: Number(Math.min(1, globalSampleSize / 120).toFixed(3)),
    };
  }
  return {
    ...opportunity,
    categoryCalibrationStatus: 'insufficient_sample',
    calibrationSampleSize: Number.isFinite(globalSampleSize) ? globalSampleSize : 0,
    calibrationReliability: 0,
  };
}

/**
 * Team history coverage is a prudential confidence cap, not a hard filter.
 * Two complete seasons out of the five-season target window remain usable,
 * but cannot be presented as HIGH confidence.
 */
export function applyHistoricalCoverageGate(opportunity: any, matchCoveragePercent: number | null): any {
  if (matchCoveragePercent === null || !Number.isFinite(Number(matchCoveragePercent))) return opportunity;
  const coverage = Math.max(0, Math.min(100, Number(matchCoveragePercent)));
  const maxConfidence = coverage < 40 ? 'LOW' : coverage < 60 ? 'MEDIUM' : null;
  if (!maxConfidence) return opportunity;
  const rank = (value: any) => value === 'HIGH' ? 3 : value === 'MEDIUM' ? 2 : 1;
  const current = opportunity?.confidence;
  return {
    ...opportunity,
    confidence: current && rank(current) > rank(maxConfidence) ? maxConfidence : current,
    dataWarnings: Array.from(new Set([
      ...(Array.isArray(opportunity?.dataWarnings) ? opportunity.dataWarnings : []),
      'historical_team_coverage_limited',
    ])),
  };
}

type DataQualityComponent = { available: boolean | null; label: string; detail: string };

export function normalizeModelAContextXg<T extends { homeXG?: number; awayXG?: number }>(context: T, home: any, away: any): T {
  if (home?.avg_home_xg == null) context.homeXG = undefined;
  if (away?.avg_away_xg == null) context.awayXG = undefined;
  return context;
}


function observedMarketCount(value: unknown): number | null {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  if (typeof value === 'string' && !value.trim()) return null;
  const count = Number(value);
  return Number.isSafeInteger(count) && count >= 0 ? count : null;
}

function observedMarketMean(value: unknown): number | null {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  if (typeof value === 'string' && !value.trim()) return null;
  const mean = Number(value);
  return Number.isFinite(mean) && mean >= 0 ? mean : null;
}

function buildPredictionDataQuality(params: {
  context: any; homeTeam: any; awayTeam: any; homePlayers: any[]; awayPlayers: any[];
  referee: any; odds: Record<string, number>; opportunity: any;
}): any {
  const { context, homeTeam, awayTeam, homePlayers, awayPlayers, referee, odds, opportunity } = params;
  const home = context?.historicalCoverage?.home ?? null;
  const away = context?.historicalCoverage?.away ?? null;
  const hasXg = Number.isFinite(Number(context?.homeXG)) && Number.isFinite(Number(context?.awayXG));
  const hasTeamStats = Boolean(homeTeam && awayTeam);
  const hasPlayers = homePlayers.length > 0 && awayPlayers.length > 0;
  const hasReferee = Boolean(referee);
  const hasOdds = Object.keys(odds ?? {}).length > 0;
  const market = String(opportunity?.marketCategory ?? opportunity?.marketType ?? opportunity?.selection ?? 'goal').toLowerCase();
  const isDisciplinary = /card|yellow|booking|gialli|red|rosso|foul|falli/.test(market);
  const isPlayer = market.startsWith('player_') || /player/.test(market);
  const requiredKeys = isDisciplinary ? ['teamStats', 'referee'] : isPlayer ? ['teamStats', 'players'] : ['teamStats', 'xg'];
  const components: Record<string, DataQualityComponent> = {
    teamStats: { available: hasTeamStats, label: 'Statistiche squadre', detail: hasTeamStats ? 'Storico e statistiche di entrambe le squadre disponibili.' : 'Statistiche complete delle due squadre non disponibili.' },
    xg: { available: hasXg, label: 'xG', detail: hasXg ? 'xG casa e ospite disponibili.' : 'xG mancanti o incompleti per almeno una squadra.' },
    players: { available: hasPlayers, label: 'Dati giocatori', detail: `Rosa/statistiche disponibili: casa ${homePlayers.length}, ospite ${awayPlayers.length}.` },
    referee: { available: hasReferee, label: 'Arbitro', detail: hasReferee ? 'Profilo e storico arbitro disponibili.' : 'Arbitro non assegnato o storico non disponibile.' },
    odds: { available: hasOdds, label: 'Quote bookmaker', detail: hasOdds ? 'Quote bookmaker disponibili per il confronto value.' : 'Quote bookmaker non disponibili: le value bet non sono verificabili.' },
  };
  const missing = requiredKeys.filter((key) => components[key]?.available !== true);
  const marketRelevance = isDisciplinary
    ? { required: ['teamStats', 'referee'], missing, note: missing.includes('referee') ? 'Arbitro non disponibile: il mercato disciplinare è utilizzabile con affidabilità limitata.' : 'Arbitro e dati squadra disponibili per questo mercato.', cap: missing.includes('referee') ? 'MEDIUM' : null }
    : { required: requiredKeys, missing, note: missing.length === 0 ? 'I dati necessari per questo mercato sono disponibili.' : 'Mancano dati direttamente rilevanti per questo mercato; la valutazione va interpretata con prudenza.', cap: missing.length > 0 ? 'LOW' : null };
  return { teamHistory: { home, away }, components, marketRelevance };
}

export const TOP_5_BACKTEST_KEY = 'TOP_5';
export const TOP_5_COMPETITIONS = ['Serie A', 'Premier League', 'La Liga', 'Bundesliga', 'Ligue 1'] as const;

/**
 * Chiave di mercato statistico prefissata: `<domain>_<over|under>_<linea>`.
 * Gruppi: [1]=domain, [2]=side, [3]=linea. Case-insensitive, linea con `.` o `,`.
 * Estratta da 3 letterali identici (l'ordine delle alternative e' irrilevante:
 * i prefissi sono distinti). NB: esiste un 4o uso in getActualStatOutcome piu'
 * stretto di proposito (solo `.`, case-sensitive) su input gia' normalizzato:
 * NON usa questa costante per non allargarne il comportamento.
 */
const STAT_MARKET_KEY_RE = /^(shots_total|shots_home|shots_away|sot_total|corners|yellow|fouls|cards_total)_(over|under)_([0-9]+(?:[.,][0-9]+)?)$/i;

export interface Top5CompetitionSummary {
  competition: string;
  betsPlaced: number;
  betsWon: number;
  totalStaked: number;
  netProfit: number;
  roi: number;
  winRate: number;
  averageClv: number | null;
  positiveClvRate: number | null;
}

export interface Top5BacktestAggregate {
  totalBets: number;
  winRate: number;
  totalStaked: number;
  profitLoss: number;
  roi: number;
  averageClv: number | null;
  positiveClvRate: number | null;
  bestCompetition: string | null;
  worstCompetition: string | null;
  byCompetition: Top5CompetitionSummary[];
}

export const isTop5BacktestRequest = (competition: string): boolean => {
  const value = String(competition ?? '').trim().toLowerCase();
  return value === TOP_5_BACKTEST_KEY.toLowerCase() || value === 'top 5' || value === 'top 5 campionati';
};

export function mergeBacktestProbabilityMetrics(metrics: BacktestProbabilityMetrics[]): BacktestProbabilityMetrics | undefined {
  if (!metrics.length) return undefined;
  const byFamily: BacktestProbabilityMetrics['byFamily'] = {};
  for (const family of new Set(metrics.flatMap((item) => Object.keys(item.byFamily)))) {
    const rows = metrics.map((item) => item.byFamily[family]).filter(Boolean);
    const nObservations = rows.reduce((sum, item) => sum + item.nObservations, 0);
    byFamily[family] = {
      nMatches: rows.reduce((sum, item) => sum + item.nMatches, 0), nObservations,
      brierScore: nObservations ? rows.reduce((sum, item) => sum + item.brierScore * item.nObservations, 0) / nObservations : 0,
      logLoss: nObservations ? rows.reduce((sum, item) => sum + item.logLoss * item.nObservations, 0) / nObservations : 0,
    };
  }
  return { scope: 'all_common_forecasts', primaryFamily: 'goals', ...byFamily.goals, byFamily };
}

export function buildTop5BacktestAggregate(results: Array<Record<string, any>>): Top5BacktestAggregate {
  const byCompetition: Top5CompetitionSummary[] = (results ?? []).map((result) => {
    const betsPlaced = Number(result?.betsPlaced ?? result?.summary?.totalBetsPlaced ?? 0);
    const betsWon = Number(result?.betsWon ?? result?.summary?.totalBetsWon ?? 0);
    const totalStaked = Number(result?.totalStaked ?? result?.summary?.totalStaked ?? 0);
    const netProfit = Number(result?.netProfit ?? result?.summary?.totalNetProfit ?? 0);
    return {
      competition: String(result?.competition ?? 'unknown'),
      betsPlaced,
      betsWon,
      totalStaked,
      netProfit,
      roi: Number((totalStaked > 0 ? (netProfit / totalStaked) * 100 : Number(result?.roi ?? result?.summary?.roi ?? 0)).toFixed(2)),
      winRate: Number((betsPlaced > 0 ? (betsWon / betsPlaced) * 100 : Number(result?.winRate ?? result?.summary?.winRate ?? 0)).toFixed(2)),
      averageClv: Number.isFinite(Number(result?.averageClv)) ? Number(result.averageClv) : null,
      positiveClvRate: Number.isFinite(Number(result?.positiveClvRate)) ? Number(result.positiveClvRate) : null,
    };
  });

  const totalBets = byCompetition.reduce((sum, item) => sum + item.betsPlaced, 0);
  const betsWon = byCompetition.reduce((sum, item) => sum + item.betsWon, 0);
  const totalStaked = byCompetition.reduce((sum, item) => sum + item.totalStaked, 0);
  const profitLoss = byCompetition.reduce((sum, item) => sum + item.netProfit, 0);
  const clvRows = byCompetition.filter((item) => item.averageClv !== null);
  const positiveClvRows = byCompetition.filter((item) => item.positiveClvRate !== null);
  const ranked = [...byCompetition].sort((a, b) => b.roi - a.roi);

  return {
    totalBets,
    winRate: Number((totalBets > 0 ? (betsWon / totalBets) * 100 : 0).toFixed(2)),
    totalStaked: Number(totalStaked.toFixed(2)),
    profitLoss: Number(profitLoss.toFixed(2)),
    roi: Number((totalStaked > 0 ? (profitLoss / totalStaked) * 100 : 0).toFixed(2)),
    averageClv: clvRows.length > 0
      ? Number((
        clvRows.reduce((sum, item) => sum + Number(item.averageClv) * item.betsPlaced, 0) /
        Math.max(1, clvRows.reduce((sum, item) => sum + item.betsPlaced, 0))
      ).toFixed(3))
      : null,
    positiveClvRate: positiveClvRows.length > 0
      ? Number((
        positiveClvRows.reduce((sum, item) => sum + Number(item.positiveClvRate) * item.betsPlaced, 0) /
        Math.max(1, positiveClvRows.reduce((sum, item) => sum + item.betsPlaced, 0))
      ).toFixed(2))
      : null,
    bestCompetition: ranked[0]?.competition ?? null,
    worstCompetition: ranked[ranked.length - 1]?.competition ?? null,
    byCompetition,
  };
}

export interface PredictionRequest {
  homeTeamId: string;
  awayTeamId: string;
  matchId?: string;
  competition?: string;
  season?: string;
  referee?: string;
  competitiveness?: number;
  isDerby?: boolean;
  isHighStakes?: boolean;
  bookmakerOdds?: Record<string, number>;
  bookmakerBySelection?: Record<string, string>;
  oddsSource?: string;
  homeFormIndex?: number;
  awayFormIndex?: number;
  homeObjectiveIndex?: number;
  awayObjectiveIndex?: number;
  homeRestDays?: number;
  awayRestDays?: number;
  homeRecentMatchesCount?: number;
  awayRecentMatchesCount?: number;
  homeSuspensions?: number;
  awaySuspensions?: number;
  homeRecentRedCards?: number;
  awayRecentRedCards?: number;
  homeDiffidati?: number;
  awayDiffidati?: number;
  homeKeyAbsences?: number;
  awayKeyAbsences?: number;
  /**
   * Giocatori assenti (player_id o nome, case-insensitive) per
   * l'aggiustamento xG da formazione (n.4). Vengono incrociati con la
   * tabella players della squadra.
   */
  homeAbsentPlayers?: string[];
  awayAbsentPlayers?: string[];
}

export type ResearchFixtureSnapshot = {
  source: 'football-data.org'; providerMatchId: string | number; matchId: string; kickoffAt: string;
  homeTeamId: string; awayTeamId: string; competition: string; season: string; acquiredAt: string;
  providerLastUpdated: string | null; publicationAt: null; mappingSha256: string; observationId: string; attemptId: string; maxAgeSeconds: number;
};

/** Validate a collector-only fixture projection before it can affect context. */
export function researchFixtureProjection(request: PredictionRequest, options: PredictionExecutionOptions, match: any, asOf: string, now = Date.now()): any {
  const s = options.researchFixtureSnapshot;
  if (s === undefined) return match;
  if (!s || typeof s !== 'object' || Array.isArray(s)) throw new Error('research_fixture_snapshot_invalid');
  const timestamp = (v: unknown): number => {
    if (typeof v !== 'string') return NaN;
    const p = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/i.exec(v);
    if (!p) return NaN;
    const [year, month, day, hour, minute, second] = p.slice(1).map(Number);
    const date = new Date(Date.UTC(year, month - 1, day));
    if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day || hour > 23 || minute > 59 || second > 59) return NaN;
    return Date.parse(v);
  };
  const acquired = timestamp(s.acquiredAt), kickoff = timestamp(s.kickoffAt), at = timestamp(asOf);
  const uuid = (v: unknown) => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
  const claim = options.prospectiveCollection;
  if (options.prospectiveOrigin !== 'prospective_a' || options.recordAudit !== false || options.sharedOdds || !claim
    || !/^[A-Za-z0-9._-]{1,128}$/.test(claim.protocolId ?? '') || !/^[a-f0-9]{64}$/.test(claim.manifestSha256 ?? '') || !uuid(claim.claimId)
    || s.source !== 'football-data.org' || !/^[1-9]\d*$/.test(String(s.providerMatchId)) || !Number.isSafeInteger(Number(s.providerMatchId))
    || !uuid(s.observationId) || !uuid(s.attemptId) || !/^[a-f0-9]{64}$/.test(s.mappingSha256 ?? '') || s.publicationAt !== null
    || (s.providerLastUpdated !== null && !Number.isFinite(timestamp(s.providerLastUpdated)))
    || !Number.isInteger(s.maxAgeSeconds) || s.maxAgeSeconds < 60 || s.maxAgeSeconds > 86400
    || !Number.isFinite(acquired) || !Number.isFinite(kickoff) || !Number.isFinite(at) || at > now || now - at > 300000
    || acquired > at || at - acquired > s.maxAgeSeconds * 1000 || now - acquired > s.maxAgeSeconds * 1000
    || now < kickoff - 24 * 3600000 || now > kickoff - 3600000
    || !match || match.source !== 'understat' || !/^understat_[1-9]\d*$/.test(String(match.match_id ?? ''))
    || String(match.source_match_id) !== String(match.match_id).slice(10)
    || match.match_id !== request.matchId || s.matchId !== request.matchId
    || match.home_team_id !== request.homeTeamId || match.away_team_id !== request.awayTeamId
    || s.homeTeamId !== request.homeTeamId || s.awayTeamId !== request.awayTeamId || request.homeTeamId === request.awayTeamId
    || !request.competition || !request.season || match.competition !== request.competition || match.season !== request.season
    || s.competition !== request.competition || s.season !== request.season
    || !Object.prototype.hasOwnProperty.call(match, 'home_goals') || !Object.prototype.hasOwnProperty.call(match, 'away_goals')
    || match.home_goals != null || match.away_goals != null)
    throw new Error('research_fixture_snapshot_invalid');
  return { ...match, date: new Date(kickoff).toISOString() };
}

export interface PredictionExecutionOptions {
  /** Read-only display of the same upstream sporting probabilities, without market analysis. */
  sportingViewOnly?: boolean;
  /** Skip only the optional prospective recorder, without changing inference. */
  suppressProspective?: boolean;
  /** Attribution only; does not change the prediction. Unspecified calls are internal. */
  prospectiveOrigin?: 'direct_a' | 'shared_ac' | 'internal' | 'prospective_a';
  /** Recording acknowledgement for the optional research collector; never changes output. */
  onProspectiveRecord?: (receipt: ModelAProspectiveReceipt) => void;
  /** Durable research claim attribution; has no role in probabilities or betting decisions. */
  prospectiveCollection?: { protocolId: string; manifestSha256: string; claimId: string };
  /** Frozen alternate calendar evidence; only the claimed prospective collector may supply it. */
  researchFixtureSnapshot?: ResearchFixtureSnapshot;
  /** Operational snapshot time; this does not refit models or reconstruct a historical model. */
  asOf?: string;
  /** Nightly already archives its immutable input and decisions. */
  recordAudit?: boolean;
  /** Authoritative real prices shared with the Challenger; no quote provider is called here. */
  sharedOdds?: SharedPredictionOdds;
  /** Internal, per-fixture scope for evaluating several price sheets against the same tuning. */
  recommendationTuningScope?: Map<string, Promise<AdaptiveEngineTuningProfile>>;
}

export function resolvePredictionRefereeName(requestReferee: unknown, persistedReferee: unknown): string | null {
  const requested = String(requestReferee ?? '').trim();
  if (requested) return requested;
  const persisted = String(persistedReferee ?? '').trim();
  return persisted || null;
}

/**
 * Le probabilita player-prop sono condizionate alla validita della giocata
 * (giocatore impiegato secondo il regolamento del bookmaker). La probabilita
 * di titolarita resta un filtro/confidence signal e non viene trasformata nel
 * complemento automatico dell'under, che produrrebbe falsi value bet.
 */
export function conditionalPlayerPropOverProbability(baseOver: number): number {
  return clamp(baseOver, 0, 1);
}

export function buildOperationalLineupStatusMap(
  rows: any[],
  players: any[],
): Map<string, { status: string; probability: number | null }> {
  const officialTeamIds = completeOfficialTeamIds(rows);
  const byPlayer = new Map((rows ?? []).map((row: any) => [String(row.player_id), row]));
  return new Map((players ?? []).map((player: any) => {
    const playerId = String(player?.player_id ?? player?.playerId ?? '');
    const teamId = String(player?.team_id ?? player?.teamId ?? '');
    const row: any = byPlayer.get(playerId);
    if (officialTeamIds.has(teamId)) {
      const confirmedStarter = String(row?.status ?? '') === 'confirmed_starter';
      return [playerId, {
        status: confirmedStarter ? 'confirmed_starter' : 'confirmed_bench',
        probability: confirmedStarter ? 1 : 0,
      }];
    }
    return [playerId, {
      status: String(row?.status ?? 'modelled'),
      probability: row?.probability === null || row?.probability === undefined ? null : Number(row.probability),
    }];
  }).filter(([playerId]) => Boolean(playerId)) as Array<[string, { status: string; probability: number | null }]>);
}

/** Starter evidence is scoped to the queried match, team and prediction time. */
export function playerShotStarterEvidence(rows: any[], matchId: string | undefined, teamIds: string[], asOf: string): Set<string> {
  const cutoff = Date.parse(asOf);
  const teams = new Set(teamIds);
  const statuses = new Map<string, boolean>();
  if (!matchId || !Number.isFinite(cutoff)) return new Set();
  for (const row of rows ?? []) {
    const playerId = String(row?.player_id ?? '').trim();
    const teamId = String(row?.team_id ?? '').trim();
    if (!playerId || !teams.has(teamId) || (row?.match_id != null && String(row.match_id) !== matchId)) continue;
    const fetchedAt = String(row?.fetched_at ?? '').trim();
    const timestamp = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i.exec(fetchedAt);
    if (!timestamp) continue;
    const [year, month, day, hour, minute, second] = timestamp.slice(1).map(Number);
    const calendar = new Date(Date.UTC(year, month - 1, day));
    const observed = Date.parse(fetchedAt);
    if (calendar.getUTCFullYear() !== year || calendar.getUTCMonth() !== month - 1 || calendar.getUTCDate() !== day
      || hour > 23 || minute > 59 || second > 59 || !Number.isFinite(observed) || observed > cutoff) continue;
    const key = `${teamId}\u0000${playerId}`;
    const starter = /^(confirmed|predicted)_starter$/.test(String(row?.status ?? ''));
    // Conflicting duplicate rows do not establish starter status.
    statuses.set(key, (statuses.get(key) ?? true) && starter);
  }
  return new Set([...statuses].filter(([, starter]) => starter).map(([key]) => key));
}

export function mergeSnapshotRoster(
  activePlayers: any[],
  snapshotPlayers: any[],
  lineupRows: any[],
  teamId: string,
): any[] {
  const activeIds = new Set((activePlayers ?? [])
    .map((player: any) => String(player?.player_id ?? player?.playerId ?? ''))
    .filter(Boolean));
  const teamRows = (lineupRows ?? []).filter((row: any) => String(row?.team_id ?? '') === teamId);
  const snapshotIds = new Set(teamRows
    .map((row: any) => String(row?.player_id ?? ''))
    .filter(Boolean));
  const hasRosterSnapshot = teamRows.some((row: any) =>
    /^(predicted|confirmed)_(starter|bench)$/.test(String(row?.status ?? '')));
  const byId = new Map<string, any>();
  for (const player of [...(activePlayers ?? []), ...(snapshotPlayers ?? [])]) {
    const playerId = String(player?.player_id ?? player?.playerId ?? '');
    if (playerId) byId.set(playerId, player);
  }
  return [...byId.values()].filter((player: any) => {
    const playerId = String(player?.player_id ?? player?.playerId ?? '');
    // Se esiste una fotografia completa della rosa pre-partita, quella e la
    // fonte temporale: non aggiungere giocatori arrivati dopo. Con sole righe
    // di indisponibilita, invece, mantieni il roster attivo come fallback.
    return hasRosterSnapshot ? snapshotIds.has(playerId) : activeIds.has(playerId) || snapshotIds.has(playerId);
  }).map((player: any) => ({ ...player, team_id: teamId }));
}

export interface AnalysisFactors {
  homeAdvantageIndex: number;
  formDelta: number;
  motivationDelta: number;
  restDelta: number;
  scheduleLoadDelta: number;
  suspensionsDelta: number;
  disciplinaryDelta: number;
  atRiskPlayersDelta: number;
  competitiveness: number;
  statSampleStrength: number;
  shotsReliability: number;
  cornersReliability: number;
  disciplineReliability: number;
  expectedCards?: number;
  expectedFouls?: number;
  refereeAvgYellow?: number;
  refereeAvgFouls?: number;
  refereeSampleSize?: number;
  leagueAvgYellow?: number;
  leagueAvgFouls?: number;
  disciplinaryRiskScore?: number;
  isDerby?: boolean;
  highStakes?: boolean;
  notes: string[];
}

export interface BestValueOpportunityExplanation {
  selection: string;
  selectionLabel: string;
  marketName: string;
  marketTier: string;
  bookmakerOdds: number;
  bookmakerName?: string;
  ourProbability: number;
  impliedProbability: number;
  expectedValue: number;
  edge: number;
  edgeNoVig?: number;
  kellyFraction: number;
  suggestedStakePercent: number;
  confidence: 'HIGH' | 'MEDIUM' | 'LOW';
  score: number;
  marketCategory?: string;
  selectionFamily?: string;
  uncertaintyFactor?: number;
  riskPenalty?: number;
  rankingScore?: number;
  logGrowth?: number;
  dataWarnings?: string[];
  rejectionCodes?: string[];
  rejectionReasons?: string[];
  riskReasons?: string[];
  mainReason?: string;
  slateStatus?: 'recommended' | 'skipped' | 'not_evaluated';
  slateSkipReason?: string;
  bestBetStatus?: SingleMatchBetStatus;
  bestBetReason?: string;
  bestBetDecision?: SingleMatchBetDecision;
  bestBetAlternatives?: SingleMatchBetDecision['comparedAlternatives'];
  riskAdjustedBestScore?: number;
  humanSummary: string;
  humanReasons: string[];
  reasons: string[];
  factorBreakdown: {
    baseModelScore: number;
    contextualScore: number;
    totalScore: number;
  };
}

interface BestSingleMatchExplanationResult {
  bestValueOpportunity: BestValueOpportunityExplanation | null;
  bestBetDecision: SingleMatchBetDecision;
  bestBetAlternatives: SingleMatchBetDecision['comparedAlternatives'];
  bestBetStatus: SingleMatchBetStatus;
  bestBetReason: string;
  riskAdjustedBestScore: number;
}

export interface PredictionResponse {
  canonicalRecommendation?: CanonicalRecommendationPacket<BetOpportunity | BestValueOpportunityExplanation>;
  algorithmVersion: string;
  rankingVersion: string;
  backtestEngineVersion: string;
  matchId: string;
  competition?: string;
  homeTeam: string;
  awayTeam: string;
  probabilities: FullMatchProbabilities;
  valueOpportunities: BetOpportunity[];
  comboBets?: ComboBetOpportunity[];
  speculativeOpportunities?: BetOpportunity[];
  bestValueOpportunity?: BestValueOpportunityExplanation | null;
  bestBetDecision?: SingleMatchBetDecision;
  bestBetAlternatives?: SingleMatchBetDecision['comparedAlternatives'];
  bestBetStatus?: SingleMatchBetStatus;
  bestBetReason?: string;
  riskAdjustedBestScore?: number;
  playerPropWarnings?: string[];
  analysisFactors?: AnalysisFactors;
  modelConfidence: number;
  richnessScore?: number;
  historicalCoverage?: {
    home: any | null;
    away: any | null;
    matchCoveragePercent: number | null;
    rawMatchCoveragePercent?: number | null;
  };
  dataQuality?: {
    teamHistory: { home: any | null; away: any | null };
    components: Record<string, { available: boolean | null; label: string; detail: string }>;
    marketRelevance: { required: string[]; missing: string[]; note: string; cap: string | null };
  };
  /** Incertezza dei parametri del modello (0-1) dal bootstrap (n.7). */
  modelUncertainty?: number;
  /** Correzioni xG applicate dalle assenze player-level (n.4); presente solo se richieste. */
  lineupXgAdjustments?: { home: LineupXgAdjustment; away: LineupXgAdjustment };
  computedAt: Date;
}

export interface CompletedMatchLearningReview {
  reviewType: 'model_confirmed' | 'ranking_error' | 'filter_rejection' | 'no_actionable_signal';
  reviewSource: 'historical_bookmaker_snapshot' | 'model_estimated_replay';
  learningWeight: number;
  clvLearningSignal?: 'positive_clv_won' | 'positive_clv_lost' | 'negative_clv_won' | 'negative_clv_lost' | 'missing_clv';
  clvAdjustedLearningWeight?: number;
  outcomeVsMarketAssessment?: 'good_process_good_result' | 'good_process_bad_result' | 'bad_process_good_result' | 'bad_process_bad_result' | 'unknown_clv';
  clvProcessScore?: number;
  headline: string;
  humanSummary: string;
  lessons: string[];
  recommendedSelection: {
    selection: string;
    selectionLabel: string;
    marketName: string;
    bookmakerOdds: number;
    result: 'WON' | 'LOST' | 'VOID' | 'UNKNOWN';
  } | null;
  missedWinningSelection: {
    selection: string;
    selectionLabel: string;
    marketName: string;
    bookmakerOdds: number | null;
    result: 'WON' | 'LOST' | 'VOID';
    wasAlreadyValueBet: boolean;
    diagnostics: SelectionDiagnostics;
  } | null;
}

type BudgetBetSummary = {
  totalBets: number;
  totalStaked: number;
  totalWon: number;
  totalLost: number;
  totalReturned: number;
  totalProfit: number;
  settledStaked: number;
  settledCount: number;
  wonCount: number;
  winRate: number;
  roi: number;
};

type PlayerPropDiagnostics = {
  playerId: string;
  playerName: string;
  teamName?: string;
  marketType: 'player_shots' | 'player_shots_ot' | 'player_yellow_cards' | 'player_goals';
  line: number;
  expectedMinutes: number;
  sampleSize: number;
  playerConfidence: 'HIGH' | 'MEDIUM' | 'LOW';
  lineupProbability: number;
  lineupTier: 'probable_starter' | 'ballotaggio' | 'uncertain' | 'confirmed_starter' | 'confirmed_bench' | 'unavailable';
  lineupStatus: string;
  dataWarnings: string[];
};

type PlayerPropBuildResult = {
  odds: Record<string, number>;
  bookmakerBySelection: Record<string, string>;
  probabilities: Record<string, number>;
  marketNames: Record<string, string>;
  diagnostics: Record<string, PlayerPropDiagnostics>;
  warnings: string[];
};

// Exported for narrow smoke tests so key normalization/enrichment stays type-safe and refactor-safe.
export function enrichFlatProbabilitiesInternal(flat: Record<string, number>): void {
  const p1 = flat['homeWin'] || 0;
  const px = flat['draw'] || 0;
  const p2 = flat['awayWin'] || 0;

  if (p1 + p2 > 0) {
    flat['dnb_home'] = p1 / (p1 + p2);
    flat['dnb_away'] = p2 / (p1 + p2);
  }
  flat['double_chance_1x'] = p1 + px;
  flat['double_chance_x2'] = p2 + px;
  flat['double_chance_12'] = p1 + p2;
}

// Exported for narrow smoke tests so odds-key mappings fail at compile time if renamed or removed.
export function alignOddsKeysInternal(odds: Record<string, number>): Record<string, number> {
  const aligned: Record<string, number> = {};

  const domainMap: Record<string, string> = {
    shots_total: 'shots',
    shots_home: 'shotsHome',
    shots_away: 'shotsAway',
    sot_total: 'shotsOT',
    corners: 'corners',
    yellow: 'yellow',
    fouls: 'fouls',
    cards_total: 'cardsTotal',
  };

  for (const [key, val] of Object.entries(odds)) {
    if (!Number.isFinite(val) || val <= 1) continue;

    const m = key.match(STAT_MARKET_KEY_RE);
    if (m) {
      const domain = domainMap[m[1].toLowerCase()] ?? m[1];
      const side = m[2].charAt(0).toUpperCase() + m[2].slice(1);
      const lineKey = m[3].replace(/[.,]/g, '');
      const camelKey = `${domain}${side}${lineKey}`;
      aligned[camelKey] = val;
      aligned[key] = val;
      continue;
    }

    const normalizedKey = key.toLowerCase()
      .replace(/_([a-z0-9])/g, (_, l) => l.toUpperCase())
      .replace(/[.\s]/g, '');
    aligned[normalizedKey] = val;
    aligned[key] = val;
  }

  return aligned;
}

export function summarizeBudgetBetsInternal(allBets: any[]): BudgetBetSummary {
  let totalStaked = 0;
  let totalWon = 0;
  let totalLost = 0;
  let totalReturned = 0;
  let totalProfit = 0;
  let settledStaked = 0;
  let settledCount = 0;
  let wonCount = 0;

  for (const bet of allBets) {
    const status = String(bet?.status ?? '').trim().toUpperCase();
    const stake = Number(bet?.stake ?? 0) || 0;
    const returnAmount = Number(bet?.return_amount ?? 0) || 0;
    const profit = Number(bet?.profit ?? 0) || 0;

    totalStaked += stake;

    if (status === 'WON') {
      totalWon += returnAmount;
      totalReturned += returnAmount;
      settledCount += 1;
      wonCount += 1;
      totalProfit += profit;
      settledStaked += stake;
      continue;
    }

    if (status === 'LOST') {
      totalLost += stake;
      settledCount += 1;
      totalProfit += profit;
      settledStaked += stake;
      continue;
    }

    if (status === 'VOID') {
      totalReturned += returnAmount;
      totalProfit += profit;
      settledStaked += stake;
    }
  }

  return {
    totalBets: allBets.length,
    totalStaked,
    totalWon,
    totalLost,
    totalReturned,
    totalProfit,
    settledStaked,
    settledCount,
    wonCount,
    winRate: settledCount > 0 ? (wonCount / settledCount) * 100 : 0,
    roi: settledStaked > 0 ? (totalProfit / settledStaked) * 100 : 0,
  };
}

export class CalibrationProfileUnavailableError extends Error {
  readonly code = 'CALIBRATION_PROFILE_UNAVAILABLE';

  constructor(readonly competition: string, readonly reason: string) {
    super(`Existing calibration profile required for ${competition}: ${reason}`);
    this.name = 'CalibrationProfileUnavailableError';
  }
}

export class PredictionService {
  private allowCalibrationRebuild: boolean;
  private models: Map<string, DixonColesModel> = new Map();
  private modelLoads: Map<string, Promise<DixonColesModel>> = new Map();
  /** Modello Poisson-xG per competizione (partner dell'ensemble). null = non disponibile → ensemble no-op. */
  private poissonModels: Map<string, PoissonXgModel | null> = new Map();
  private modelParameterSources = new WeakMap<DixonColesModel | PoissonXgModel, ReturnType<typeof modelAParameterSourceMetadata>>();
  private engine: ValueBettingEngine;
  private backtester: BacktestingEngine;
  private db: DatabaseService;
  private contextBuilder: PredictionContextBuilder;
  private playerCardsModel: PlayerCardsModel;
  private adaptiveTuningService: AdaptiveTuningService;
  private understat: Pick<UnderstatScraper, 'getMatchDetails'>;
  private adaptiveTuningCache: Map<string, { expiresAt: number; profile: AdaptiveEngineTuningProfile }> = new Map();
  private adaptiveTuningLoads: Map<string, Promise<AdaptiveEngineTuningProfile>> = new Map();
  private calibrationCache: Map<string, {
    expiresAt: number;
    points: Array<{ x: number; y: number }>;
    observations: number;
    byFamily: Record<string, FamilyCalibrationCurve>;
    blendWeights: Record<string, { modelWeight: number; sampleSize: number }>;
  }> = new Map();
  private calibrationLoads: Map<string, Promise<CalibrationProfile>> = new Map();
  private calibrationGenerations = new Map<string, number>();
  private calibrationCacheWarningLogged = false;
  private calibrationInputs = new Map<string, {
    expiresAt: number;
    rows: any[];
    odds: Record<string, { odds: Record<string, number>; closingOdds?: Record<string, number> }>;
  }>();
  private calibrationInputLoads = new Map<string, Promise<{
    rows: any[];
    odds: Record<string, { odds: Record<string, number>; closingOdds?: Record<string, number> }>;
  }>>();

  constructor(db: DatabaseService, understat: Pick<UnderstatScraper, 'getMatchDetails'> = new UnderstatScraper(), options: { allowCalibrationRebuild?: boolean } = {}) {
    this.db = db;
    this.allowCalibrationRebuild = options.allowCalibrationRebuild !== false;
    startModelAProspectiveRecovery(db);
    this.engine = new ValueBettingEngine();
    this.backtester = new BacktestingEngine();
    this.contextBuilder = new PredictionContextBuilder();
    this.playerCardsModel = new PlayerCardsModel();
    this.adaptiveTuningService = new AdaptiveTuningService();
    this.understat = understat;
  }

  private normalizeReplayOdds(input?: Record<string, number>): Record<string, number> {
    return Object.entries(input ?? {}).reduce((acc, [selection, odds]) => {
      const value = Number(odds);
      if (Number.isFinite(value) && value > 1) {
        acc[selection] = Number(value.toFixed(2));
      }
      return acc;
    }, {} as Record<string, number>);
  }

  private buildEmptyAdaptiveTuningProfile(): AdaptiveEngineTuningProfile {
    return {
      source: 'learning_reviews',
      generatedAt: new Date().toISOString(),
      totalReviews: 0,
      categories: {},
      selectionFamilies: {},
    };
  }

  private getAdaptiveTuningCacheKey(competition?: string): string {
    const normalized = String(competition ?? '').trim().toLowerCase();
    return normalized || 'all';
  }

  private getCalibrationCacheKey(competition?: string): string {
    const normalized = String(competition ?? '').trim().toLowerCase();
    return normalized || 'all';
  }

  private invalidateAdaptiveTuning(competition?: string): void {
    const scopedKey = this.getAdaptiveTuningCacheKey(competition);
    this.adaptiveTuningCache.delete(scopedKey);
    if (scopedKey !== 'all') {
      this.adaptiveTuningCache.delete('all');
    }
  }

  private didSelectionWinInRow(selection: string, row: any): boolean | null {
    if (row?.home_goals == null || row?.away_goals == null) return null;
    const h = Number(row?.home_goals);
    const a = Number(row?.away_goals);
    if (!Number.isFinite(h) || !Number.isFinite(a)) return null;

    const total = h + a;
    const s = String(selection ?? '').trim();
    const lower = s.toLowerCase();

    if (lower === 'homewin') return h > a;
    if (lower === 'draw') return h === a;
    if (lower === 'awaywin') return a > h;
    if (lower === 'btts') return h > 0 && a > 0;
    if (lower === 'bttsno') return h === 0 || a === 0;
    if (lower === 'double_chance_1x') return h >= a;
    if (lower === 'double_chance_x2') return a >= h;
    if (lower === 'double_chance_12') return h !== a;
    if (lower === 'dnb_home') return h === a ? null : h > a;
    if (lower === 'dnb_away') return h === a ? null : a > h;

    const mGoal = lower.match(/^(over|under)(0[5]|1[5]|2[5]|3[5]|4[5])$/);
    if (mGoal) {
      const side = mGoal[1];
      const line = Number(`${mGoal[2][0]}.${mGoal[2][1]}`);
      return side === 'over' ? total > line : total <= line;
    }

    const mCards = lower.match(/^cardstotal(over|under)(\d{2,3})$/);
    if (mCards) {
      const values = ['home_yellow_cards', 'away_yellow_cards', 'home_red_cards', 'away_red_cards']
        .map((column) => observedMarketCount(row[column]) ?? NaN);
      if (values.some((value) => !Number.isFinite(value) || value < 0)) return null;
      const totalPoints = bookingPoints(values[0] + values[1], values[2] + values[3]);
      const line = Number(mCards[2]) / 10;
      return mCards[1] === 'over' ? totalPoints > line : totalPoints < line;
    }

    // Totali match dei mercati statistici (linee .5: l'ultima cifra è il decimale)
    const mStat = lower.match(/^(shotsot|shots|yellow|fouls|corners)(over|under)(\d{2,3})$/);
    if (mStat) {
      const statColumns: Record<string, [string, string]> = {
        shots: ['home_shots', 'away_shots'],
        shotsot: ['home_shots_on_target', 'away_shots_on_target'],
        yellow: ['home_yellow_cards', 'away_yellow_cards'],
        fouls: ['home_fouls', 'away_fouls'],
        corners: ['home_corners', 'away_corners'],
      };
      const [homeCol, awayCol] = statColumns[mStat[1]];
      if (row?.[homeCol] == null || row?.[awayCol] == null) return null;
      const homeVal = observedMarketCount(row[homeCol]) ?? NaN;
      const awayVal = observedMarketCount(row[awayCol]) ?? NaN;
      if (!Number.isFinite(homeVal) || !Number.isFinite(awayVal) || homeVal < 0 || awayVal < 0) return null;
      const statLine = Number(mStat[3]) / 10;
      const statTotal = homeVal + awayVal;
      return mStat[2] === 'over' ? statTotal > statLine : statTotal < statLine;
    }

    return null;
  }

  private async getCalibrationProfile(
    competition?: string,
    forceRefresh = false,
    asOf?: Date,
  ): Promise<CalibrationProfile> {
    const loadKey = `${this.getCalibrationCacheKey(competition)}:${asOf?.toISOString() ?? 'live'}:${forceRefresh ? 'refresh' : 'cached'}`;
    const pending = this.calibrationLoads.get(loadKey);
    if (pending) return pending;

    const load = this.loadCalibrationProfile(competition, forceRefresh, asOf);
    this.calibrationLoads.set(loadKey, load);
    try {
      return await load;
    } finally {
      if (this.calibrationLoads.get(loadKey) === load) this.calibrationLoads.delete(loadKey);
    }
  }

  private async loadCalibrationProfile(
    competition?: string,
    forceRefresh = false,
    asOf?: Date,
  ): Promise<CalibrationProfile> {
    const competitionKey = this.getCalibrationCacheKey(competition);
    if (this.allowCalibrationRebuild === false && forceRefresh) {
      throw new CalibrationProfileUnavailableError(competitionKey, 'refresh_forbidden');
    }
    const generation = this.calibrationGenerations.get(competitionKey) ?? 0;
    const cacheKey = `${competitionKey}:${asOf?.toISOString() ?? 'live'}`;
    const now = Date.now();
    for (const [key, entry] of this.calibrationCache) {
      if (entry.expiresAt <= now) this.calibrationCache.delete(key);
    }
    const cached = this.calibrationCache.get(cacheKey);
    if (this.allowCalibrationRebuild !== false && !forceRefresh && cached && cached.expiresAt > now) {
      this.calibrationCache.delete(cacheKey);
      this.calibrationCache.set(cacheKey, cached);
      return {
        calibrationPoints: cached.points,
        nObservations: cached.observations,
        byFamily: cached.byFamily,
        learnedBlendWeights: cached.blendWeights,
      };
    }

    // Strict callers recheck the exact persisted key after any external import.
    const { rows, odds: historicalOdds } = await this.loadCalibrationInputs(competition, forceRefresh || this.allowCalibrationRebuild === false);
    const matches = this.mapCompletedMatches(rows);
    const cutoff = asOf ?? new Date(now);
    let persistentKey: string | null = null;
    let unavailableReason = 'persistence_unavailable';
    if (typeof this.db.getCalibrationProfileCache === 'function' && typeof this.db.saveCalibrationProfileCache === 'function') {
      try {
        const eligible = matches.filter((match) => match.date.getTime() + HISTORICAL_RESULT_DELAY_MS <= cutoff.getTime());
        const eligibleIds = new Set(eligible.map((match) => match.matchId));
        persistentKey = calibrationProfileFingerprint({
          competition: competitionKey,
          // Include label rows as well as model inputs, preserving ordering and missing values.
          rows: rows.filter((row: any) => eligibleIds.has(String(row.match_id))),
          odds: eligible.map((match) => [match.matchId, historicalOdds[match.matchId]?.odds ?? null]),
        }, { predictionConfig, predictionEngineConfig });
        if (!forceRefresh) {
          const stored = await this.db.getCalibrationProfileCache(persistentKey);
          const profile = stored && decodeCalibrationProfile(stored.payloadJson, stored.payloadSha256);
          unavailableReason = stored ? 'invalid_profile' : 'cache_miss';
          if (profile) {
            this.rememberCalibrationProfile(cacheKey, competitionKey, generation, now, profile);
            return profile;
          }
        }
      } catch {
        unavailableReason = 'cache_read_error';
        if (this.allowCalibrationRebuild !== false) this.warnCalibrationCacheUnavailable();
      }
    }
    if (this.allowCalibrationRebuild === false) {
      throw new CalibrationProfileUnavailableError(competitionKey, unavailableReason);
    }
    const forecasts = await buildChronologicalForecastsAsync(matches, {
      asOf: cutoff,
      createPredictor: (past, referenceDate) => {
        const historicalModel = new DixonColesModel();
        const teams = [...new Set(past.flatMap((match) => [match.homeTeamId, match.awayTeamId]))];
        historicalModel.setParams(this.applyHomeAdvantageScale(
          historicalModel.fitModel(past, teams, 280, 0.04, { referenceDate }),
        ));
        const poisson = new PoissonXgModel();
        poisson.fit(past);
        return (target, availablePast) => {
          const context = this.backtester.buildAsOfPredictionContext(target, availablePast);
          const prepared = prepareSharedForecast(historicalModel,
            target.homeTeamId, target.awayTeamId,
            context.homeXG, context.awayXG, context.supplementaryData,
          );
          const { flatProbabilities: flat } = finishSharedForecast(prepared, poisson, predictionEngineConfig.ensemble);
          this.enrichFlatProbabilities(flat);
          applyModelAOneXTwoForm(flat, historicalModel, prepared, poisson, predictionEngineConfig.ensemble,
            context.homeXG, context.awayXG,
            historicalModelAFormAdjustments(target, availablePast, context.supplementaryData?.competitiveness));
          const supp = context.supplementaryData ?? {};
          if (!this.shouldEnableStatMarkets(supp)
            || !this.shouldEnableStatMarkets(supp, ['sampleSizeShots', 'sampleSizeShotsOT'])) {
            for (const key of Object.keys(flat)) if (/^shotsOT/i.test(key)) delete flat[key];
          }
          return flat;
        };
      },
    });

    // ---- Passata 1: replay del modello sui match completati -> coppie (prob, esito) ----
    const predicted: number[] = [];
    const observed: number[] = [];
    const familyPairs = new Map<string, { predicted: number[]; observed: number[] }>();
    const replaySamples: Array<{ matchId: string; selection: string; family: string; raw: number; outcome: 0 | 1; forecastAt: number; availableAt: number }> = [];

    const coreSelections = [
      'homeWin', 'draw', 'awayWin',
      'over15', 'under15', 'over25', 'under25', 'over35', 'under35',
      'btts', 'bttsNo',
      'double_chance_1x', 'double_chance_x2', 'double_chance_12',
      'dnb_home', 'dnb_away',
    ];
    const statKeyPattern = /^(shotsOT|shots|yellow|fouls|corners|cardsTotal)(Over|Under)\d{2,3}$/;

    for (const forecast of forecasts) {
      const row = rows.find((candidate: any) => String(candidate.match_id) === forecast.match.matchId);
      const flat = forecast.probabilities;

      const trackKeys = new Set<string>(coreSelections);
      for (const key of Object.keys(flat)) {
        if (statKeyPattern.test(key)) trackKeys.add(key);
      }

      for (const selection of trackKeys) {
        const raw = Number(flat[selection]);
        const outcome = this.didSelectionWinInRow(selection, row);
        if (!Number.isFinite(raw) || raw <= 0 || raw >= 1 || outcome === null) continue;
        const outcomeBit: 0 | 1 = outcome ? 1 : 0;
        const family = this.engine.categorizeSelection(selection);

        predicted.push(raw);
        observed.push(outcomeBit);
        const bucket = familyPairs.get(family) ?? { predicted: [], observed: [] };
        bucket.predicted.push(raw);
        bucket.observed.push(outcomeBit);
        familyPairs.set(family, bucket);
        replaySamples.push({
          matchId: String(row.match_id ?? ''),
          selection,
          family,
          raw,
          outcome: outcomeBit,
          forecastAt: forecast.match.date.getTime(),
          availableAt: forecast.availableAt,
        });
      }
    }

    // ---- Fit isotonico: curva globale + curve per famiglia di mercato ----
    const { calibrationPoints } = this.engine.fitIsotonicCalibration(predicted, observed);
    const nObservations = predicted.length;

    const byFamily: Record<string, FamilyCalibrationCurve> = {};
    if (predictionEngineConfig.calibration.enablePerFamilyCalibration) {
      for (const [family, bucket] of familyPairs.entries()) {
        if (bucket.predicted.length < predictionEngineConfig.calibration.perFamilyMinSamples) continue;
        const fit = this.engine.fitIsotonicCalibration(bucket.predicted, bucket.observed);
        // Una curva con soli estremi (0,0)-(1,1) è degenere: meglio il fallback globale
        if (fit.calibrationPoints.length < 3) continue;
        byFamily[family] = {
          points: fit.calibrationPoints,
          nObservations: bucket.predicted.length,
        };
      }
    }

    // ---- Passata 2: campioni di blending con probabilità CALIBRATE ----
    // Replica il flusso live (calibrazione -> blending) così il peso appreso
    // corregge il residuo dopo calibrazione, non anche il bias già corretto.
    const blendSamples: BlendLearningSample[] = [];
    if (Object.keys(historicalOdds).length > 0) {
      const groupsByMatch = new Map<string, ReturnType<ValueBettingEngine['buildMarketGroups']>>();
      const priorCurves = new Map<number, { points: Array<{ x: number; y: number }>; byFamily: Record<string, FamilyCalibrationCurve>; n: number }>();
      // Stable-sort once. Filtering original indices preserves the exact order
      // (including ties) of sorting each chronological prefix independently.
      const sortedSampleIndices = replaySamples.map((_, index) => index)
        .sort((a, b) => replaySamples[a].raw - replaySamples[b].raw);
      let priorSampleCount = 0;
      for (const sample of replaySamples) {
        const detail = historicalOdds[sample.matchId];
        if (!detail) continue;

        let groups = groupsByMatch.get(sample.matchId);
        if (!groups) {
          // The entry snapshot is the price available to this forecast, not closing.
          groups = this.engine.buildMarketGroups(detail.odds);
          groupsByMatch.set(sample.matchId, groups);
        }

        const group = groups[sample.selection];
        if (!group) continue;
        const marketProb = noVigProbability(group.odds, group.companions);
        if (marketProb === null) continue;

        // Replay samples are chronological. Matches with the same available
        // prefix must share the exact same prior curves, including simultaneous kickoffs.
        while (priorSampleCount < replaySamples.length && replaySamples[priorSampleCount].availableAt <= sample.forecastAt) {
          priorSampleCount++;
        }
        let prior = priorCurves.get(priorSampleCount);
        if (!prior) {
          const pastPredicted: number[] = [];
          const pastObserved: number[] = [];
          const pastByFamily = new Map<string, { predicted: number[]; observed: number[] }>();
          for (const index of sortedSampleIndices) {
            if (index >= priorSampleCount) continue;
            const item = replaySamples[index];
            pastPredicted.push(item.raw);
            pastObserved.push(item.outcome);
            if (predictionEngineConfig.calibration.enablePerFamilyCalibration) {
              let bucket = pastByFamily.get(item.family);
              if (!bucket) {
                bucket = { predicted: [], observed: [] };
                pastByFamily.set(item.family, bucket);
              }
              bucket.predicted.push(item.raw);
              bucket.observed.push(item.outcome);
            }
          }
          const fit = this.engine.fitIsotonicCalibration(pastPredicted, pastObserved, { presorted: true });
          const priorFamilies: Record<string, FamilyCalibrationCurve> = {};
          if (predictionEngineConfig.calibration.enablePerFamilyCalibration) {
            for (const family of familyPairs.keys()) {
              const bucket = pastByFamily.get(family);
              if (!bucket || bucket.predicted.length < predictionEngineConfig.calibration.perFamilyMinSamples) continue;
              const familyFit = this.engine.fitIsotonicCalibration(bucket.predicted, bucket.observed, { presorted: true });
              if (familyFit.calibrationPoints.length >= 3) priorFamilies[family] = { points: familyFit.calibrationPoints, nObservations: bucket.predicted.length };
            }
          }
          prior = { points: fit.calibrationPoints, byFamily: priorFamilies, n: priorSampleCount };
          priorCurves.set(priorSampleCount, prior);
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        const familyCurve = prior.byFamily[sample.family];
        const calibratedProb = familyCurve
          ? this.engine.calibrate(sample.raw, familyCurve.points, familyCurve.nObservations)
          : this.engine.calibrate(sample.raw, prior.points, prior.n);

        blendSamples.push({
          category: sample.family,
          modelProb: calibratedProb,
          marketProbNoVig: marketProb,
          outcome: sample.outcome,
        });
      }
    }

    const learnedBlendWeights: Record<string, { modelWeight: number; sampleSize: number }> = {};
    if (predictionEngineConfig.marketBlending.enableLearnedBlendWeights && blendSamples.length > 0) {
      const learned = learnBlendWeights(blendSamples);
      for (const [category, entry] of Object.entries(learned)) {
        learnedBlendWeights[category] = {
          modelWeight: entry.modelWeight,
          sampleSize: entry.sampleSize,
        };
      }
    }

    const result = { calibrationPoints, nObservations, byFamily, learnedBlendWeights };
    this.rememberCalibrationProfile(cacheKey, competitionKey, generation, now, result);
    if (persistentKey && (this.calibrationGenerations.get(competitionKey) ?? 0) === generation) {
      try {
        const payload = JSON.stringify(result);
        await this.db.saveCalibrationProfileCache(persistentKey, competitionKey, payload, calibrationPayloadHash(payload));
      } catch {
        this.warnCalibrationCacheUnavailable();
      }
    }
    return result;
  }

  private warnCalibrationCacheUnavailable(): void {
    if (this.calibrationCacheWarningLogged) return;
    this.calibrationCacheWarningLogged = true;
    console.warn('[calibration-cache] Persistent cache unavailable; retaining full chronological calculation.');
  }

  private rememberCalibrationProfile(cacheKey: string, competitionKey: string, generation: number, now: number, profile: CalibrationProfile): void {
    if ((this.calibrationGenerations.get(competitionKey) ?? 0) === generation) {
      this.calibrationCache.set(cacheKey, {
        expiresAt: now + (6 * 60 * 60 * 1000),
        points: profile.calibrationPoints,
        observations: profile.nObservations,
        byFamily: profile.byFamily,
        blendWeights: profile.learnedBlendWeights,
      });
      while (this.calibrationCache.size > 32) {
        this.calibrationCache.delete(this.calibrationCache.keys().next().value!);
      }
    }

  }

  async warmCalibrationProfiles(
    competitions: string[],
    options: { recentReplayLimit?: number } = {},
  ): Promise<Array<{ competition: string; observations: number; replayProfiles?: number }>> {
    const limit = options.recentReplayLimit ?? 0;
    if (!Number.isInteger(limit) || limit < 0 || limit > 20) throw new Error('recentReplayLimit must be an integer from 0 to 20');
    const profiles: Array<{ competition: string; observations: number; replayProfiles?: number }> = [];
    for (const competition of [...new Set(competitions)]) {
      // Refresh DB inputs after nightly writes, but reuse an exactly matching persisted result.
      this.invalidateCalibrationForCompetition(competition);
      const profile = await this.getCalibrationProfile(competition);
      if (limit > 0) {
        const { rows } = await this.loadCalibrationInputs(competition);
        const recent = this.mapCompletedMatches(rows)
          .filter((match) => match.date.getTime() < Date.now())
          .sort((a, b) => b.date.getTime() - a.date.getTime() || a.matchId.localeCompare(b.matchId))
          .slice(0, limit);
        const cutoffs = [...new Set(recent.map((match) => match.date.toISOString()))];
        for (const cutoff of cutoffs) await this.getCalibrationProfile(competition, false, new Date(cutoff));
        profiles.push({ competition, observations: profile.nObservations, replayProfiles: cutoffs.length });
      } else {
        profiles.push({ competition, observations: profile.nObservations });
      }
    }
    return profiles;
  }

  private async loadCalibrationInputs(competition?: string, forceRefresh = false) {
    const key = this.getCalibrationCacheKey(competition);
    const generation = this.calibrationGenerations.get(key) ?? 0;
    const now = Date.now();
    for (const [cacheKey, entry] of this.calibrationInputs) {
      if (entry.expiresAt <= now) this.calibrationInputs.delete(cacheKey);
    }
    const cached = this.calibrationInputs.get(key);
    if (!forceRefresh && cached) return cached;
    const pending = this.calibrationInputLoads.get(key);
    if (pending) return pending;
    const load = (async () => {
      const oddsPromise = predictionEngineConfig.marketBlending.enableLearnedBlendWeights &&
        typeof this.db.getHistoricalOddsDetailMap === 'function'
        ? this.db.getHistoricalOddsDetailMap({ competition }).catch(() => {
          if (this.allowCalibrationRebuild === false) throw new CalibrationProfileUnavailableError(key, 'historical_odds_read_error');
          return {};
        }) : Promise.resolve({});
      const [rows, odds] = await Promise.all([this.db.getMatches({ competition }), oddsPromise]);
      const result = { rows, odds };
      if ((this.calibrationGenerations.get(key) ?? 0) === generation) {
        this.calibrationInputs.set(key, { ...result, expiresAt: now + 6 * 60 * 60 * 1000 });
        while (this.calibrationInputs.size > 8) {
          this.calibrationInputs.delete(this.calibrationInputs.keys().next().value!);
        }
      }
      return result;
    })();
    this.calibrationInputLoads.set(key, load);
    try { return await load; }
    finally { if (this.calibrationInputLoads.get(key) === load) this.calibrationInputLoads.delete(key); }
  }

  private invalidateCalibrationForCompetition(competition: string): void {
    for (const competitionKey of new Set([this.getCalibrationCacheKey(competition), 'all'])) {
      this.calibrationGenerations.set(competitionKey, (this.calibrationGenerations.get(competitionKey) ?? 0) + 1);
      this.calibrationInputs.delete(competitionKey);
      this.calibrationInputLoads.delete(competitionKey);
      for (const key of this.calibrationCache.keys()) {
        if (key.startsWith(`${competitionKey}:`)) this.calibrationCache.delete(key);
      }
      for (const key of this.calibrationLoads.keys()) {
        if (key.startsWith(`${competitionKey}:`)) this.calibrationLoads.delete(key);
      }
    }
  }

  private probabilityToOdds(probability: number, overround = 0.06): number {
    const p = clamp(Number(probability) || 0, 0.02, 0.96);
    const implied = clamp(p * (1 + overround), 0.02, 0.985);
    return Number((1 / implied).toFixed(2));
  }

  private marketOverround(selectionKey: string): number {
    if (selectionKey === 'homeWin' || selectionKey === 'draw' || selectionKey === 'awayWin') return 0.06;
    if (selectionKey.startsWith('exact_')) return 0.09;
    if (selectionKey.startsWith('hcp_') || selectionKey.startsWith('ahcp_') || selectionKey.startsWith('handicap')) return 0.055;
    return 0.045;
  }

  private collectModelProbabilitiesForOdds(prediction: PredictionResponse): Record<string, number> {
    const flat = prediction?.probabilities?.flatProbabilities ?? {};
    const out: Record<string, number> = {};

    for (const [key, value] of Object.entries(flat)) {
      const probability = Number(value);
      if (Number.isFinite(probability) && probability > 0 && probability < 1) {
        out[key] = probability;
      }
    }

    return out;
  }

  private buildReplayEstimatedOdds(prediction: PredictionResponse): Record<string, number> {
    const probabilities = this.collectModelProbabilitiesForOdds(prediction);
    const estimatedOdds = Object.entries(probabilities).reduce((acc, [selection, probability]) => {
      acc[selection] = this.probabilityToOdds(probability, this.marketOverround(selection));
      return acc;
    }, {} as Record<string, number>);

    return this.normalizeReplayOdds(estimatedOdds);
  }

  async getAdaptiveTuningProfile(competition?: string, forceRefresh = false): Promise<AdaptiveEngineTuningProfile> {
    const loadKey = `${this.getAdaptiveTuningCacheKey(competition)}:${forceRefresh ? 'refresh' : 'cached'}`;
    const pending = this.adaptiveTuningLoads.get(loadKey);
    if (pending) return pending;

    const load = this.loadAdaptiveTuningProfile(competition, forceRefresh);
    this.adaptiveTuningLoads.set(loadKey, load);
    try {
      return await load;
    } finally {
      if (this.adaptiveTuningLoads.get(loadKey) === load) this.adaptiveTuningLoads.delete(loadKey);
    }
  }

  private async loadAdaptiveTuningProfile(competition?: string, forceRefresh = false): Promise<AdaptiveEngineTuningProfile> {
    const cacheKey = this.getAdaptiveTuningCacheKey(competition);
    const now = Date.now();
    const cached = this.adaptiveTuningCache.get(cacheKey);
    if (!forceRefresh && cached && cached.expiresAt > now) {
      return cached.profile;
    }

    const reviews = await this.db.getLearningReviews({
      competition,
      limit: 250,
    });

    const profile: AdaptiveEngineTuningProfile = this.buildEmptyAdaptiveTuningProfile();
    profile.generatedAt = new Date().toISOString();
    profile.totalReviews = reviews.length;
    const createBucket = () => ({
      totalWeight: 0,
      rankingErrors: 0,
      filterRejections: 0,
      confirmations: 0,
      wrongPicks: 0,
    });

    const categories = new Map<MarketCategory, ReturnType<typeof createBucket>>();
    const selectionFamilies = new Map<string, ReturnType<typeof createBucket>>();

    const register = (
      target: Map<any, ReturnType<typeof createBucket>>,
      key: string | null | undefined,
      signal: 'ranking_error' | 'filter_rejection' | 'model_confirmed' | 'wrong_pick',
      weight: number,
    ) => {
      const normalizedKey = String(key ?? '').trim();
      if (!normalizedKey || weight <= 0) return;
      const bucket = target.get(normalizedKey) ?? createBucket();
      bucket.totalWeight += weight;
      if (signal === 'ranking_error') bucket.rankingErrors += weight;
      if (signal === 'filter_rejection') bucket.filterRejections += weight;
      if (signal === 'model_confirmed') bucket.confirmations += weight;
      if (signal === 'wrong_pick') bucket.wrongPicks += weight;
      target.set(normalizedKey, bucket);
    };

    for (const row of reviews) {
      const review = row?.review ?? {};
      const reviewType = String(row?.reviewType ?? review?.reviewType ?? 'no_actionable_signal');
      const reviewSource = String(review?.reviewSource ?? 'historical_bookmaker_snapshot');
      const weight = clamp(
        Number(review?.clvAdjustedLearningWeight ?? review?.learningWeight ?? (reviewSource === 'historical_bookmaker_snapshot' ? 1 : 0.35)),
        0.15,
        1,
      );

      const primarySelection =
        reviewType === 'model_confirmed'
          ? String(review?.recommendedSelection?.selection ?? '').trim()
          : String(review?.missedWinningSelection?.selection ?? review?.recommendedSelection?.selection ?? '').trim();

      if (primarySelection) {
        register(categories, this.engine.categorizeSelection(primarySelection), reviewType as any, weight);
        register(selectionFamilies, this.engine.getSelectionFamily(primarySelection), reviewType as any, weight);
      }

      const recommendedSelection = String(review?.recommendedSelection?.selection ?? '').trim();
      const recommendedResult = String(review?.recommendedSelection?.result ?? '').trim().toUpperCase();
      if (
        reviewType !== 'model_confirmed' &&
        recommendedSelection &&
        recommendedResult === 'LOST' &&
        recommendedSelection !== primarySelection
      ) {
        register(categories, this.engine.categorizeSelection(recommendedSelection), 'wrong_pick', weight * 0.8);
        register(selectionFamilies, this.engine.getSelectionFamily(recommendedSelection), 'wrong_pick', weight * 0.8);
      }
    }

    for (const [category, bucket] of categories.entries()) {
      profile.categories[category] = this.adaptiveTuningService.buildTuning(bucket, 'category');
    }

    for (const [selectionFamily, bucket] of selectionFamilies.entries()) {
      profile.selectionFamilies![selectionFamily] = this.adaptiveTuningService.buildTuning(bucket, 'family');
    }

    this.adaptiveTuningCache.set(cacheKey, {
      expiresAt: now + 5 * 60 * 1000,
      profile,
    });
    return profile;
  }

  private async applyAdaptiveTuning(competition?: string, forceRefresh = false,
    scope?: Map<string, Promise<AdaptiveEngineTuningProfile>>): Promise<AdaptiveEngineTuningProfile> {
    const key = this.getAdaptiveTuningCacheKey(competition);
    let load = scope?.get(key);
    if (!load || forceRefresh) {
      load = this.getAdaptiveTuningProfile(competition, forceRefresh);
      scope?.set(key, load);
    }
    const profile = await load;
    this.engine.setAdaptiveTuning(profile);
    this.backtester.setAdaptiveTuning(profile);
    return profile;
  }

  private sanitizeModelParams(raw: any) {
    const attackParams: Record<string, number> = {};
    const defenceParams: Record<string, number> = {};

    for (const [team, value] of Object.entries(raw?.attackParams ?? {})) {
      const n = Number(value);
      attackParams[team] = isFinite(n) ? clamp(n, -3.5, 3.5) : 0;
    }

    for (const [team, value] of Object.entries(raw?.defenceParams ?? {})) {
      const n = Number(value);
      defenceParams[team] = isFinite(n) ? clamp(n, -3.5, 3.5) : 0;
    }

    const rawLevel = raw?.levelCorrection;
    const levelCorrection =
      rawLevel && Number.isFinite(Number(rawLevel.home)) && Number.isFinite(Number(rawLevel.away))
        ? {
            home: clamp(Number(rawLevel.home), 0.85, 1.35),
            away: clamp(Number(rawLevel.away), 0.85, 1.35),
          }
        : undefined;

    return {
      attackParams,
      defenceParams,
      homeAdvantage: clamp(
        Number(raw?.homeAdvantage ?? 0.25) * predictionConfig.model.homeAdvantageScale,
        -0.8,
        1.2
      ),
      rho: clamp(Number(raw?.rho ?? -0.13), -0.5, 0.0),
      tau: clamp(Number(raw?.tau ?? 0.0065), 0.0001, 0.05),
      ...(levelCorrection ? { levelCorrection } : {}),
    };
  }

  private applyHomeAdvantageScale(params: any): any {
    const rawHomeAdvantage = Number(params?.homeAdvantage ?? 0.25);
    return {
      ...params,
      homeAdvantage: clamp(
        rawHomeAdvantage * predictionConfig.model.homeAdvantageScale,
        -0.8,
        1.2
      ),
    };
  }

  private shouldEnableStatMarkets(supp: SupplementaryData, fields: Array<'sampleSizeShots' | 'sampleSizeShotsOT' | 'sampleSizeYellow' | 'sampleSizeRed'> = []): boolean {
    const sample = (stats: SupplementaryData['homeTeamStats']) => fields.length
      ? Math.min(...fields.map(field => observedMarketCount(stats?.[field] ?? stats?.sampleSize) ?? 0))
      : observedMarketCount(stats?.sampleSize) ?? 0;
    const homeSample = sample(supp?.homeTeamStats);
    const awaySample = sample(supp?.awayTeamStats);
    if (!Number.isFinite(homeSample) || !Number.isFinite(awaySample)) return false;

    const perTeamMin = predictionConfig.markets.minSampleSizePerTeam;
    const combinedMin = predictionConfig.markets.minCombinedSampleSize;
    return (
      homeSample >= perTeamMin &&
      awaySample >= perTeamMin &&
      (homeSample + awaySample) >= combinedMin
    );
  }

  private dropInsufficientStatMarkets(
    flatProbabilities: Record<string, number>,
    shouldKeep: boolean,
    supp?: SupplementaryData,
  ): Record<string, number> {
    if (shouldKeep && !supp) return flatProbabilities;
    const blockedPrefixes = [
      'shots',
      'shotshome',
      'shotsaway',
      'shotsot',
      'fouls',
      'yellow',
      'cards_total',
      'cardstotal',
    ];

    const out: Record<string, number> = {};
    for (const [key, value] of Object.entries(flatProbabilities ?? {})) {
      const normalized = String(key).toLowerCase();
      const family = normalized.startsWith('shotsot') ? ['sampleSizeShots', 'sampleSizeShotsOT']
        : normalized.startsWith('shots') ? ['sampleSizeShots']
        : normalized.startsWith('yellow') ? ['sampleSizeYellow']
        : normalized.startsWith('cardstotal') || normalized.startsWith('cards_total') ? ['sampleSizeYellow', 'sampleSizeRed'] : [];
      const statMarket = blockedPrefixes.some((prefix) => normalized.startsWith(prefix));
      const allowed = shouldKeep && (!supp || family.length === 0 || this.shouldEnableStatMarkets(supp, family as Array<'sampleSizeShots' | 'sampleSizeShotsOT' | 'sampleSizeYellow' | 'sampleSizeRed'>));
      if (!statMarket || allowed) out[key] = value;
    }
    return out;
  }

  private applyStatMarketAvailability(probs: FullMatchProbabilities, supp: SupplementaryData): void {
    const enabled = this.shouldEnableStatMarkets(supp);
    const available = {
      shots: enabled && this.shouldEnableStatMarkets(supp, ['sampleSizeShots']),
      shotsOT: enabled && this.shouldEnableStatMarkets(supp, ['sampleSizeShots', 'sampleSizeShotsOT']),
      yellow: enabled && this.shouldEnableStatMarkets(supp, ['sampleSizeYellow']),
      cardsTotal: enabled && this.shouldEnableStatMarkets(supp, ['sampleSizeYellow', 'sampleSizeRed']),
    };
    // Preserve the complete legacy payload; mark and clear unsupported families.
    if (Object.values(available).some(value => !value)) probs.statMarketAvailability = available;
    if (!available.shots) {
      probs.shotsTotal = {};
      probs.shotsHome.overUnder = {};
      probs.shotsAway.overUnder = {};
      probs.shotsHome.totalShots.distribution = {};
      probs.shotsAway.totalShots.distribution = {};
    }
    if (!available.shotsOT) {
      probs.shotsOnTargetHome.distribution = {};
      probs.shotsOnTargetAway.distribution = {};
      probs.shotsHome.shotsOnTarget.distribution = {};
      probs.shotsAway.shotsOnTarget.distribution = {};
    }
    if (!available.yellow) probs.cards.overUnderYellow = {};
    if (!available.cardsTotal) probs.cards.overUnderTotal = {};
    probs.flatProbabilities = this.dropInsufficientStatMarkets(probs.flatProbabilities, enabled, supp);
  }

  private dropUnavailableUnderstatMarkets(
    flatProbabilities: Record<string, number>,
  ): Record<string, number> {
    const blockedPrefixes = ['corners', 'fouls'];
    const out: Record<string, number> = {};
    for (const [key, value] of Object.entries(flatProbabilities ?? {})) {
      const normalized = String(key).toLowerCase();
      const blocked = blockedPrefixes.some((prefix) => normalized.startsWith(prefix));
      if (!blocked) out[key] = value;
    }
    return out;
  }

  private normalizeBookmakerOdds(input?: Record<string, number>): Record<string, number> {
    if (!input) return {};

    const out: Record<string, number> = {};
    const aliasMap: Record<string, string> = {
      cards_over35: 'cards_total_over_3.5',
      cards_over45: 'cards_total_over_4.5',
      cards_over55: 'cards_total_over_5.5',
      cards_under35: 'cards_total_under_3.5',
      cards_under45: 'cards_total_under_4.5',
      dnb_home_win: 'dnb_home',
      dnb_away_win: 'dnb_away',
      doublechance_1x: 'double_chance_1x',
      doublechance_x2: 'double_chance_x2',
      doublechance_12: 'double_chance_12',
    };

    const normalizeLine = (raw: string): string => {
      const cleaned = String(raw ?? '').trim().replace(',', '.');
      if (/^\d+\.\d+$/.test(cleaned)) return cleaned;
      if (/^\d+$/.test(cleaned) && cleaned.length >= 2) {
        return `${cleaned.slice(0, -1)}.${cleaned.slice(-1)}`;
      }
      return cleaned;
    };

    const register = (key: string, odd: number) => {
      if (!isFinite(odd) || odd <= 1) return;
      out[key] = odd;
    };

    for (const [k, rawV] of Object.entries(input)) {
      const v = Number(rawV);
      if (!isFinite(v) || v <= 1) continue;

      const canonical = aliasMap[k];
      register(canonical ?? k, v);

      // over25 -> over2.5 / under35 -> under3.5 (goal totals)
      const compactGoal = k.match(/^(over|under)(\d+)$/i);
      if (compactGoal && compactGoal[2].length >= 2) {
        const side = compactGoal[1].toLowerCase();
        const line = normalizeLine(compactGoal[2]);
        register(`${side}${line.replace('.', '')}`, v);
      }

      // Mercati dinamici: shots_total_over_235 -> shots_total_over_23.5
      const prefixed = k.match(STAT_MARKET_KEY_RE);
      if (prefixed) {
        const prefix = prefixed[1].toLowerCase();
        const side = prefixed[2].toLowerCase();
        const line = normalizeLine(prefixed[3]);
        register(`${prefix}_${side}_${line}`, v);
      }

      // team_home_over_15 -> team_home_over_15 / team_home_over_1.5
      const teamTotals = k.match(/^team_(home|away)_(over|under)_([0-9]+(?:[.,][0-9]+)?)$/i);
      if (teamTotals) {
        const sideTeam = teamTotals[1].toLowerCase();
        const side = teamTotals[2].toLowerCase();
        const line = normalizeLine(teamTotals[3]).replace('.', '');
        register(`team_${sideTeam}_${side}_${line}`, v);
      }
    }

    return out;
  }

  private getPlayerRowId(player: any): string {
    return String(player?.player_id ?? player?.playerId ?? '').trim();
  }

  private getPlayerExpectedMinutes(player: any): number {
    const explicit = Number(player?.avg_minutes ?? player?.avgMinutes);
    if (Number.isFinite(explicit) && explicit > 0) return explicit;
    const total = Number(player?.minutes_total ?? player?.minutesTotal);
    const games = Number(player?.games_played ?? player?.gamesPlayed);
    if (Number.isFinite(total) && Number.isFinite(games) && games > 0) return total / games;
    return 0;
  }

  private playerObservationMetadata(player: any): any {
    const raw = player?.stats_json ?? player?.statsJson;
    if (raw && typeof raw === 'object') return raw;
    try { return typeof raw === 'string' ? JSON.parse(raw) : null; }
    catch { return null; }
  }

  private getPlayerSampleSize(player: any, marketType?: PlayerPropMarketType): number {
    const games = observedMarketCount(player?.games_played ?? player?.gamesPlayed) ?? 0;
    const field = marketType === 'shots' ? 'shots' : marketType === 'sot' ? 'shotsOnTarget' : marketType === 'yellow' ? 'yellowCards' : null;
    const coverage = this.playerObservationMetadata(player)?.coverage;
    if (!field || !coverage || typeof coverage !== 'object') return games;
    return Math.min(games, observedMarketCount(coverage[field]) ?? 0);
  }

  private async getPredictionReferee(name: string, competition: string, asOf: Date | string): Promise<any | null> {
    const stored = await this.db.getRefereeByName(name);
    if (!stored || typeof this.db.getRefereeObservedStats !== 'function') return stored;
    const observed = await this.db.getRefereeObservedStats(name, { competition, asOf }).catch(() => null);
    if (!observed || observedMarketCount(stored.total_games) !== observed.total_games) return stored;
    // Legacy profiles do not retain their rebuild window. Never replace their
    // means with a different scope; attach counts only where totals and means agree.
    const result = { ...stored };
    for (const [mean, count] of [
      ['avg_yellow_cards_per_game', 'yellow_games'],
      ['avg_red_cards_per_game', 'red_games'],
      ['avg_fouls_per_game', 'fouls_games'],
    ]) {
      const value = stored[mean];
      const numeric = typeof value === 'number' || typeof value === 'string' && value.trim() ? Number(value) : NaN;
      if (Number.isFinite(numeric) && numeric >= 0 && observed[mean] !== null
        && Math.abs(numeric - observed[mean]!) <= 1e-10) result[count] = observed[count];
      else if (value == null && observed[mean] === null) result[count] = 0;
    }
    return result;
  }

  private mapPositionToCardRole(positionCode: string): PlayerCardRole {
    const code = String(positionCode ?? '').toUpperCase();
    if (code === 'GK') return 'goalkeeper';
    if (code === 'FW' || code === 'ST' || code === 'CF') return 'forward';
    if (code === 'LW' || code === 'RW' || code === 'WF') return 'winger';
    if (code === 'AM' || code === 'CAM') return 'attacking_midfielder';
    if (code === 'MF' || code === 'CM' || code === 'DM') return 'midfielder';
    if (code === 'LB' || code === 'RB' || code === 'WB') return 'fullback';
    if (code === 'DF' || code === 'CB') return 'centreback';
    return 'unknown';
  }

  private probabilityOverLine(expected: number, line: number): number {
    if (!Number.isFinite(expected) || expected <= 0) return 0;
    const maxCount = Math.max(20, Math.ceil(expected + 8 * Math.sqrt(expected)));
    const threshold = Math.floor(line);
    let cumulative = 0;
    let pmf = Math.exp(-expected);
    for (let k = 0; k <= Math.min(threshold, maxCount); k++) {
      if (k === 0) {
        cumulative += pmf;
      } else {
        pmf *= expected / k;
        cumulative += pmf;
      }
    }
    return clamp(1 - cumulative, 0, 1);
  }

  private playerPropMarketType(marketType: PlayerPropMarketType): PlayerPropDiagnostics['marketType'] {
    if (marketType === 'shots') return 'player_shots';
    if (marketType === 'sot') return 'player_shots_ot';
    if (marketType === 'goals') return 'player_goals';
    return 'player_yellow_cards';
  }

  private playerPropMarketLabel(
    playerName: string,
    marketType: PlayerPropMarketType,
    side: PlayerPropSide,
    line: number,
  ): string {
    const sideLabel = side === 'over' ? 'Over' : 'Under';
    const lineLabel = formatPlayerPropLine(line);
    if (marketType === 'shots') return `${playerName} ${sideLabel} ${lineLabel} tiri`;
    if (marketType === 'sot') return `${playerName} ${sideLabel} ${lineLabel} tiri in porta`;
    if (marketType === 'goals') return side === 'over' ? `${playerName} marcatore` : `${playerName} non segna`;
    return `${playerName} cartellino ${sideLabel} ${lineLabel}`;
  }

  private buildPlayerPropMarkets(params: {
    odds: Record<string, number>;
    bookmakerBySelection?: Record<string, string>;
    homePlayers: any[];
    awayPlayers: any[];
    probabilities: FullMatchProbabilities;
    homeTeamName: string;
    awayTeamName: string;
    referee: any;
    leagueAvgYellowPerMatch: number;
    lineupStatuses?: Map<string, { status: string; probability: number | null }>;
  }): PlayerPropBuildResult {
    if (!isPlayerDataEnabled()) {
      return { odds: {}, bookmakerBySelection: {}, probabilities: {}, marketNames: {}, diagnostics: {}, warnings: [] };
    }
    const players = [
      ...(params.homePlayers ?? []).map((player) => ({ row: player, teamName: params.homeTeamName })),
      ...(params.awayPlayers ?? []).map((player) => ({ row: player, teamName: params.awayTeamName })),
    ].filter(({ row }) => this.getPlayerRowId(row));

    const byId = new Map<string, { row: any; teamName: string }>();
    const bySlug = new Map<string, Array<{ row: any; teamName: string }>>();
    for (const entry of players) {
      const id = this.getPlayerRowId(entry.row);
      const slug = normalizePlayerNameForProp(String(entry.row?.name ?? entry.row?.playerName ?? ''));
      byId.set(id, entry);
      const list = bySlug.get(slug) ?? [];
      list.push(entry);
      bySlug.set(slug, list);
    }

    const playerShots = [
      ...(params.probabilities.playerShots?.home ?? []),
      ...(params.probabilities.playerShots?.away ?? []),
    ];
    const shotsByPlayerId = new Map(playerShots.map((prediction) => [String(prediction.playerId), prediction]));
    const odds: Record<string, number> = {};
    const bookmakerBySelection: Record<string, string> = {};
    const probabilities: Record<string, number> = {};
    const marketNames: Record<string, string> = {};
    const diagnostics: Record<string, PlayerPropDiagnostics> = {};
    const warnings: string[] = [];

    const registerMappedOdd = (
      originalKey: string,
    ): { key: string; player: { row: any; teamName: string }; marketType: PlayerPropMarketType; side: PlayerPropSide; line: number } | null => {
      const standard = parsePlayerPropSelectionKey(originalKey);
      if (standard) {
        const player = byId.get(standard.playerId);
        if (!player) {
          warnings.push(`player_match_missing:${standard.playerId}`);
          return null;
        }
        return { key: originalKey, player, marketType: standard.marketType, side: standard.side, line: standard.line };
      }

      const legacy = parseLegacyPlayerPropOddsKey(originalKey);
      if (!legacy) return null;
      const matches = bySlug.get(legacy.playerSlug) ?? [];
      if (matches.length === 0) {
        warnings.push(`player_match_missing:${legacy.playerSlug}`);
        return null;
      }
      if (matches.length > 1) {
        warnings.push(`player_match_ambiguous:${legacy.playerSlug}`);
        return null;
      }
      const playerId = this.getPlayerRowId(matches[0].row);
      return {
        key: buildPlayerPropSelectionKey(playerId, legacy.marketType, legacy.side, legacy.line),
        player: matches[0],
        marketType: legacy.marketType,
        side: legacy.side,
        line: legacy.line,
      };
    };

    for (const [key, rawOdd] of Object.entries(params.odds ?? {})) {
      const odd = Number(rawOdd);
      if (!Number.isFinite(odd) || odd <= 1) continue;
      const mapped = registerMappedOdd(key);
      if (!mapped) continue;
      odds[mapped.key] = Number(odd.toFixed(2));
      const bookmakerName = String(params.bookmakerBySelection?.[key] ?? '').trim();
      if (bookmakerName) bookmakerBySelection[mapped.key] = bookmakerName;
    }

    const hasCompanion = (key: string): boolean => {
      const parsed = parsePlayerPropSelectionKey(key);
      if (!parsed) return false;
      const opposite = buildPlayerPropSelectionKey(
        parsed.playerId,
        parsed.marketType,
        parsed.side === 'over' ? 'under' : 'over',
        parsed.line,
      );
      return Number.isFinite(odds[opposite]) && odds[opposite] > 1;
    };

    for (const [key] of Object.entries(odds)) {
      const parsed = parsePlayerPropSelectionKey(key);
      if (!parsed) continue;
      const player = byId.get(parsed.playerId);
      if (!player) continue;
      const historicalExpectedMinutes = this.getPlayerExpectedMinutes(player.row);
      const sampleSize = this.getPlayerSampleSize(player.row, parsed.marketType);
      const dataWarnings: string[] = [];
      const externalLineup = params.lineupStatuses?.get(parsed.playerId);
      const lineup = assessPlayerLineup(player.row, externalLineup as any);
      if (lineup.tier === 'confirmed_bench' || lineup.tier === 'unavailable' || lineup.tier === 'uncertain') {
        warnings.push(`player_prop_skipped_lineup:${parsed.playerId}:${parsed.marketType}`);
        continue;
      }
      // I minuti restano condizionati all'impiego del giocatore. La titolarita
      // stimata filtra e riduce la confidenza, ma non viene confusa con un
      // evento da zero statistiche (il cui settlement varia per bookmaker).
      const expectedMinutes = historicalExpectedMinutes;
      dataWarnings.push(...lineup.warnings);
      if (lineup.tier === 'ballotaggio') dataWarnings.push('lineup_ballotaggio');
      if (sampleSize < 5 || expectedMinutes < 45) {
        warnings.push(`player_prop_skipped_low_data:${parsed.playerId}:${parsed.marketType}`);
        continue;
      }
      if (sampleSize < 8) dataWarnings.push('low_player_sample');
      if (expectedMinutes < 65) dataWarnings.push('uncertain_minutes');
      if (lineup.tier !== 'confirmed_starter') dataWarnings.push('starting_lineup_not_confirmed');
      if (!hasCompanion(key)) dataWarnings.push('missing_under_price');

      let probability: number | null = null;
      if (parsed.marketType === 'shots' || parsed.marketType === 'sot') {
        const shotPrediction = shotsByPlayerId.get(parsed.playerId);
        if (!shotPrediction) {
          dataWarnings.push('missing_player_event_data');
          continue;
        }
        const conditionalOver =
          parsed.marketType === 'shots'
            ? parsed.line <= 0.5
              ? shotPrediction.prob1PlusShots
              : parsed.line <= 1.5
                ? shotPrediction.prob2PlusShots
                : parsed.line <= 2.5
                  ? shotPrediction.prob3PlusShots
                  : this.probabilityOverLine(shotPrediction.expectedShots, parsed.line)
            : parsed.line <= 0.5
              ? shotPrediction.prob1PlusShotsOT
              : this.probabilityOverLine(shotPrediction.expectedShotsOnTarget, parsed.line);
        const over = conditionalPlayerPropOverProbability(conditionalOver);
        probability = parsed.side === 'over' ? over : 1 - over;
      } else if (parsed.marketType === 'yellow') {
        const metadata = this.playerObservationMetadata(player.row);
        const pairedCards = observedMarketCount(metadata?.observedTotals?.yellowCards);
        const pairedMinutes = observedMarketCount(metadata?.observedMinutes?.yellowCards);
        const allCards = observedMarketCount(player.row?.yellow_cards_total ?? player.row?.yellowCardsTotal);
        const allMinutes = observedMarketCount(player.row?.minutes_total ?? player.row?.minutesTotal);
        const paired = pairedCards !== null && pairedMinutes !== null && pairedMinutes > 0;
        const partial = metadata?.coverage && sampleSize < (observedMarketCount(player.row?.games_played ?? player.row?.gamesPlayed) ?? 0);
        if (!paired && (allCards === null || allMinutes === null || allMinutes <= 0 || partial)) {
          warnings.push(`player_prop_skipped_missing_observation:${parsed.playerId}:yellow`);
          continue;
        }
        const role = this.mapPositionToCardRole(String(player.row?.position_code ?? player.row?.positionCode ?? 'MF'));
        const teamExpectedYellows = player.teamName === params.homeTeamName
          ? Number(params.probabilities.cards?.expectedHomeYellow ?? 1.8)
          : Number(params.probabilities.cards?.expectedAwayYellow ?? 1.8);
        const refereeYellow = observedMarketMean(params.referee?.avg_yellow_cards_per_game ?? params.referee?.avgYellowCardsPerGame);
        const prediction = this.playerCardsModel.predictPlayerYellowCards({
          playerId: parsed.playerId,
          playerName: String(player.row?.name ?? player.row?.playerName ?? parsed.playerId),
          role,
          playerYellowCards: paired ? pairedCards! : allCards!,
          playerMinutes: paired ? pairedMinutes! : allMinutes!,
          expectedMinutes,
          teamExpectedYellows: Number.isFinite(teamExpectedYellows) ? teamExpectedYellows : 1.8,
          // B6: baseline per-lega (era hardcoded 1.9 / 3.8). leagueAvgYellowPerMatch
          // e' il totale gialli/match della lega; /2 = media per squadra.
          leagueAvgTeamYellows: params.leagueAvgYellowPerMatch / 2,
          refereeYellowAvg: refereeYellow ?? params.leagueAvgYellowPerMatch,
          leagueAvgRefereeYellow: params.leagueAvgYellowPerMatch,
          refereeCoverage: refereeYellow === null ? 0 : observedMarketCount(params.referee?.yellow_games ?? params.referee?.total_games ?? params.referee?.totalGames) ?? 0,
        });
        if (!params.referee) dataWarnings.push('missing_referee_data');
        const over = parsed.line <= 0.5 ? prediction.probabilityYellowOver0_5 : this.probabilityOverLine(prediction.expectedPlayerYellows, parsed.line);
        probability = parsed.side === 'over' ? over : 1 - over;
      } else if (parsed.marketType === 'goals') {
        // E5 — marcatore anytime: P(segna >=1) = 1 - e^(-lambda), lambda da xG/90.
        // Validato as-of su tutte le stagioni (ECE 0.013; xG/90 batte goals/90).
        // Shrink empirico ~0.88 per la lieve sovrastima (9.4% pred vs 8.3% reale).
        const xgPer90 = Number(player.row?.xg_per90 ?? player.row?.xgPer90 ?? 0);
        if (!Number.isFinite(xgPer90) || xgPer90 <= 0) {
          dataWarnings.push('missing_player_xg');
          continue;
        }
        const lambda = xgPer90 * clamp(expectedMinutes / 90, 0, 1.1) * predictionConfig.playerGoals.xgShrink;
        const scores = 1 - Math.exp(-Math.max(0, lambda));
        // anytime = over 0.5; eventuali linee superiori via Poisson
        const over = parsed.line <= 0.5 ? scores : this.probabilityOverLine(lambda, parsed.line);
        probability = parsed.side === 'over' ? over : 1 - over;
      }

      if (!Number.isFinite(Number(probability)) || probability === null || probability <= 0 || probability >= 1) continue;

      const playerName = String(player.row?.name ?? player.row?.playerName ?? parsed.playerId);
      const confidenceScore =
        0.28 +
        clamp(sampleSize / 20, 0, 1) * 0.22 +
        clamp(expectedMinutes / 90, 0, 1) * 0.20 +
        clamp(lineup.probability, 0, 1) * 0.18 +
        (hasCompanion(key) ? 0.12 : 0);
      const playerConfidence: PlayerPropDiagnostics['playerConfidence'] =
        parsed.marketType === 'yellow' || confidenceScore < 0.55
          ? 'LOW'
          : confidenceScore >= 0.78 && dataWarnings.length === 0
            ? 'HIGH'
            : 'MEDIUM';

      probabilities[key] = Number(Number(probability).toFixed(6));
      marketNames[key] = this.playerPropMarketLabel(playerName, parsed.marketType, parsed.side, parsed.line);
      diagnostics[key] = {
        playerId: parsed.playerId,
        playerName,
        teamName: player.teamName,
        marketType: this.playerPropMarketType(parsed.marketType),
        line: Number(formatPlayerPropLine(parsed.line)),
        expectedMinutes: Number(expectedMinutes.toFixed(1)),
        sampleSize,
        playerConfidence,
        lineupProbability: lineup.probability,
        lineupTier: lineup.tier,
        lineupStatus: lineup.status,
        dataWarnings,
      };
    }

    return { odds, bookmakerBySelection, probabilities, marketNames, diagnostics, warnings: [...new Set(warnings)] };
  }

  private async getModel(competition: string = 'default'): Promise<DixonColesModel> {
    const cached = this.models.get(competition);
    if (cached) return cached;
    const inFlight = this.modelLoads.get(competition);
    if (inFlight) return inFlight;
    const load = (async () => {
      const saved = await this.db.getLatestModelParams(competition);
      if (saved) {
        const model = new DixonColesModel();
        model.setParams(this.sanitizeModelParams(saved.params));
        this.models.set(competition, model);
        this.poissonModels.set(competition, this.buildPoissonModel(saved.params));
        if (modelAProspectiveEnabled()) {
          const metadata = modelAParameterSourceMetadata('database_record', saved);
          this.modelParameterSources.set(model, metadata);
          const poisson = this.poissonModels.get(competition);
          if (poisson) this.modelParameterSources.set(poisson, metadata);
        }
      } else {
        this.models.set(competition, new DixonColesModel());
        this.poissonModels.set(competition, null);
        if (modelAProspectiveEnabled()) this.modelParameterSources.set(this.models.get(competition)!, modelAParameterSourceMetadata('default_parameters'));
      }
      return this.models.get(competition)!;
    })();
    this.modelLoads.set(competition, load);
    try {
      return await load;
    } finally {
      this.modelLoads.delete(competition);
    }
  }

  /**
   * Modello Poisson-xG per l'ensemble, ricostruito dai parametri salvati
   * (`poissonXg` nel blob model_params). null se assente (blob pre-ensemble)
   * → il blending diventa un no-op retrocompatibile. Carica da DB se non in cache,
   * così replay-calibrazione e predizione live usano SEMPRE lo stesso partner.
   */
  private async ensurePoissonModel(competition: string = 'default'): Promise<PoissonXgModel | null> {
    if (this.poissonModels.has(competition)) return this.poissonModels.get(competition) ?? null;
    const saved = await this.db.getLatestModelParams(competition);
    const built = saved ? this.buildPoissonModel(saved.params) : null;
    this.poissonModels.set(competition, built);
    if (built && modelAProspectiveEnabled()) this.modelParameterSources.set(built, modelAParameterSourceMetadata('database_record', saved));
    return built;
  }

  /** Estrae e valida i parametri Poisson-xG da un blob model_params salvato. */
  private buildPoissonModel(rawParams: any): PoissonXgModel | null {
    const raw = rawParams?.poissonXg;
    if (!raw || typeof raw !== 'object') return null;
    const leagueXG = Number(raw.leagueXG);
    const homeAdv = Number(raw.homeAdv);
    const levelScale = Number(raw.levelScale);
    if (![leagueXG, homeAdv, levelScale].every((v) => Number.isFinite(v) && v > 0)) return null;
    const coerceRates = (obj: any): Record<string, number> => {
      const out: Record<string, number> = {};
      for (const [team, value] of Object.entries(obj ?? {})) {
        const n = Number(value);
        if (Number.isFinite(n) && n > 0) out[team] = clamp(n, 0.1, 5);
      }
      return out;
    };
    const attackRate = coerceRates(raw.attackRate);
    const defRate = coerceRates(raw.defRate);
    if (Object.keys(attackRate).length === 0 || Object.keys(defRate).length === 0) return null;
    const params: PoissonXgParams = {
      leagueXG: clamp(leagueXG, 0.3, 4),
      homeAdv: clamp(homeAdv, 0.8, 1.4),
      levelScale: clamp(levelScale, 0.5, 2),
      attackRate,
      defRate,
    };
    return new PoissonXgModel(params);
  }

  async fitModelForCompetition(
    competition: string,
    season?: string,
    fromDate?: string,
    toDate?: string,
    options: { recomputeTeamAverages?: boolean } = {},
  ) {
    const rawMatches = await this.db.getMatches({ competition, season, fromDate, toDate });
    const matches: MatchData[] = rawMatches
      .filter((m: any) => m.home_goals !== null && m.away_goals !== null)
      .map((m: any) => ({
        matchId: m.match_id, homeTeamId: m.home_team_id, awayTeamId: m.away_team_id,
        date: new Date(m.date),
        homeGoals: m.home_goals, awayGoals: m.away_goals,
        homeXG: m.home_xg, awayXG: m.away_xg,
        competition: m.competition, season: m.season,
      }));

    if (matches.length < 20) throw new Error(`Dati insufficienti: ${matches.length} partite. Servono almeno 20.`);

    const prospectiveTrainingInputs = modelAProspectiveEnabled() ? modelATrainingInputEvidence(matches, new Date().toISOString()) : null;
    const teams = [...new Set(matches.flatMap(m => [m.homeTeamId, m.awayTeamId]))];
    const model = new DixonColesModel();
    const fittedParams = model.fitModel(matches, teams);
    const scaledParams = this.applyHomeAdvantageScale(fittedParams);
    model.setParams(scaledParams);

    // Ensemble: fit del modello Poisson-xG partner sugli stessi match; i suoi
    // parametri viaggiano nello stesso blob model_params sotto la chiave `poissonXg`
    // (persistenza condivisa, logica separata — vedi PoissonXgModel/ProbabilityEnsembleService).
    const poissonModel = new PoissonXgModel();
    const poissonParams = poissonModel.fit(matches);
    const params: any = { ...scaledParams, poissonXg: poissonParams };
    const prospectiveFitSource = modelAProspectiveEnabled()
      ? modelAParameterSourceMetadata('in_memory_fit', { params }, new Date().toISOString(), prospectiveTrainingInputs) : null;

    // Aggiorna i soli parametri del modello. Il sync Understat ricalcola gia le
    // statistiche squadra prima del fit e puo disattivare il secondo passaggio.
    const strengthsSavedInBatch = typeof (this.db as any).updateTeamModelStrengthsBatch === 'function';
    if (strengthsSavedInBatch) {
      await (this.db as any).updateTeamModelStrengthsBatch(teams.map((teamId) => ({
        teamId,
        attackStrength: params.attackParams[teamId] ?? 0,
        defenceStrength: params.defenceParams[teamId] ?? 0,
      })));
    }
    for (const teamId of teams) {
      if (!strengthsSavedInBatch && typeof (this.db as any).updateTeamModelStrengths === 'function') {
        await (this.db as any).updateTeamModelStrengths(
          teamId,
          params.attackParams[teamId] ?? 0,
          params.defenceParams[teamId] ?? 0,
        );
      } else if (!strengthsSavedInBatch) {
        const existing = await this.db.getTeam(teamId);
        if (!existing) continue;
        await this.db.upsertTeam({
          ...this.teamRowToObj(existing),
          teamId,
          attackStrength: params.attackParams[teamId] ?? 0,
          defenceStrength: params.defenceParams[teamId] ?? 0,
        });
      }
      if (options.recomputeTeamAverages !== false && typeof this.db.recomputeTeamAveragesBatch !== 'function') {
        await this.db.recomputeTeamAverages(teamId);
      }
    }

    if (options.recomputeTeamAverages !== false && typeof this.db.recomputeTeamAveragesBatch === 'function') {
      await this.db.recomputeTeamAveragesBatch(teams);
    }

    const logLikelihood = this.computeLL(model, matches);
    await this.db.saveModelParams(competition, season ?? 'all', params, matches.length, logLikelihood);
    this.models.set(competition, model);
    this.poissonModels.set(competition, poissonModel);
    if (prospectiveFitSource) {
      this.modelParameterSources.set(model, prospectiveFitSource);
      this.modelParameterSources.set(poissonModel, prospectiveFitSource);
    }
    this.invalidateCalibrationForCompetition(competition);

    return { matchesUsed: matches.length, logLikelihood, teams: teams.length };
  }

  private teamRowToObj(row: any) {
    return {
      teamId: row.team_id, name: row.name, shortName: row.short_name,
      country: row.country, competition: row.competition,
      avgHomeShots: row.avg_home_shots, avgAwayShots: row.avg_away_shots,
      avgHomeShotsOT: row.avg_home_shots_ot, avgAwayShotsOT: row.avg_away_shots_ot,
      avgHomeXG: row.avg_home_xg, avgAwayXG: row.avg_away_xg,
      avgYellowCards: row.avg_yellow_cards, avgRedCards: row.avg_red_cards,
      avgFouls: row.avg_fouls, shotsSuppression: row.shots_suppression,
      avgHomeCorners: row.avg_home_corners, avgAwayCorners: row.avg_away_corners,
    };
  }

  private computeLL(model: DixonColesModel, matches: MatchData[]): number {
    let ll = 0;
    for (const m of matches) {
      if (m.homeGoals === undefined || m.awayGoals === undefined) continue;
      const matrix = model.buildScoreMatrix(m.homeTeamId, m.awayTeamId);
      const hg = Math.min(m.homeGoals, matrix.maxGoals);
      const ag = Math.min(m.awayGoals, matrix.maxGoals);
      const p = matrix.probabilities[hg][ag];
      ll += Math.log(Math.max(1e-12, p));
    }
    return ll;
  }

  async predict(request: PredictionRequest, options: PredictionExecutionOptions = {}): Promise<PredictionResponse> {
    if (options.researchFixtureSnapshot !== undefined && (!options.researchFixtureSnapshot || typeof options.researchFixtureSnapshot !== 'object' || Array.isArray(options.researchFixtureSnapshot)))
      throw new Error('research_fixture_snapshot_invalid');
    if (options.researchFixtureSnapshot && (options.prospectiveOrigin !== 'prospective_a' || !options.prospectiveCollection || options.recordAudit !== false || options.sharedOdds))
      throw new Error('research_fixture_snapshot_invalid');
    if (options.researchFixtureSnapshot) options = { ...options, researchFixtureSnapshot: { ...options.researchFixtureSnapshot } };
    const operationalTime = options.asOf == null ? new Date() : new Date(options.asOf);
    if (!Number.isFinite(operationalTime.getTime())) throw new Error('invalid_prediction_as_of');
    const asOf = operationalTime.toISOString();
    if (options.sharedOdds) {
      validateSharedPredictionOdds(options.sharedOdds, asOf);
      request = { ...request, bookmakerOdds: { ...options.sharedOdds.odds },
        bookmakerBySelection: { ...options.sharedOdds.bookmakerBySelection }, oddsSource: options.sharedOdds.source };
    }
    // These are independent read-only lookups. Keep the subsequent schedule query
    // dependent on matchRow so its reference date remains exactly unchanged.
    const teamIds = [request.homeTeamId, request.awayTeamId];
    const teamsPromise = typeof (this.db as any).getTeamsByIds === 'function'
      ? (this.db as any).getTeamsByIds(teamIds)
      : Promise.all(teamIds.map((teamId) => this.db.getTeam(teamId)));
    const playersPromise = !isPlayerDataEnabled() ? Promise.resolve([]) : typeof (this.db as any).getPlayersByTeams === 'function'
      ? (this.db as any).getPlayersByTeams(teamIds)
      : Promise.all(teamIds.map((teamId) => this.db.getPlayersByTeam(teamId))).then((groups) => groups.flat());
    const coveragePromise = typeof (this.db as any).getTeamHistoricalCoverageBatch === 'function'
      ? (this.db as any).getTeamHistoricalCoverageBatch(teamIds, request.season)
      : Promise.all(teamIds.map((teamId) => this.db.getTeamHistoricalCoverage(teamId, request.season).catch(() => null)))
        .then((rows) => Object.fromEntries(teamIds.map((teamId, index) => [teamId, rows[index]])));
    const [model, teamRows, storedMatchRow, activePlayers, coverageByTeam] = await Promise.all([
      this.getModel(request.competition),
      teamsPromise,
      request.matchId ? this.db.getMatchById(request.matchId).catch(() => null) : Promise.resolve(null),
      playersPromise,
      coveragePromise.catch(() => ({})),
    ]);
    const matchRow = researchFixtureProjection(request, options, storedMatchRow, asOf);
    const homeTeam = teamRows.find((row: any) => String(row?.team_id) === request.homeTeamId) ?? null;
    const awayTeam = teamRows.find((row: any) => String(row?.team_id) === request.awayTeamId) ?? null;
    const activeHomePlayers = activePlayers.filter((row: any) => String(row?.team_id) === request.homeTeamId);
    const activeAwayPlayers = activePlayers.filter((row: any) => String(row?.team_id) === request.awayTeamId);
    const homeHistoricalCoverage = coverageByTeam[request.homeTeamId] ?? null;
    const awayHistoricalCoverage = coverageByTeam[request.awayTeamId] ?? null;
    const refereeName = resolvePredictionRefereeName(request.referee, matchRow?.referee);

    const referenceDate = String(matchRow?.date ?? '').trim() || undefined;
    const targetCompetition = request.competition ?? homeTeam?.competition ?? awayTeam?.competition ?? '';
    const targetSeason = request.season ?? matchRow?.season ?? '';
    const referee = refereeName
      ? await this.getPredictionReferee(refereeName, targetCompetition, asOf)
      : null;
    const destinationCompetitionId = destinationCompetitionIdFor(targetCompetition);
    const sourceCompetitionId = sourceCompetitionIdFor(targetCompetition);
    let homePromotedHistory: any[] = [];
    let awayPromotedHistory: any[] = [];
    if (destinationCompetitionId && sourceCompetitionId && targetSeason) {
      if (typeof (this.db as any).getPromotedTeamHistoryBatch === 'function') {
        const promotedByTeam = await (this.db as any).getPromotedTeamHistoryBatch(
          teamIds,
          sourceCompetitionId,
          destinationCompetitionId,
          targetSeason,
          targetCompetition,
          referenceDate,
        ).catch(() => ({}));
        homePromotedHistory = promotedByTeam[request.homeTeamId] ?? [];
        awayPromotedHistory = promotedByTeam[request.awayTeamId] ?? [];
      } else {
        [homePromotedHistory, awayPromotedHistory] = await Promise.all([
          this.db.getPromotedTeamHistory(request.homeTeamId, sourceCompetitionId, destinationCompetitionId, targetSeason, targetCompetition, referenceDate).catch(() => []),
          this.db.getPromotedTeamHistory(request.awayTeamId, sourceCompetitionId, destinationCompetitionId, targetSeason, targetCompetition, referenceDate).catch(() => []),
        ]);
      }
    }
    const homePromotedPrior = buildPromotedTeamPrior(homePromotedHistory, targetSeason);
    const awayPromotedPrior = buildPromotedTeamPrior(awayPromotedHistory, targetSeason);
    const lineupStatusRows = request.matchId && isPlayerAvailabilityEnabled()
      ? await this.db.getPlayerLineupStatuses(
          request.matchId,
          referenceDate && Date.parse(referenceDate) < Date.now() ? referenceDate : undefined,
        ).catch(() => [])
      : [];
    let homePlayers = activeHomePlayers;
    let awayPlayers = activeAwayPlayers;
    if (lineupStatusRows.length > 0) {
      const snapshotPlayerIds = [...new Set(lineupStatusRows
        .map((row: any) => String(row?.player_id ?? '').trim())
        .filter(Boolean))];
      // La ricerca e globale per ID: dopo un trasferimento la riga corrente ha
      // un team_id diverso, mentre lo snapshot conserva la squadra al kickoff.
      const snapshotPlayers = await this.db.getPlayersByIds(snapshotPlayerIds);
      // Un replay deve poter ricostruire la rosa al kickoff. Un giocatore oggi
      // trasferito resta candidato se compare in uno snapshot pre-partita;
      // gli ex giocatori senza evidenza per quella gara restano esclusi.
      homePlayers = mergeSnapshotRoster(activeHomePlayers, snapshotPlayers, lineupStatusRows, request.homeTeamId);
      awayPlayers = mergeSnapshotRoster(activeAwayPlayers, snapshotPlayers, lineupStatusRows, request.awayTeamId);
    }
    const lineupStatuses = buildOperationalLineupStatusMap(
      lineupStatusRows,
      [...(homePlayers ?? []), ...(awayPlayers ?? [])],
    );
    const scheduleByTeam = typeof (this.db as any).getTeamScheduleInsightsBatch === 'function'
      ? await (this.db as any).getTeamScheduleInsightsBatch(teamIds, referenceDate).catch(() => ({}))
      : Object.fromEntries(await Promise.all(teamIds.map(async (teamId) => [
          teamId,
          await this.db.getTeamScheduleInsights(teamId, referenceDate).catch(() => null),
        ])));
    const homeSchedule = scheduleByTeam[request.homeTeamId] ?? null;
    const awaySchedule = scheduleByTeam[request.awayTeamId] ?? null;
    const derivedRequest: PredictionRequest = {
      ...request,
      homeRestDays: request.homeRestDays ?? homeSchedule?.restDays ?? undefined,
      awayRestDays: request.awayRestDays ?? awaySchedule?.restDays ?? undefined,
      homeRecentMatchesCount: request.homeRecentMatchesCount ?? homeSchedule?.matchesInLast14Days ?? undefined,
      awayRecentMatchesCount: request.awayRecentMatchesCount ?? awaySchedule?.matchesInLast14Days ?? undefined,
    };
    if (!options.sportingViewOnly) await this.applyAdaptiveTuning(
      derivedRequest.competition ?? homeTeam?.competition ?? awayTeam?.competition ?? undefined,
      false, options.recommendationTuningScope);

    const context = this.contextBuilder.build({
      request: derivedRequest,
      homeTeam,
      awayTeam,
      referee,
      homePlayers,
      awayPlayers,
      playerShotStarters: playerShotStarterEvidence(lineupStatusRows, request.matchId, teamIds, asOf),
      homeHistoricalCoverage,
      awayHistoricalCoverage,
    });
    normalizeModelAContextXg(context, homeTeam, awayTeam);

    // A completed lower-division season provides real team evidence, but is
    // not equivalent to top-flight Understat history.  It can therefore lift
    // only the prudential coverage floor (never beyond MEDIUM), while keeping
    // the raw top-flight percentage visible for auditability.
    const rawMatchCoveragePercent = context.historicalCoverage.matchCoveragePercent;
    const homeEffectiveCoverage = effectiveCoverageWithPromotedPrior(
      context.historicalCoverage.home?.coveragePercent,
      homePromotedPrior,
    );
    const awayEffectiveCoverage = effectiveCoverageWithPromotedPrior(
      context.historicalCoverage.away?.coveragePercent,
      awayPromotedPrior,
    );
    if (homePromotedPrior && context.historicalCoverage.home) {
      context.historicalCoverage.home = {
        ...context.historicalCoverage.home,
        promotedTeamPrior: homePromotedPrior,
        effectiveCoveragePercent: homeEffectiveCoverage,
      };
    }
    if (awayPromotedPrior && context.historicalCoverage.away) {
      context.historicalCoverage.away = {
        ...context.historicalCoverage.away,
        promotedTeamPrior: awayPromotedPrior,
        effectiveCoveragePercent: awayEffectiveCoverage,
      };
    }
    if (homeEffectiveCoverage !== null && awayEffectiveCoverage !== null) {
      const effectiveMatchCoverage = Math.min(homeEffectiveCoverage, awayEffectiveCoverage);
      context.historicalCoverage.rawMatchCoveragePercent = rawMatchCoveragePercent;
      context.historicalCoverage.matchCoveragePercent = effectiveMatchCoverage;
      // Keep richness consistent with the same conservative coverage factor
      // used by PredictionContextBuilder, without ever manufacturing a full
      // history score from a lower-tier season.
      if (rawMatchCoveragePercent !== null) {
        const rawFactor = 0.70 + (clamp(Number(rawMatchCoveragePercent), 0, 100) / 100) * 0.30;
        const effectiveFactor = 0.70 + (effectiveMatchCoverage / 100) * 0.30;
        context.richnessScore = Number(clamp(
          Number(context.richnessScore) * (effectiveFactor / rawFactor),
          0.30,
          0.93,
        ).toFixed(3));
      }
    }

    const supp: SupplementaryData = context.supplementaryData;
    const competitiveness = context.competitiveness;
    const formCompetition = String(matchRow?.competition ?? targetCompetition).trim();
    const formSeason = String(matchRow?.season ?? targetSeason).trim();
    const kickoff = historicalTimestamp(referenceDate);
    const form = matchRow && formCompetition && formSeason && Number.isFinite(kickoff)
      && typeof this.db.getModelAFormMatches === 'function'
      ? modelARecentForm({
          matchId: request.matchId, homeTeamId: request.homeTeamId, awayTeamId: request.awayTeamId,
          competition: formCompetition, season: formSeason, date: new Date(kickoff),
        }, this.mapCompletedMatches(await this.db.getModelAFormMatches(
          formCompetition, formSeason, [request.homeTeamId, request.awayTeamId],
          new Date(Math.min(kickoff, operationalTime.getTime())).toISOString(),
        ).catch(() => [])), operationalTime)
      : undefined;
    const oneXTwoAdjustments = form
      ? modelAFormAdjustments(form, derivedRequest, competitiveness)
      : undefined;

    // n.4 — Assenze player-level -> correzione dell'xG squadra.
    // Il segnale generico homeKeyAbsences (conteggio) resta nel context
    // builder; qui la lista nominale dei giocatori assenti riduce l'xG
    // atteso in proporzione alla quota di xG che producono di solito.
    const hasAbsenceRequest =
      (request.homeAbsentPlayers?.length ?? 0) > 0 ||
      (request.awayAbsentPlayers?.length ?? 0) > 0;
    let lineupXgAdjustments: { home: LineupXgAdjustment; away: LineupXgAdjustment } | undefined;
    let effectiveHomeXG = context.homeXG;
    let effectiveAwayXG = context.awayXG;
    if (predictionEngineConfig.lineupXg.enableLineupXgAdjustment && hasAbsenceRequest) {
      const homeAdjustment = computeLineupXgAdjustment(homePlayers, request.homeAbsentPlayers);
      const awayAdjustment = computeLineupXgAdjustment(awayPlayers, request.awayAbsentPlayers);
      lineupXgAdjustments = { home: homeAdjustment, away: awayAdjustment };
      if (Number.isFinite(Number(effectiveHomeXG))) {
        effectiveHomeXG = Number((Number(effectiveHomeXG) * homeAdjustment.multiplier).toFixed(4));
      }
      if (Number.isFinite(Number(effectiveAwayXG))) {
        effectiveAwayXG = Number((Number(effectiveAwayXG) * awayAdjustment.multiplier).toFixed(4));
      }
    }

    const prospectiveInputs = !options.sportingViewOnly && modelAProspectiveEnabled() ? new ModelAInputCapture() : null;
    const dcModelSource = prospectiveInputs ? this.modelParameterSources.get(model) ?? modelAParameterSourceMetadata('not_observed') : null;
    prospectiveInputs?.observeSources('contextual', { fixture: matchRow, homeTeam, awayTeam, referee,
      homePlayers, awayPlayers, lineupStatusRows, homeHistoricalCoverage, awayHistoricalCoverage,
      homePromotedHistory, awayPromotedHistory, homeSchedule, awaySchedule, dcModelSource }, undefined, asOf);
    prospectiveInputs?.observe('contextual', {
      match: { matchId: request.matchId, homeTeamId: request.homeTeamId, awayTeamId: request.awayTeamId,
        kickoffAt: matchRow?.date ?? null, source: matchRow?.source ?? null, sourceMatchId: matchRow?.source_match_id ?? null },
      inputAsOf: asOf, request: derivedRequest, dcParameters: model.getParams(), dcModelSource,
      homeXG: effectiveHomeXG, awayXG: effectiveAwayXG, supplementaryData: supp,
      context, lineupXgAdjustments, ...(form ? { recentForm1X2: { ...form, adjustments: oneXTwoAdjustments } } : {}),
      sourceTimestamps: Object.fromEntries(Object.entries({ fixture: matchRow, homeTeam, awayTeam, referee })
        .map(([name, row]) => [name, modelASourceTimestampEvidence(row, new Date().toISOString(), asOf)])),
    });
    const prepared = prepareSharedForecast(model,
      request.homeTeamId,
      request.awayTeamId,
      effectiveHomeXG,
      effectiveAwayXG,
      supp,
    );
    const probs = prepared.full;

    // Ensemble DC + Poisson-xG sui mercati goal, PRIMA della calibrazione.
    // Stessa competizione usata per il profilo di calibrazione (sotto), così le
    // curve vengono applicate esattamente alle probabilità blendate.
    const ensembleCompetition = request.competition ?? homeTeam?.competition ?? awayTeam?.competition ?? undefined;
    const ensemblePoisson = await this.ensurePoissonModel(ensembleCompetition ?? 'default');
    const poissonModelSource = prospectiveInputs && ensemblePoisson
      ? this.modelParameterSources.get(ensemblePoisson) ?? modelAParameterSourceMetadata('not_observed') : null;
    prospectiveInputs?.observeSources('ensemble', { dcParameters: model.getParams(), poissonParameters: ensemblePoisson?.getParams() ?? null,
      dcModelSource, poissonModelSource }, undefined, asOf);
    prospectiveInputs?.observe('ensemble', {
      homeTeamId: request.homeTeamId, awayTeamId: request.awayTeamId,
      poissonParameters: ensemblePoisson?.getParams() ?? null, dcModelSource, poissonModelSource,
      ensembleConfig: predictionEngineConfig.ensemble, dcProbabilities: probs.flatProbabilities,
    });
    probs.flatProbabilities = finishSharedForecast(prepared, ensemblePoisson, predictionEngineConfig.ensemble).flatProbabilities;

    const statsMarketsEnabled = this.shouldEnableStatMarkets(supp);
    if (!statsMarketsEnabled) {
      probs.shotsTotal = {};
      probs.shotsHome.overUnder = {};
      probs.shotsAway.overUnder = {};
      probs.cards.overUnderYellow = {};
      probs.cards.overUnderTotal = {};
      probs.fouls.overUnder = {};
      if (probs.corners) probs.corners.overUnder = {};
    }
    this.applyStatMarketAvailability(probs, supp);

    // Arricchisci con mercati secondari
    this.enrichFlatProbabilities(probs.flatProbabilities);
    applyModelAOneXTwoForm(probs.flatProbabilities, model, prepared, ensemblePoisson, predictionEngineConfig.ensemble,
      effectiveHomeXG, effectiveAwayXG, oneXTwoAdjustments);
    if (oneXTwoAdjustments) {
      const { homeWin, draw, awayWin } = probs.flatProbabilities;
      Object.assign(probs, { homeWin, draw, awayWin });
    }
    probs.fouls.overUnder = {};
    if (probs.corners) probs.corners.overUnder = {};
    probs.flatProbabilities = this.dropUnavailableUnderstatMarkets(probs.flatProbabilities);

    // The charts already use these sporting forecasts; calibration below is for market analysis.
    if (options.sportingViewOnly) {
      return {
        algorithmVersion: ALGORITHM_VERSION,
        rankingVersion: RANKING_VERSION,
        backtestEngineVersion: BACKTEST_ENGINE_VERSION,
        matchId: request.matchId || uuidv4(),
        competition: ensembleCompetition,
        homeTeam: homeTeam?.name || 'Home',
        awayTeam: awayTeam?.name || 'Away',
        probabilities: probs,
        valueOpportunities: [],
        modelConfidence: context.richnessScore,
        richnessScore: Number(context.richnessScore ?? 0),
        historicalCoverage: context.historicalCoverage,
        lineupXgAdjustments,
        computedAt: operationalTime,
      };
    }

    // Allinea le chiavi delle quote. Le player props vengono valutate solo se esiste
    // una quota bookmaker corrispondente e il matching giocatore e non ambiguo.
    const normalizedOddsBase = this.normalizeBookmakerOdds(request.bookmakerOdds || {});
    const normalizedBookmakerBySelection: Record<string, string> = {};
    for (const [selection, rawBookmakerName] of Object.entries(request.bookmakerBySelection ?? {})) {
      const bookmakerName = String(rawBookmakerName ?? '').trim();
      if (!bookmakerName) continue;
      const normalizedSelection = this.normalizeBookmakerOdds({ [selection]: 2 });
      const alignedSelection = this.alignOddsKeys(normalizedSelection);
      for (const key of Object.keys(alignedSelection)) normalizedBookmakerBySelection[key] = bookmakerName;
      for (const key of Object.keys(normalizedSelection)) normalizedBookmakerBySelection[key] = bookmakerName;
    }
    const playerPropMarkets = this.buildPlayerPropMarkets({
      odds: normalizedOddsBase,
      bookmakerBySelection: request.bookmakerBySelection,
      homePlayers,
      awayPlayers,
      probabilities: probs,
      homeTeamName: homeTeam?.name || 'Home',
      awayTeamName: awayTeam?.name || 'Away',
      referee,
      leagueAvgYellowPerMatch: resolveLeagueAvgYellowPerMatch(
        request.competition ?? homeTeam?.competition ?? awayTeam?.competition,
      ),
      lineupStatuses,
    });
    Object.assign(probs.flatProbabilities, playerPropMarkets.probabilities);
    const normalizedOdds = { ...normalizedOddsBase, ...playerPropMarkets.odds };
    const alignedOdds = this.alignOddsKeys(normalizedOdds);
    const alignedBookmakerBySelection = {
      ...normalizedBookmakerBySelection,
      ...playerPropMarkets.bookmakerBySelection,
    };

    const marketNames = {
      ...this.getMarketNames(Object.keys(probs.flatProbabilities)),
      ...playerPropMarkets.marketNames,
    };
    const marketGroups = this.engine.buildMarketGroups(alignedOdds);
    const calibrationProfile = await this.getCalibrationProfile(
      ensembleCompetition,
      false,
      referenceDate && Date.parse(referenceDate) < Date.now() ? new Date(referenceDate) : undefined,
    );
    const factors = this.buildAnalysisFactors(derivedRequest, probs, homeTeam, awayTeam, competitiveness, supp);
    const homeSampleSize = Number((homeTeam as any)?.matchesPlayed ?? (homeTeam as any)?.matches ?? homePlayers.length ?? 0);
    const awaySampleSize = Number((awayTeam as any)?.matchesPlayed ?? (awayTeam as any)?.matches ?? awayPlayers.length ?? 0);

    // n.7 — Incertezza dei parametri dal bootstrap del modello: alimenta
    // uncertaintyFactor (stake, risk penalty, Kelly dinamico) nell'engine.
    let modelUncertainty: number | undefined;
    if (predictionEngineConfig.valueBetting.bootstrapUncertainty.enableBootstrapUncertainty) {
      try {
        const bootstrap = model.bootstrapLambdas(request.homeTeamId, request.awayTeamId, {
          matchCounts: {
            [request.homeTeamId]: homeSampleSize,
            [request.awayTeamId]: awaySampleSize,
          },
        });
        if (Number.isFinite(Number(bootstrap?.uncertaintyFactor))) {
          modelUncertainty = clamp(Number(bootstrap.uncertaintyFactor), 0, 1);
        }
      } catch {
        modelUncertainty = undefined;
      }
    }

    const exactOverUnder: Array<{ selection: string; probability: number; origin: 'vig' | 'board' }> = [];
    const analysisContext: ValueAnalysisContext = {
      richnessScore: Number(context.richnessScore ?? 0.3),
      analysisFactors: factors,
      teamSampleSize: {
        home: homeSampleSize,
        away: awaySampleSize,
      },
      hasXg: Number.isFinite(Number(context.homeXG)) && Number.isFinite(Number(context.awayXG)),
      hasPlayerData: homePlayers.length > 0 || awayPlayers.length > 0,
      hasRefereeData: Boolean(referee || (supp as any)?.referee || (supp as any)?.refereeProfile),
      competition: request.competition ?? homeTeam?.competition ?? awayTeam?.competition ?? undefined,
      enableMarketBlending: true,
      expectedGoals: Number(probs.lambdaHome ?? 0) + Number(probs.lambdaAway ?? 0),
      expectedCards: Number(probs.cards?.expectedTotalYellow ?? 0),
      expectedFouls: Number(probs.fouls?.expectedTotalFouls ?? 0),
      refereeAvgYellow: observedMarketMean((referee as any)?.avg_yellow_cards_per_game) ?? supp?.refereeStats?.avgYellow ?? 3.8,
      refereeAvgFouls: observedMarketMean((referee as any)?.avg_fouls_per_game) ?? supp?.refereeStats?.avgFouls ?? 22.4,
      refereeSampleSize: Number((referee as any)?.sample_size ?? (referee as any)?.games ?? supp?.refereeStats?.sampleSize ?? 0),
      leagueAvgYellow: Number(supp?.leagueAvgYellow ?? 3.8),
      leagueAvgFouls: Number(supp?.leagueAvgFouls ?? 22.4),
      isDerby: Boolean(supp?.isDerby),
      highStakes: Number(competitiveness ?? 0) >= 0.82,
      learnedBlendWeights: calibrationProfile.learnedBlendWeights,
      modelUncertainty,
      ...(modelAProspectiveEnabled() ? { onEffectiveProbability: (selection: string, probability: number, origin: 'vig' | 'board') => {
        if ((selection === 'over25' || selection === 'under25') && Number.isFinite(probability)) exactOverUnder.push({ selection, probability, origin });
      } } : {}),
    };
    const engineTuningAtAnalysis = this.engine.getAdaptiveTuning();
    prospectiveInputs?.observeSources('analysis', { calibrationProfile, adaptiveTuning: engineTuningAtAnalysis,
      sharedOdds: options.sharedOdds ?? null }, undefined, asOf);
    prospectiveInputs?.observe('analysis', {
      flatProbabilities: probs.flatProbabilities, marketGroups, marketNames,
      calibrationProfile, adaptiveTuning: engineTuningAtAnalysis, analysisContext,
      predictionConfig, predictionEngineConfig, alignedOdds, alignedBookmakerBySelection,
      sharedOdds: options.sharedOdds ?? null,
    });
    let prospectiveCalibrated: Record<string, number> | null = null;
    const enhanced = analyzeMarketsEnhanced({
      flatProbabilities: probs.flatProbabilities,
      marketGroups,
      marketNames,
      matchId: request.matchId,
      richnessScore: Number(context.richnessScore ?? 0.3),
      calibrationPoints: calibrationProfile.calibrationPoints,
      nCalibrationObs: calibrationProfile.nObservations,
      calibrationByFamily: calibrationProfile.byFamily,
      engine: this.engine,
      maxComboLegs: 3,
      minCombinedEV: 0.08,
      analysisContext,
      ...(modelAProspectiveEnabled() ? { onCalibratedProbabilities: (observed: Record<string, number>) => { prospectiveCalibrated = observed; } } : {}),
    });

    // Step 1: audit universale pre-filtro. Registriamo ogni probabilita del
    // catalogo calcolato, non solo le opportunita sopravvissute ai filtri.
    // EV/Kelly sono calcolati solo con una quota reale valida; senza quota
    // restano NULL e il motivo e' esplicito. Non usiamo quote sintetiche.
    if (request.matchId && options.recordAudit !== false) {
      try {
        const auditOdds = request.bookmakerOdds ?? {};
        const auditGroups = this.engine.buildMarketGroups(auditOdds);
        const auditRows = Object.entries(probs.flatProbabilities ?? {}).map(([selection, probability]) => {
          const rawProbability = Number(probability);
          const category = this.engine.categorizeSelection(selection);
          const group = auditGroups[selection];
          const odds = Number(group?.odds ?? auditOdds[selection]);
          const validOdds = Number.isFinite(odds) && odds > 1;
          const companions = (group?.companions ?? []).filter((value: number) => Number.isFinite(value) && value > 1);
          const evReason = validOdds
            ? this.engine.getPredictionEvReason(selection, category, companions.length)
            : 'missing_odds';
          const ev = validOdds && rawProbability > 0 && rawProbability < 1
            ? this.engine.computeExpectedValue(rawProbability, odds)
            : null;
          const kelly = ev != null ? this.engine.kellyFraction(rawProbability, odds) : null;
          const implied = validOdds ? this.engine.impliedProbabilityFromOdds(odds) : null;
          return {
            predictionId: uuidv4(),
            matchId: request.matchId,
            market: category,
            selection,
            rawProbability,
            calibratedProbability: null,
            modelVersion: ALGORITHM_VERSION,
            source: String(request.oddsSource ?? '').trim() || 'unknown',
            oddsAtPrediction: validOdds ? odds : null,
            impliedProbability: implied,
            novigProbability: companions.length > 0 && validOdds
              ? this.engine.impliedProbabilityNoVig(odds, [odds, ...companions])
              : null,
            hasComplementaryOdds: companions.length > 0,
            ev: ev == null ? null : Number(ev),
            evReason,
            kelly: kelly == null ? null : Number(kelly),
            confidenceComputed: null,
            snapshotType: 'update',
            sampleSizeAtTime: Number(
              calibrationProfile.byFamily[category]?.nObservations
                ?? calibrationProfile.nObservations
                ?? 0
            ),
            isPromotedToBet: false,
            loggingFlags: {
              hasFullMarketLogging: true,
              hasImmutabilityEnforced: true,
              hasGenericVoidHandling: true,
              hasConfigurableThresholds: true,
            },
          };
        });
        await this.db.appendPredictions(auditRows);
      } catch (error: any) {
        console.warn('[PredictionAudit] Impossibile archiviare il catalogo pre-filtro:', error?.message ?? error);
      }
    }

    const minimumCalibrationSample = Math.max(1, Number(process.env.PREDICTION_MIN_CALIBRATION_SAMPLE ?? 30));
    const anomalousEvPercent = Math.max(0, Number(process.env.PREDICTION_ANOMALOUS_EV_PERCENT ?? 15));
    const applyPrudentialGate = (opportunity: any): any => {
      const ev = Number(opportunity.expectedValue ?? 0);
      const anomaly = ev > anomalousEvPercent;
      const withCalibrationEvidence = attachIsotonicCalibrationEvidence(
        opportunity,
        calibrationProfile,
        (selection) => this.engine.categorizeSelection(selection),
      );
      const gated = applyCalibrationSampleGate(withCalibrationEvidence, minimumCalibrationSample);
      const warnings = new Set<string>(gated.dataWarnings ?? []);
      if (anomaly) warnings.add('anomalous_ev_requires_review');
      const bookmakerName = String(alignedBookmakerBySelection[opportunity.selection] ?? '').trim();
      return {
        ...gated,
        ...(bookmakerName ? { bookmakerName } : {}),
        dataWarnings: Array.from(warnings),
      };
    };
    const valueOpportunities = enhanced.allBets.map((opportunity) => {
      const diagnostic = playerPropMarkets.diagnostics[opportunity.selection];
      const withCoverage = applyHistoricalCoverageGate(
        diagnostic ? { ...opportunity, ...diagnostic } : opportunity,
        context.historicalCoverage.matchCoveragePercent,
      );
      return applyPrudentialGate(withCoverage);
    });
    const singleMatchCandidateBoard = this.engine.buildSingleMatchCandidateBoard(
      probs.flatProbabilities,
      marketGroups,
      marketNames,
      analysisContext
    ).map((opportunity) => {
      const diagnostic = playerPropMarkets.diagnostics[opportunity.selection];
      const withCoverage = applyHistoricalCoverageGate(
        diagnostic ? { ...opportunity, ...diagnostic } : opportunity,
        context.historicalCoverage.matchCoveragePercent,
      );
      return applyPrudentialGate(withCoverage);
    });
    const speculativeOpportunities = enhanced.speculativeBets.map((opportunity) =>
      applyPrudentialGate(opportunity)
    );

    const bestValue = this.computeBestValueOpportunity(valueOpportunities, factors, singleMatchCandidateBoard);
    const modelConfidence = context.richnessScore;
    const dataQuality = buildPredictionDataQuality({
      context, homeTeam, awayTeam, homePlayers, awayPlayers, referee,
      odds: alignedOdds, opportunity: bestValue.bestValueOpportunity,
    });

    const hasRealOdds = request.oddsSource === 'odds_api' || request.oddsSource === 'historical_bookmaker_snapshot';
    const canonical = pickCanonicalBetRecommendation<BetOpportunity | BestValueOpportunityExplanation>({
      bestValueOpportunity: hasRealOdds ? bestValue.bestValueOpportunity : null,
      valueOpportunities: hasRealOdds ? valueOpportunities : [],
    });
    const codeHash = operationalPredictionCodeHash();
    const configHash = recommendationStateHash({ predictionConfig, predictionEngineConfig,
      minimumCalibrationSample, anomalousEvPercent });
    const modelState = { dc: model.getParams(), poisson: ensemblePoisson?.getParams() ?? null,
      calibrationProfile, adaptiveTuning: engineTuningAtAnalysis };
    const modelHash = recommendationStateHash(modelState);
    const canonicalRecommendation: CanonicalRecommendationPacket<BetOpportunity | BestValueOpportunityExplanation> = {
      ...canonical,
      asOf,
      model: { source: 'PredictionService', version: `APP-A-${recommendationStateHash({ codeHash, configHash, modelHash }).slice(0, 20)}`,
        codeHash, configHash, stateHash: recommendationStateHash({ modelState, request: derivedRequest,
          context, modelUncertainty, probabilities: probs.flatProbabilities, opportunities: valueOpportunities,
          selected: canonical.selected }) },
      odds: { source: String(request.oddsSource ?? 'unknown'), capturedAt: options.sharedOdds?.capturedAt ?? null,
        bookmakerBySelection: { ...alignedBookmakerBySelection } },
      probabilities: { raw: { ...probs.flatProbabilities }, decision: Object.fromEntries([
        ...valueOpportunities, ...canonical.ranked,
      ].map((opportunity) => [opportunity.selection, Number(opportunity.ourProbability) / 100])) },
    };

    if (modelAProspectiveEnabled() && !options.suppressProspective) {
      try {
        const receipt = scheduleModelAProspective(this.db, {
          match: matchRow, request, asOf, origin: options.prospectiveOrigin ?? 'internal',
          collection: options.prospectiveCollection, researchCalendar: options.researchFixtureSnapshot,
          provenance: prospectiveInputs?.finish(),
          model: canonicalRecommendation.model, contextual: probs.flatProbabilities,
          calibrated: prospectiveCalibrated, decision: canonicalRecommendation.probabilities.decision,
          selected: canonical.selected, exactCandidates: exactOverUnder, odds: options.sharedOdds, modelParametersHash: modelHash,
          calibration: { profileHash: recommendationStateHash(calibrationProfile), globalSamples: calibrationProfile.nObservations,
            overSamples: calibrationProfile.byFamily.goal_over?.nObservations ?? null,
            underSamples: calibrationProfile.byFamily.goal_under?.nObservations ?? null,
            overCurve: (calibrationProfile.byFamily.goal_over?.points?.length ?? 0) >= 2 ? 'family'
              : calibrationProfile.calibrationPoints.length >= 2 ? 'global' : 'unavailable',
            underCurve: (calibrationProfile.byFamily.goal_under?.points?.length ?? 0) >= 2 ? 'family'
              : calibrationProfile.calibrationPoints.length >= 2 ? 'global' : 'unavailable' },
        });
        try { options.onProspectiveRecord?.(receipt); }
        catch { console.error('[ModelAProspective] recording observer failed'); }
      } catch (error) { console.error('[ModelAProspective] capture failed:', error); }
    }

    return {
      canonicalRecommendation,
      algorithmVersion: ALGORITHM_VERSION,
      rankingVersion: RANKING_VERSION,
      backtestEngineVersion: BACKTEST_ENGINE_VERSION,
      matchId: request.matchId || uuidv4(),
      competition: request.competition ?? homeTeam?.competition ?? awayTeam?.competition ?? undefined,
      homeTeam: homeTeam?.name || 'Home',
      awayTeam: awayTeam?.name || 'Away',
      probabilities: probs,
      valueOpportunities,
      comboBets: enhanced.comboBets,
      speculativeOpportunities,
      bestValueOpportunity: bestValue.bestValueOpportunity,
      bestBetDecision: bestValue.bestBetDecision,
      bestBetAlternatives: bestValue.bestBetAlternatives,
      bestBetStatus: bestValue.bestBetStatus,
      bestBetReason: bestValue.bestBetReason,
      riskAdjustedBestScore: bestValue.riskAdjustedBestScore,
      playerPropWarnings: playerPropMarkets.warnings,
      analysisFactors: factors,
      modelConfidence,
      richnessScore: Number(context.richnessScore ?? 0),
      historicalCoverage: context.historicalCoverage,
      dataQuality,
      modelUncertainty,
      lineupXgAdjustments,
      computedAt: options.asOf == null ? new Date() : operationalTime,
    };
  }

  private enrichFlatProbabilities(flat: Record<string, number>): void {
    enrichFlatProbabilitiesInternal(flat);
    // bttsNo è già calcolato in DixonColesModel, rimosso duplicato
  }

  private alignOddsKeys(odds: Record<string, number>): Record<string, number> {
    return alignOddsKeysInternal(odds);
  }

  getMarketNames(selections: string[]): Record<string, string> {
    const names: Record<string, string> = {
      homeWin: '1X2 - Vittoria Casa',
      draw: '1X2 - Pareggio',
      awayWin: '1X2 - Vittoria Ospite',
      homewin: '1X2 - Vittoria Casa',
      awaywin: '1X2 - Vittoria Ospite',
      double_chance_1x: 'Double Chance 1X',
      double_chance_x2: 'Double Chance X2',
      double_chance_12: 'Double Chance 12',
      dnb_home: 'Draw No Bet - Casa',
      dnb_away: 'Draw No Bet - Ospite',
      btts: 'Goal/Goal - Si',
      bttsNo: 'Goal/Goal - No',
      over25: 'Over 2.5 Goal',
      under25: 'Under 2.5 Goal',
      over15: 'Over 1.5 Goal',
      over35: 'Over 3.5 Goal',
      under05: 'Under 0.5 Goal',
    };

    const formatLine = (raw: string): string => {
      const n = Number(raw);
      return isFinite(n) ? n.toFixed(1) : raw;
    };

    const dynamicName = (selection: string): string | null => {
      const playerProp = parsePlayerPropSelectionKey(selection);
      if (playerProp) {
        const side = playerProp.side === 'over' ? 'Over' : 'Under';
        const line = formatPlayerPropLine(playerProp.line);
        if (playerProp.marketType === 'shots') return `Giocatore ${playerProp.playerId} ${side} ${line} tiri`;
        if (playerProp.marketType === 'sot') return `Giocatore ${playerProp.playerId} ${side} ${line} tiri in porta`;
        return `Giocatore ${playerProp.playerId} cartellino ${side} ${line}`;
      }

      const m = selection.match(STAT_MARKET_KEY_RE);
      if (m) {
        const labels: Record<string, string> = {
          shots_total: 'Tiri Totali', shots_home: 'Tiri Casa', shots_away: 'Tiri Ospite',
          fouls: 'Falli Totali', yellow: 'Gialli Totali', cards_total: 'Cartellini Pesati',
          sot_total: 'Tiri in Porta Totali', corners: 'Angoli Totali'
        };
        return `${labels[m[1]] ?? m[1]} ${m[2] === 'over' ? 'Over' : 'Under'} ${formatLine(m[3])}`;
      }

      const compactStats = selection.match(/^(shots|shotshome|shotsaway|shotsot|corners|yellow|cardstotal|fouls)(Over|Under)(\d+)$/i);
      if (compactStats) {
        const labels: Record<string, string> = {
          shots: 'Tiri Totali',
          shotshome: 'Tiri Casa',
          shotsaway: 'Tiri Ospite',
          shotsot: 'Tiri in Porta Totali',
          corners: 'Angoli Totali',
          yellow: 'Gialli Totali',
          cardstotal: 'Cartellini Pesati',
          fouls: 'Falli Totali',
        };
        const side = compactStats[2].toLowerCase() === 'over' ? 'Over' : 'Under';
        const line = `${compactStats[3].slice(0, -1)}.${compactStats[3].slice(-1)}`;
        return `${labels[compactStats[1].toLowerCase()] ?? compactStats[1]} ${side} ${line}`;
      }

      const cornersMatch = selection.match(/^corners(Over|Under)(\d+)$/);
      if (cornersMatch) {
        const line = `${cornersMatch[2].slice(0, -1)}.${cornersMatch[2].slice(-1)}`;
        return `Angoli ${cornersMatch[1] === 'Over' ? 'Over' : 'Under'} ${line}`;
      }

      const teamTotal = selection.match(/^team_(home|away)_(over|under)_([0-9]+(?:\.[0-9]+)?)$/);
      if (teamTotal) return `Goal ${teamTotal[1] === 'home' ? 'Casa' : 'Ospite'} ${teamTotal[2] === 'over' ? 'Over' : 'Under'} ${formatLine(teamTotal[3])}`;

      const goal = selection.match(/^(over|under)(\d+)$/);
      if (goal && goal[2].length >= 2) {
        const line = `${goal[2].slice(0, -1)}.${goal[2].slice(-1)}`;
        return `${goal[1] === 'over' ? 'Over' : 'Under'} ${line} Goal`;
      }

      return null;
    };

    for (const key of selections) {
      if (!names[key]) {
        const inferred = dynamicName(key);
        if (inferred) names[key] = inferred;
      }
    }
    return names;
  }

  private inferSelectionDirection(selection: string): number {
    const k = String(selection ?? '').toLowerCase();
    if (k === 'homewin' || k === 'dnb_home' || k === 'double_chance_1x' || k.startsWith('hcp_home') || k.startsWith('team_home_') || k.startsWith('ahcp_')) return 1;
    if (k === 'awaywin' || k === 'dnb_away' || k === 'double_chance_x2' || k.startsWith('hcp_away') || k.startsWith('team_away_') || k.startsWith('ahcp_away_')) return -1;
    return 0;
  }

  private buildHumanBestPickExplanation(
    opportunity: BetOpportunity,
    factors: AnalysisFactors
  ): { selectionLabel: string; humanSummary: string; humanReasons: string[] } {
    const selection = String(opportunity.selection ?? '').toLowerCase();
    const selectionLabel =
      this.getMarketNames([opportunity.selection])[opportunity.selection]
      ?? opportunity.marketName
      ?? opportunity.selection;
    const category = this.engine.categorizeSelection(opportunity.selection);
    const direction = this.inferSelectionDirection(opportunity.selection);

    const homeSide = direction >= 0 ? 'la squadra di casa' : 'la squadra ospite';
    const awaySide = direction >= 0 ? 'la squadra ospite' : 'la squadra di casa';
    const reasons: string[] = [];

    const pushUnique = (text: string) => {
      if (!text || reasons.includes(text)) return;
      reasons.push(text);
    };

    if (category === 'goal_1x2') {
      if (selection === 'draw') {
        pushUnique('Il match appare piu equilibrato del normale e non si vede un vantaggio netto da una parte sola.');
      } else if (selection === 'btts' || selection === 'bttsno') {
        pushUnique(
          selection === 'btts'
            ? 'La partita ha segnali da gara in cui entrambe possono costruire occasioni utili.'
            : 'Il quadro atteso lascia spazio a una partita piu bloccata almeno da una delle due parti.'
        );
      } else {
        pushUnique(`La lettura complessiva del match spinge piu verso ${homeSide} che verso ${awaySide}.`);
      }
    } else if (category === 'goal_ou') {
      pushUnique(
        selection.includes('over')
          ? 'La partita ha segnali da ritmo abbastanza alto e da occasioni distribuite su piu fasi del match.'
          : 'Il match sembra piu controllato che aperto e la linea scelta segue meglio questo tipo di sviluppo.'
      );
    } else if (category === 'shots' || category === 'shots_ot') {
      pushUnique(
        selection.includes('over')
          ? 'Il volume offensivo atteso rende questa linea la piu coerente tra le opzioni disponibili.'
          : 'Il ritmo previsto non giustifica una soglia statistica troppo alta su questo mercato.'
      );
    } else if (category === 'corners') {
      pushUnique(
        selection.includes('over')
          ? 'La lettura del match suggerisce abbastanza pressione e sviluppo laterale da sostenere una linea alta sugli angoli.'
          : 'Il tipo di partita atteso non spinge verso un numero alto di calci d angolo.'
      );
    } else if (category === 'fouls' || category === 'yellow_cards') {
      pushUnique(
        selection.includes('over')
          ? 'Il contesto della gara suggerisce una partita piu fisica e spezzettata del normale.'
          : 'Il quadro disciplinare atteso resta abbastanza pulito e non spinge verso una gara troppo ruvida.'
      );
    } else {
      pushUnique('Tra le quote disponibili, questa segue meglio la lettura complessiva della partita.');
    }

    if (Math.abs(factors.homeAdvantageIndex) > 0.18 && direction !== 0) {
      pushUnique(
        factors.homeAdvantageIndex * direction > 0
          ? `${homeSide.charAt(0).toUpperCase() + homeSide.slice(1)} parte con un vantaggio territoriale credibile.`
          : `${awaySide.charAt(0).toUpperCase() + awaySide.slice(1)} ha argomenti per limitare il fattore campo.`
      );
    }

    if (Math.abs(factors.formDelta) > 0.18) {
      pushUnique(`Il momento recente premia ${factors.formDelta > 0 ? 'la squadra di casa' : 'la squadra ospite'}.`);
    }

    if (Math.abs(factors.motivationDelta) > 0.15) {
      pushUnique(`Sul piano degli obiettivi la spinta sembra maggiore per ${factors.motivationDelta > 0 ? 'la squadra di casa' : 'la squadra ospite'}.`);
    }

    if (Math.abs(factors.restDelta) > 0.14) {
      pushUnique(`Sul piano della freschezza arriva meglio ${factors.restDelta > 0 ? 'la squadra di casa' : 'la squadra ospite'}.`);
    }

    if (Math.abs(factors.scheduleLoadDelta) > 0.12) {
      pushUnique(`Il calendario recente pesa di piu su ${factors.scheduleLoadDelta > 0 ? 'chi gioca fuori casa' : 'chi gioca in casa'}.`);
    }

    if (Math.abs(factors.suspensionsDelta) > 0.12) {
      pushUnique(`Le assenze pesano di piu su ${factors.suspensionsDelta > 0 ? 'chi gioca fuori casa' : 'chi gioca in casa'}.`);
    }

    if ((category === 'fouls' || category === 'yellow_cards') && factors.competitiveness > 0.55) {
      pushUnique('La posta della partita e abbastanza alta da aumentare contrasti e interruzioni.');
    }

    if ((category === 'fouls' || category === 'yellow_cards') && Math.abs(factors.disciplinaryDelta) > 0.12) {
      pushUnique('C e un segnale disciplinare che rende plausibile una gara meno pulita del solito.');
    }

    while (reasons.length < 2) {
      pushUnique(
        category === 'goal_1x2'
          ? 'E la scelta piu lineare rispetto a come si distribuiscono i principali scenari della partita.'
          : category === 'goal_ou'
            ? 'E la linea che resta piu coerente anche se il match cambia leggermente ritmo durante la gara.'
            : category === 'shots' || category === 'shots_ot'
              ? 'La soglia scelta resta la piu stabile rispetto al volume statistico previsto.'
              : category === 'corners'
                ? 'La soglia scelta resta la piu coerente con il tipo di sviluppo territoriale atteso.'
              : category === 'fouls' || category === 'yellow_cards'
                ? 'Il tipo di partita atteso sostiene questa lettura in modo piu regolare delle alternative.'
                : 'Resta la giocata piu ordinata e sostenibile tra quelle disponibili.'
      );
    }

    const humanSummary =
      `${selectionLabel} e il pronostico finale consigliato per questa partita, ` +
      `${reasons[0].charAt(0).toLowerCase() + reasons[0].slice(1)}`;

    return {
      selectionLabel,
      humanSummary,
      humanReasons: reasons.slice(0, 3),
    };
  }

  private buildLearningLessonsFromDiagnostics(
    diagnostics: SelectionDiagnostics,
    wasAlreadyValueBet: boolean
  ): string[] {
    const lessons: string[] = [];
    const push = (text: string) => {
      if (!text || lessons.includes(text)) return;
      lessons.push(text);
    };

    if (wasAlreadyValueBet) {
      push('La linea vincente era gia considerata valida dal motore, ma il ranking finale ha premiato un altra selezione.');
      push('Serve ridurre i casi in cui due value bet vicine vengono separate troppo dal peso del ranking finale.');
    }

    if (diagnostics.rejectionCodes.includes('ev_below_threshold')) {
      push(`La linea e stata scartata per margine stimato troppo basso rispetto alla soglia ${diagnostics.minEvThreshold.toFixed(2)}% della categoria ${diagnostics.marketCategory}.`);
    }
    if (diagnostics.rejectionCodes.includes('coherence_too_low')) {
      push('Il modello era troppo lontano dal prezzo del mercato, quindi la selezione e stata trattata come segnale poco affidabile.');
    }
    if (diagnostics.rejectionCodes.includes('edge_no_vig_non_positive')) {
      push('Anche togliendo il margine bookmaker non emergeva un vantaggio sufficiente, quindi il motore ha preferito non forzare la giocata.');
    }
    if (diagnostics.rejectionCodes.includes('odds_out_of_range')) {
      push('La quota era fuori dal range operativo previsto per evitare linee troppo estreme o poco stabili.');
    }
    if (diagnostics.rejectionCodes.includes('kelly_non_positive')) {
      push('Lo stake ottimale risultava nullo, quindi il motore non la riteneva sostenibile da giocare.');
    }
    if (diagnostics.rejectionCodes.includes('missing_market_data')) {
      push('Il mercato non era coperto in modo sufficiente dallo snapshot quote o dalle probabilita interne, quindi non era realmente valutabile.');
    }

    if (lessons.length === 0) {
      push('Non emerge un errore meccanico singolo: il match e uno di quelli in cui una linea vincente resta plausibile solo a posteriori.');
    }

    return lessons.slice(0, 4);
  }

  private computeClvLearningAdjustment(
    baseLearningWeight: number,
    resultStatus: 'WON' | 'LOST' | 'VOID' | 'UNKNOWN',
    clv?: number | null
  ): Pick<CompletedMatchLearningReview, 'learningWeight' | 'clvLearningSignal' | 'clvAdjustedLearningWeight' | 'outcomeVsMarketAssessment' | 'clvProcessScore'> {
    if (resultStatus !== 'WON' && resultStatus !== 'LOST') {
      return {
        learningWeight: baseLearningWeight,
        clvLearningSignal: 'missing_clv',
        clvAdjustedLearningWeight: baseLearningWeight,
        outcomeVsMarketAssessment: 'unknown_clv',
        clvProcessScore: 0,
      };
    }

    const clvValue = Number(clv);
    if (!Number.isFinite(clvValue)) {
      return {
        learningWeight: baseLearningWeight,
        clvLearningSignal: 'missing_clv',
        clvAdjustedLearningWeight: baseLearningWeight,
        outcomeVsMarketAssessment: 'unknown_clv',
        clvProcessScore: 0,
      };
    }

    const positiveClv = clvValue > 0;
    const outcomeVsMarketAssessment =
      positiveClv && resultStatus === 'WON' ? 'good_process_good_result' :
      positiveClv && resultStatus === 'LOST' ? 'good_process_bad_result' :
      resultStatus === 'WON' ? 'bad_process_good_result' :
      'bad_process_bad_result';
    const clvLearningSignal =
      positiveClv && resultStatus === 'WON' ? 'positive_clv_won' :
      positiveClv && resultStatus === 'LOST' ? 'positive_clv_lost' :
      resultStatus === 'WON' ? 'negative_clv_won' :
      'negative_clv_lost';
    const multiplier =
      outcomeVsMarketAssessment === 'good_process_good_result' ? 1 :
      outcomeVsMarketAssessment === 'good_process_bad_result' ? 0.45 :
      outcomeVsMarketAssessment === 'bad_process_good_result' ? 0.55 :
      1.25;
    const adjusted = Number(clamp(baseLearningWeight * multiplier, 0.15, 1).toFixed(3));
    const clvProcessScore =
      outcomeVsMarketAssessment === 'good_process_good_result' ? 1 :
      outcomeVsMarketAssessment === 'good_process_bad_result' ? 0.45 :
      outcomeVsMarketAssessment === 'bad_process_good_result' ? -0.35 :
      -1;

    return {
      learningWeight: adjusted,
      clvLearningSignal,
      clvAdjustedLearningWeight: adjusted,
      outcomeVsMarketAssessment,
      clvProcessScore,
    };
  }

  buildCompletedMatchLearningReview(
    prediction: PredictionResponse,
    matchRow: any,
    bookmakerOdds: Record<string, number>,
    options?: {
      source?: 'historical_bookmaker_snapshot' | 'model_estimated_replay';
      learningWeight?: number;
      clv?: number | null;
      clvMissingReason?: string | null;
    }
  ): CompletedMatchLearningReview {
    const reviewSource = options?.source ?? 'historical_bookmaker_snapshot';
    const learningWeight = Number(
      clamp(
        Number(options?.learningWeight ?? (reviewSource === 'historical_bookmaker_snapshot' ? 1 : 0.35)),
        0.15,
        1,
      ).toFixed(3)
    );
    const recommended = prediction.bestValueOpportunity ?? null;
    const recommendedResult = recommended
      ? this.evaluateSelectionForMatch(String(recommended.selection ?? ''), matchRow)
      : null;
    const learningFields = this.computeClvLearningAdjustment(
      learningWeight,
      (recommendedResult?.status ?? 'UNKNOWN') as 'WON' | 'LOST' | 'VOID' | 'UNKNOWN',
      options?.clvMissingReason ? null : options?.clv
    );
    const marketNames = this.getMarketNames(Object.keys(prediction.probabilities?.flatProbabilities ?? {}));

    const winningSelections = Object.keys(bookmakerOdds ?? {})
      .map((selection) => {
        const result = this.evaluateSelectionForMatch(selection, matchRow);
        if (!result || result.status !== 'WON') return null;
        const diagnostics = this.engine.diagnoseSelection(
          prediction.probabilities?.flatProbabilities ?? {},
          bookmakerOdds ?? {},
          selection,
          marketNames
        );
        const valueOpp = (prediction.valueOpportunities ?? []).find((o) => String(o.selection ?? '') === String(selection));
        return {
          selection,
          result,
          diagnostics,
          wasAlreadyValueBet: Boolean(valueOpp),
          valueOpp: valueOpp ?? null,
        };
      })
      .filter(Boolean) as Array<{
        selection: string;
        result: { status: 'WON' | 'LOST' | 'VOID'; reason: string };
        diagnostics: SelectionDiagnostics;
        wasAlreadyValueBet: boolean;
        valueOpp: BetOpportunity | null;
      }>;

    const alternativeWinningSelections = winningSelections.filter(
      (entry) => String(entry.selection) !== String(recommended?.selection ?? '')
    );

    alternativeWinningSelections.sort((a, b) => {
      if (a.wasAlreadyValueBet !== b.wasAlreadyValueBet) return a.wasAlreadyValueBet ? -1 : 1;
      if (a.diagnostics.passed !== b.diagnostics.passed) return a.diagnostics.passed ? -1 : 1;
      return Number(b.diagnostics.expectedValue ?? -999) - Number(a.diagnostics.expectedValue ?? -999);
    });

    const missed = alternativeWinningSelections[0] ?? null;
    const recommendedSelection = recommended
      ? {
          selection: String(recommended.selection ?? ''),
          selectionLabel: recommended.selectionLabel ?? recommended.marketName,
          marketName: recommended.marketName,
          bookmakerOdds: Number(recommended.bookmakerOdds ?? 0),
          result: (recommendedResult?.status ?? 'UNKNOWN') as 'WON' | 'LOST' | 'VOID' | 'UNKNOWN',
        }
      : null;

    if (recommended && recommendedResult?.status === 'WON') {
      return {
        reviewType: 'model_confirmed',
        reviewSource,
        ...learningFields,
        headline: 'Pronostico finale confermato',
        humanSummary: 'La selezione finale ha letto correttamente il match. Non c e un errore da correggere su questa partita.',
        lessons: [
          'Il ranking finale ha scelto una linea che ha retto anche sul risultato reale.',
          'Questa partita conferma che il bilanciamento attuale tra filtro value e ranking finale, qui, ha funzionato.'
        ],
        recommendedSelection,
        missedWinningSelection: missed
          ? {
              selection: missed.selection,
              selectionLabel: marketNames[missed.selection] ?? missed.selection,
              marketName: missed.valueOpp?.marketName ?? marketNames[missed.selection] ?? missed.selection,
              bookmakerOdds: missed.diagnostics.bookmakerOdds,
              result: missed.result.status,
              wasAlreadyValueBet: missed.wasAlreadyValueBet,
              diagnostics: missed.diagnostics,
            }
          : null,
      };
    }

    if (!missed) {
      return {
        reviewType: 'no_actionable_signal',
        reviewSource,
        ...learningFields,
        headline: 'Nessuna correzione chiara dal post-partita',
        humanSummary: 'Con i mercati effettivamente salvati per questa partita non emerge una linea vincente alternativa abbastanza leggibile da usarla come correzione affidabile.',
        lessons: [
          'Non tutte le partite perse producono un errore strutturale correggibile.',
          'Forzare l algoritmo a rincorrere ogni esito vincente a posteriori aumenterebbe l overfitting e peggiorerebbe il modello.'
        ],
        recommendedSelection,
        missedWinningSelection: null,
      };
    }

    const missedSelection = {
      selection: missed.selection,
      selectionLabel: marketNames[missed.selection] ?? missed.selection,
      marketName: missed.valueOpp?.marketName ?? marketNames[missed.selection] ?? missed.selection,
      bookmakerOdds: missed.diagnostics.bookmakerOdds,
      result: missed.result.status,
      wasAlreadyValueBet: missed.wasAlreadyValueBet,
      diagnostics: missed.diagnostics,
    };

    if (missed.wasAlreadyValueBet) {
      return {
        reviewType: 'ranking_error',
        reviewSource,
        ...learningFields,
        headline: 'Linea vincente gia vista ma non scelta come finale',
        humanSummary: `${missedSelection.selectionLabel} aveva gia segnali utili, ma il ranking finale ha preferito ${recommendedSelection?.selectionLabel ?? 'un altra selezione'} e qui il match ha punito quella scelta.`,
        lessons: this.buildLearningLessonsFromDiagnostics(missed.diagnostics, true),
        recommendedSelection,
        missedWinningSelection: missedSelection,
      };
    }

    return {
      reviewType: 'filter_rejection',
      reviewSource,
      ...learningFields,
      headline: 'Linea vincente esclusa dai filtri del motore',
      humanSummary: `${missedSelection.selectionLabel} e risultata vincente sul campo, ma non e entrata tra le giocate perche i filtri interni non la consideravano abbastanza solida prima del match.`,
      lessons: this.buildLearningLessonsFromDiagnostics(missed.diagnostics, false),
      recommendedSelection,
      missedWinningSelection: missedSelection,
    };
  }

  async syncCompletedMatchLearningReviews(options?: {
    competition?: string;
    season?: string;
    limit?: number;
    forceRefresh?: boolean;
  }): Promise<{
    considered: number;
    created: number;
    refreshed: number;
    skippedExisting: number;
    skippedNoSnapshot: number;
    skippedNoOdds: number;
    usedModelFallbackReviews: number;
    adaptiveTuning: AdaptiveEngineTuningProfile;
  }> {
    const limit = Math.max(5, Math.min(Number(options?.limit ?? 60), 250));
    const matches = await this.db.getRecentCompletedMatches({
      competition: options?.competition,
      season: options?.season,
      limit,
    });
    const matchIds = [...new Set(matches.map((match: any) => String(match?.match_id ?? '').trim()).filter(Boolean))];
    const supportsBulkReviews = typeof (this.db as any).getLearningReviewsByMatchIds === 'function';
    const supportsBulkSnapshots = typeof (this.db as any).getLatestOddsSnapshotsForMatches === 'function';
    const existingByMatch = supportsBulkReviews
      ? await this.db.getLearningReviewsByMatchIds(matchIds)
      : {};
    const snapshotMatchIds = matchIds.filter((id) =>
      options?.forceRefresh || !supportsBulkReviews || !existingByMatch[id],
    );
    const snapshotsByMatch = supportsBulkSnapshots && snapshotMatchIds.length > 0
      ? await this.db.getLatestOddsSnapshotsForMatches(snapshotMatchIds)
      : {};

    let considered = 0;
    let created = 0;
    let refreshed = 0;
    let skippedExisting = 0;
    let skippedNoSnapshot = 0;
    let skippedNoOdds = 0;
    let usedModelFallbackReviews = 0;
    const touchedCompetitions = new Set<string>();
    const reviewWrites: Array<{ matchId: string; competition: string; review: CompletedMatchLearningReview }> = [];

    for (const match of matches) {
      const matchId = String(match?.match_id ?? '').trim();
      if (!matchId) continue;
      considered += 1;

      const existing = supportsBulkReviews
        ? (existingByMatch[matchId] ?? null)
        : await this.db.getLearningReview(matchId);
      if (existing && !options?.forceRefresh) {
        skippedExisting += 1;
        continue;
      }

      const historicalSnapshot =
        (supportsBulkSnapshots
          ? (snapshotsByMatch[matchId] ?? null)
          : await this.db.getLatestOddsSnapshotForMatch(matchId))
        ?? await this.db.findLatestOddsSnapshotByTeams(
          String(match.home_team_name ?? ''),
          String(match.away_team_name ?? ''),
          String(match.competition ?? ''),
          String(match.date ?? '')
        );

      let replaySource: 'historical_bookmaker_snapshot' | 'model_estimated_replay' = 'historical_bookmaker_snapshot';
      let learningWeight = 1;
      let replayOdds = this.normalizeReplayOdds(
        historicalSnapshot?.liveSelectedOdds ?? historicalSnapshot?.eurobetOdds ?? {}
      );

      if (!historicalSnapshot || Object.keys(replayOdds).length === 0) {
        if (!historicalSnapshot) skippedNoSnapshot += 1;

        const basePrediction = await this.predict({
          homeTeamId: String(match.home_team_id),
          awayTeamId: String(match.away_team_id),
          matchId,
          competition: String(match.competition ?? ''),
        });
        replayOdds = this.buildReplayEstimatedOdds(basePrediction);
        replaySource = 'model_estimated_replay';
        learningWeight = 0.35;

        if (Object.keys(replayOdds).length === 0) {
          skippedNoOdds += 1;
          continue;
        }
        usedModelFallbackReviews += 1;
      }

      const replayPred = await this.predict({
        homeTeamId: String(match.home_team_id),
        awayTeamId: String(match.away_team_id),
        matchId,
        competition: String(match.competition ?? ''),
        bookmakerOdds: replayOdds,
      });
      const review = this.buildCompletedMatchLearningReview(replayPred, match, replayOdds, {
        source: replaySource,
        learningWeight,
      });
      if (typeof (this.db as any).saveLearningReviews === 'function') {
        reviewWrites.push({ matchId, competition: String(match.competition ?? ''), review });
      } else {
        await this.db.saveLearningReview(matchId, String(match.competition ?? ''), review);
      }
      touchedCompetitions.add(String(match.competition ?? '').trim());

      if (existing) refreshed += 1;
      else created += 1;
    }

    if (reviewWrites.length > 0) await (this.db as any).saveLearningReviews(reviewWrites);

    if (created > 0 || refreshed > 0) {
      if (touchedCompetitions.size > 0) {
        for (const competition of touchedCompetitions) {
          this.invalidateAdaptiveTuning(competition);
        }
      } else {
        this.invalidateAdaptiveTuning(options?.competition);
      }
      if (!options?.competition) {
        this.invalidateAdaptiveTuning(undefined);
      }
    }

    const adaptiveTuning = await this.applyAdaptiveTuning(options?.competition, created > 0 || refreshed > 0);
    return {
      considered,
      created,
      refreshed,
      skippedExisting,
      skippedNoSnapshot,
      skippedNoOdds,
      usedModelFallbackReviews,
      adaptiveTuning,
    };
  }

  async getAdaptiveTuningSummary(competition?: string): Promise<AdaptiveEngineTuningProfile> {
    return this.getAdaptiveTuningProfile(competition);
  }


  private buildAnalysisFactors(
    request: PredictionRequest,
    probs: FullMatchProbabilities,
    homeTeam: any,
    awayTeam: any,
    competitiveness: number,
    supp?: SupplementaryData
  ): AnalysisFactors {
    const homeAdvantageIndex = clamp((Number(probs.lambdaHome ?? 0) - Number(probs.lambdaAway ?? 0)) / 2, -1, 1);

    const homeStrength = Number(homeTeam?.attack_strength ?? 0) - Number(homeTeam?.defence_strength ?? 0);
    const awayStrength = Number(awayTeam?.attack_strength ?? 0) - Number(awayTeam?.defence_strength ?? 0);
    const inferredFormDelta = clamp((homeStrength - awayStrength) / 2, -1, 1);

    const hasExplicitForm =
      request.homeFormIndex !== undefined || request.awayFormIndex !== undefined;
    const explicitFormDelta = clamp(
      Number(request.homeFormIndex ?? 0.5) - Number(request.awayFormIndex ?? 0.5),
      -1,
      1
    );
    const formDelta = hasExplicitForm
      ? clamp((explicitFormDelta * 0.7) + (inferredFormDelta * 0.3), -1, 1)
      : inferredFormDelta;

    const motivationDelta = clamp(
      Number(request.homeObjectiveIndex ?? 0.5) - Number(request.awayObjectiveIndex ?? 0.5),
      -1,
      1
    );
    const restDelta = clamp(
      (Number(request.homeRestDays ?? 6) - Number(request.awayRestDays ?? 6)) / 10,
      -1,
      1
    );
    const scheduleLoadDelta = clamp(
      (Number(request.awayRecentMatchesCount ?? 0) - Number(request.homeRecentMatchesCount ?? 0)) / 4,
      -1,
      1
    );

    const homeSuspImpact = Number(request.homeSuspensions ?? 0) + Number(request.homeKeyAbsences ?? 0) * 1.25;
    const awaySuspImpact = Number(request.awaySuspensions ?? 0) + Number(request.awayKeyAbsences ?? 0) * 1.25;
    const suspensionsDelta = clamp((awaySuspImpact - homeSuspImpact) / 6, -1, 1);

    const homeDisciplineRisk = Number(request.homeRecentRedCards ?? 0);
    const awayDisciplineRisk = Number(request.awayRecentRedCards ?? 0);
    const disciplinaryDelta = clamp((awayDisciplineRisk - homeDisciplineRisk) / 4, -1, 1);

    const homeAtRisk = Number(request.homeDiffidati ?? 0);
    const awayAtRisk = Number(request.awayDiffidati ?? 0);
    const atRiskPlayersDelta = clamp((awayAtRisk - homeAtRisk) / 8, -1, 1);

    const averageFinite = (...values: Array<number | undefined>): number | null => {
      const valid = values
        .filter((value): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0);
      if (valid.length === 0) return null;
      return valid.reduce((sum, value) => sum + value, 0) / valid.length;
    };

    const homeSample = Number(supp?.homeTeamStats?.sampleSize ?? 0);
    const awaySample = Number(supp?.awayTeamStats?.sampleSize ?? 0);
    const minSample = Math.max(0, Math.min(homeSample, awaySample));
    const sampleFloor = Math.max(1, predictionConfig.markets.minSampleSizePerTeam);
    const statSampleStrength = clamp((minSample - sampleFloor) / 12, 0, 1);
    const observedStrength = (fields: Array<'sampleSizeShots' | 'sampleSizeShotsOT' | 'sampleSizeYellow' | 'sampleSizeRed'>): number => {
      const counts = [supp?.homeTeamStats, supp?.awayTeamStats].flatMap(stats =>
        fields.map(field => observedMarketCount(stats?.[field] ?? stats?.sampleSize) ?? 0));
      return clamp((Math.min(...counts) - sampleFloor) / 12, 0, 1);
    };
    const shotsSampleStrength = observedStrength(['sampleSizeShots', 'sampleSizeShotsOT']);
    const cardsSampleStrength = observedStrength(['sampleSizeYellow', 'sampleSizeRed']);

    const avgShotVariance = averageFinite(
      supp?.homeTeamStats?.varShots,
      supp?.awayTeamStats?.varShots,
      supp?.homeTeamStats?.varShotsOT,
      supp?.awayTeamStats?.varShotsOT,
    );
    const shotStability =
      avgShotVariance === null
        ? 0.72
        : clamp(1 - (avgShotVariance / 42), 0.45, 1);
    const shotsReliability = clamp(
      (shotsSampleStrength * 0.7) + (shotStability * 0.3),
      0,
      1,
    );

    const cornersReliability = clamp(
      (statSampleStrength * 0.8) + 0.2,
      0,
      1,
    );

    const avgDisciplineVariance = averageFinite(
      supp?.homeTeamStats?.varFouls,
      supp?.awayTeamStats?.varFouls,
      supp?.homeTeamStats?.varYellowCards,
      supp?.awayTeamStats?.varYellowCards,
    );
    const disciplineStability =
      avgDisciplineVariance === null
        ? 0.68
        : clamp(1 - (avgDisciplineVariance / 55), 0.4, 1);
    const disciplineReliability = clamp(
      (cardsSampleStrength * 0.65) + (disciplineStability * 0.35),
      0,
      1,
    );

    const notes: string[] = [];
    if (Math.abs(homeAdvantageIndex) > 0.15) notes.push(`Vantaggio casa stimato: ${homeAdvantageIndex >= 0 ? 'pro casa' : 'pro ospite'}.`);
    if (Math.abs(formDelta) > 0.15) notes.push(`Forma recente: ${formDelta >= 0 ? 'migliore casa' : 'migliore ospite'}.`);
    if (Math.abs(motivationDelta) > 0.15) notes.push(`Obiettivi squadra: ${motivationDelta >= 0 ? 'motivazione casa superiore' : 'motivazione ospite superiore'}.`);
    if (Math.abs(restDelta) > 0.1) notes.push(`Freschezza: ${restDelta >= 0 ? 'casa con piu recupero' : 'ospite con piu recupero'}.`);
    if (Math.abs(scheduleLoadDelta) > 0.1) notes.push(`Congestione calendario: ${scheduleLoadDelta >= 0 ? 'ospite piu carica' : 'casa piu carica'}.`);
    if (Math.abs(suspensionsDelta) > 0.1) notes.push(`Assenze/squalifiche: ${suspensionsDelta >= 0 ? 'piu penalizzanti per ospite' : 'piu penalizzanti per casa'}.`);
    if (Math.abs(disciplinaryDelta) > 0.1) notes.push(`Disciplina (espulsioni recenti): ${disciplinaryDelta >= 0 ? 'rischio maggiore ospite' : 'rischio maggiore casa'}.`);
    if (Math.abs(atRiskPlayersDelta) > 0.1) notes.push(`Diffidati: ${atRiskPlayersDelta >= 0 ? 'piu diffidati ospite' : 'piu diffidati casa'}.`);
    if (shotsReliability >= 0.75) notes.push('Campione tiri abbastanza solido per pesare davvero nel ranking finale.');
    if (cornersReliability >= 0.75) notes.push('Campione angoli abbastanza solido per candidare anche mercati corners come pick finale.');
    if (disciplineReliability >= 0.75) notes.push('Campione falli/cartellini abbastanza solido per valutare mercati disciplinari in alto nel ranking.');

    return {
      homeAdvantageIndex: Number(homeAdvantageIndex.toFixed(3)),
      formDelta: Number(formDelta.toFixed(3)),
      motivationDelta: Number(motivationDelta.toFixed(3)),
      restDelta: Number(restDelta.toFixed(3)),
      scheduleLoadDelta: Number(scheduleLoadDelta.toFixed(3)),
      suspensionsDelta: Number(suspensionsDelta.toFixed(3)),
      disciplinaryDelta: Number(disciplinaryDelta.toFixed(3)),
      atRiskPlayersDelta: Number(atRiskPlayersDelta.toFixed(3)),
      competitiveness: Number(competitiveness.toFixed(3)),
      statSampleStrength: Number(statSampleStrength.toFixed(3)),
      shotsReliability: Number(shotsReliability.toFixed(3)),
      cornersReliability: Number(cornersReliability.toFixed(3)),
      disciplineReliability: Number(disciplineReliability.toFixed(3)),
      expectedCards: Number((probs.cards?.expectedTotalYellow ?? 0).toFixed(3)),
      expectedFouls: Number((probs.fouls?.expectedTotalFouls ?? 0).toFixed(3)),
      refereeAvgYellow: Number((supp?.refereeStats?.avgYellow ?? 3.8).toFixed(3)),
      refereeAvgFouls: Number((supp?.refereeStats?.avgFouls ?? 22.4).toFixed(3)),
      refereeSampleSize: Number(supp?.refereeStats?.sampleSize ?? 0),
      leagueAvgYellow: Number((supp?.leagueAvgYellow ?? 3.8).toFixed(3)),
      leagueAvgFouls: Number((supp?.leagueAvgFouls ?? 22.4).toFixed(3)),
      isDerby: Boolean(supp?.isDerby),
      highStakes: Number(competitiveness ?? 0) >= 0.82,
      notes,
    };
  }

  private computeBestValueOpportunity(
    opportunities: BetOpportunity[],
    factors: AnalysisFactors,
    candidateBoard: BetOpportunity[] = []
  ): BestSingleMatchExplanationResult {
    const emptyDecision: SingleMatchBetDecision = {
      status: 'NO_MARKET',
      reason: 'Quote o probabilita insufficienti per scegliere una giocata.',
      riskAdjustedScore: 0,
      rejectedReasons: ['no_market_available'],
      comparedAlternatives: [],
    };
    const primaryOpportunities = (opportunities ?? []).filter((opportunity) => {
      const category = String(opportunity.marketCategory ?? '');
      return !category.startsWith('player_') && !isPlayerPropSelection(opportunity.selection);
    });
    const primaryCandidateBoard = (candidateBoard ?? []).filter((opportunity) => {
      const category = String(opportunity.marketCategory ?? '');
      return !category.startsWith('player_') && !isPlayerPropSelection(opportunity.selection);
    });
    const candidateSource = primaryOpportunities.length > 0 ? primaryOpportunities : primaryCandidateBoard;
    if (candidateSource.length === 0) {
      return {
        bestValueOpportunity: null,
        bestBetDecision: emptyDecision,
        bestBetAlternatives: [],
        bestBetStatus: 'NO_MARKET',
        bestBetReason: emptyDecision.reason,
        riskAdjustedBestScore: 0,
      };
    }

    const clampNum = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v));
    const confidenceRank = (c: BetOpportunity['confidence']) => c === 'HIGH' ? 3 : c === 'MEDIUM' ? 2 : 1;
    const tierWeight = (opp: BetOpportunity): number => {
      const category = this.engine.categorizeSelection(opp.selection);
      const tier = String((opp as any).marketTier ?? 'SECONDARY');
      let weight = tier === 'CORE' ? 1 : tier === 'SECONDARY' ? 0.94 : 0.82;

      if (category === 'shots' || category === 'shots_ot') {
        weight += factors.shotsReliability * 0.08;
      } else if (category === 'corners') {
        weight += factors.cornersReliability * 0.08;
      } else if (category === 'fouls' || category === 'yellow_cards') {
        weight += factors.disciplineReliability * 0.09;
      }

      return clampNum(weight, 0.82, 1.08);
    };
    const rankOpportunity = (o: BetOpportunity): number => {
      if (Number.isFinite(Number(o.rankingScore))) {
        return Number(o.rankingScore) * tierWeight(o);
      }
      const ev = Number(o.expectedValue ?? 0) / 100;
      const edge = Number(o.edge ?? 0) / 100;
      const edgeNoVig = Number(o.edgeNoVig ?? o.edge ?? 0) / 100;
      const conf = confidenceRank(o.confidence) / 3;
      const kelly = Number(o.kellyFraction ?? 0) / 100;
      const uncertainty = Number(o.uncertaintyFactor ?? 0);
      return ((edgeNoVig * 0.34) + (ev * 0.22) + (kelly * 0.20) + (edge * 0.08) + (conf * 0.10) - (uncertainty * 0.06))
        * tierWeight(o)
        * Number((o as any).adaptiveRankMultiplier ?? 1);
    };
    const avgEv = candidateSource.reduce((s, o) => s + Number(o.expectedValue ?? 0), 0) / candidateSource.length;

    const selectionResult = this.engine.selectBestSingleMatchBet(candidateSource, {
      analysisFactors: factors,
      minRiskAdjustedScore: 0.14,
    });

    const scored = candidateSource.map((opp) => {
      const direction = this.inferSelectionDirection(opp.selection);
      const prob = Number(opp.ourProbability ?? 0);
      const odds = Number(opp.bookmakerOdds ?? 0);

      // Ranking normalizzato (0-1) con Kelly come peso principale.
      const baseModelScore = clampNum(rankOpportunity(opp), 0, 1);

      const directionalContext =
        direction * (
          factors.homeAdvantageIndex * 8 +
          factors.formDelta * 6 +
          factors.motivationDelta * 5 +
          factors.restDelta * 4 +
          factors.scheduleLoadDelta * 3 +
          factors.suspensionsDelta * 4 +
          factors.disciplinaryDelta * 3 +
          factors.atRiskPlayersDelta * 2
        );

      let contextualScore = directionalContext / 100;
      const sKey = String(opp.selection ?? '').toLowerCase();
      const category = this.engine.categorizeSelection(opp.selection);
      if (sKey.includes('yellow') || sKey.includes('cards') || sKey.includes('fouls')) {
        contextualScore += (factors.competitiveness * 0.05) + Math.abs(factors.disciplinaryDelta) * 0.03;
        contextualScore += factors.disciplineReliability * 0.05;
      } else if (category === 'shots' || category === 'shots_ot') {
        contextualScore += factors.shotsReliability * 0.05;
        contextualScore += sKey.includes('_over_')
          ? factors.formDelta * 0.02 + factors.motivationDelta * 0.015
          : -factors.formDelta * 0.015;
      } else if (category === 'corners') {
        contextualScore += (factors.cornersReliability * 0.045) + (Math.abs(factors.homeAdvantageIndex) * 0.015);
        contextualScore += sKey.includes('_over_')
          ? factors.formDelta * 0.015 + factors.motivationDelta * 0.01
          : -factors.formDelta * 0.01;
      } else if (sKey.startsWith('over') || sKey.includes('_over_')) {
        contextualScore += factors.formDelta * 0.02 + factors.motivationDelta * 0.015;
      } else if (sKey.startsWith('under') || sKey.includes('_under_')) {
        contextualScore -= factors.formDelta * 0.015;
      }

      contextualScore = clampNum(contextualScore, -0.3, 0.3);
      const totalScore = baseModelScore + contextualScore;
      return { opp, baseModelScore, contextualScore, totalScore, prob, odds };
    });

    scored.sort((a, b) => b.totalScore - a.totalScore);
    const analyticalBest = scored[0];
    const selectedOpportunity = selectionResult.bestBet;

    if (!selectedOpportunity) {
      const decision = selectionResult.decision;
      return {
        bestValueOpportunity: null,
        bestBetDecision: decision,
        bestBetAlternatives: decision.comparedAlternatives,
        bestBetStatus: decision.status,
        bestBetReason: decision.reason,
        riskAdjustedBestScore: decision.riskAdjustedScore,
      };
    }

    const best = scored.find((entry) => entry.opp.selection === selectedOpportunity.selection) ?? analyticalBest;
    const isDiagnosticFallback = best.opp.isValueBet === false;

    const reasons: string[] = [
      `EV +${Number(best.opp.expectedValue ?? 0).toFixed(2)}% (media opzioni +${avgEv.toFixed(2)}%).`,
      `Edge no-vig +${Number(best.opp.edgeNoVig ?? best.opp.edge ?? 0).toFixed(2)}%: P modello ${Number(best.opp.ourProbability ?? 0).toFixed(2)}% contro quota bookmaker pulita dal margine.`,
      `Score risk-adjusted ${Number(selectionResult.decision.riskAdjustedScore ?? 0).toFixed(2)}: ranking corretto per rischio, incertezza e fragilita del mercato.`,
      `Stake Kelly frazionale suggerito: ${Number(best.opp.suggestedStakePercent ?? 0).toFixed(2)}% bankroll.`,
    ];

    if (isDiagnosticFallback) {
      reasons.push('Questa e la migliore giocata disponibile tra i mercati quotati, ma non superava tutti i filtri value: trattala come SPECULATIVE.');
    }

    if (Number(best.opp.uncertaintyFactor ?? 0) >= 0.35) {
      reasons.push(`Incertezza dati/modello elevata (${Number(best.opp.uncertaintyFactor ?? 0).toFixed(2)}): stake e ranking sono stati ridotti.`);
    }

    if (best.contextualScore >= 0.05) {
      reasons.push('I fattori contestuali (campo/forma/obiettivi/assenze/disciplina) rafforzano la scelta.');
    } else if (best.contextualScore <= -0.05) {
      reasons.push('La scelta resta +EV ma con contesto meno favorevole: consigliata prudenza sulla stake.');
    } else {
      reasons.push('La scelta e guidata principalmente da EV+edge, con contesto neutro.');
    }

    const human = this.buildHumanBestPickExplanation(best.opp, factors);

    const explanation: BestValueOpportunityExplanation = {
      selection: best.opp.selection,
      selectionLabel: human.selectionLabel,
      marketName: best.opp.marketName,
      marketCategory: String(best.opp.marketCategory ?? ''),
      selectionFamily: String(best.opp.selectionFamily ?? ''),
      marketTier: String((best.opp as any).marketTier ?? 'SECONDARY'),
      bookmakerOdds: Number(best.opp.bookmakerOdds ?? 0),
      ...(String((best.opp as any).bookmakerName ?? '').trim()
        ? { bookmakerName: String((best.opp as any).bookmakerName).trim() }
        : {}),
      ourProbability: Number(best.opp.ourProbability ?? 0),
      impliedProbability: Number(best.opp.impliedProbability ?? 0),
      expectedValue: Number(best.opp.expectedValue ?? 0),
      edge: Number(best.opp.edge ?? 0),
      edgeNoVig: Number(best.opp.edgeNoVig ?? best.opp.edge ?? 0),
      kellyFraction: Number(best.opp.kellyFraction ?? 0),
      suggestedStakePercent: Number(best.opp.suggestedStakePercent ?? 0),
      confidence: best.opp.confidence,
      score: Number(best.totalScore.toFixed(3)),
      uncertaintyFactor: Number(best.opp.uncertaintyFactor ?? 0),
      riskPenalty: Number(best.opp.riskPenalty ?? 0),
      rankingScore: Number(best.opp.rankingScore ?? best.baseModelScore),
      logGrowth: Number(best.opp.logGrowth ?? 0),
      dataWarnings: best.opp.dataWarnings ?? [],
      rejectionCodes: best.opp.rejectionCodes ?? [],
      rejectionReasons: best.opp.rejectionReasons ?? [],
      riskReasons: best.opp.riskReasons ?? [],
      mainReason: best.opp.mainReason,
      slateStatus: best.opp.slateStatus ?? 'recommended',
      slateSkipReason: best.opp.slateSkipReason,
      bestBetStatus: selectionResult.decision.status,
      bestBetReason: selectionResult.decision.reason,
      bestBetDecision: selectionResult.decision,
      bestBetAlternatives: selectionResult.decision.comparedAlternatives,
      riskAdjustedBestScore: selectionResult.decision.riskAdjustedScore,
      humanSummary: human.humanSummary,
      humanReasons: human.humanReasons,
      reasons,
      factorBreakdown: {
        baseModelScore: Number(best.baseModelScore.toFixed(3)),
        contextualScore: Number(best.contextualScore.toFixed(3)),
        totalScore: Number(best.totalScore.toFixed(3)),
      },
    };

    return {
      bestValueOpportunity: explanation,
      bestBetDecision: selectionResult.decision,
      bestBetAlternatives: selectionResult.decision.comparedAlternatives,
      bestBetStatus: selectionResult.decision.status,
      bestBetReason: selectionResult.decision.reason,
      riskAdjustedBestScore: selectionResult.decision.riskAdjustedScore,
    };
  }
  // ==================== BUDGET ====================

  async getBudget(userId: string) {
    return this.db.getBudget(userId);
  }

  async getBudgetSessions(userId: string) {
    return this.db.getBudgetSessions(userId);
  }

  async initBudget(userId: string, amount: number) {
    await this.db.deleteBetsByUser(userId);
    await this.db.createOrResetBudget(userId, amount);
    return this.db.getBudget(userId);
  }

  async getBets(userId: string, status?: string) {
    return this.db.getBets(userId, status);
  }

  private parseMarketLine(raw: string): number | null {
    const cleaned = String(raw ?? '').trim().replace(',', '.');
    if (!cleaned) return null;
    if (!/^-?\d+(?:\.\d+)?$/.test(cleaned)) return null;
    if (cleaned.includes('.')) {
      const n = Number(cleaned);
      return Number.isFinite(n) ? n : null;
    }
    if (cleaned.length >= 2 && cleaned !== '0') {
      const n = Number(`${cleaned.slice(0, -1)}.${cleaned.slice(-1)}`);
      return Number.isFinite(n) ? n : null;
    }
    const n = Number(cleaned);
    return Number.isFinite(n) ? n : null;
  }

  private decideOverUnder(actual: number, side: 'over' | 'under', line: number): 'WON' | 'LOST' | 'VOID' {
    if (actual > line) return side === 'over' ? 'WON' : 'LOST';
    if (actual < line) return side === 'under' ? 'WON' : 'LOST';
    return 'VOID';
  }

  private getPlayerMatchStat(selection: string, matchRow: any): {
    value: number;
    marketType: PlayerPropMarketType;
    didNotPlay?: boolean;
  } | null {
    const parsed = parsePlayerPropSelectionKey(selection) ?? (() => {
      const legacy = parseLegacyPlayerPropOddsKey(selection);
      return legacy ? { playerId: legacy.playerSlug, marketType: legacy.marketType, side: legacy.side, line: legacy.line, lineKey: legacy.lineKey } : null;
    })();
    if (!parsed) return null;

    let raw: any;
    try {
      const payload = typeof matchRow?.raw_json === 'string' ? JSON.parse(matchRow.raw_json) : matchRow?.raw_json;
      raw = payload?.details ?? payload;
    } catch {
      return null;
    }
    if (!raw || typeof raw !== 'object') return null;

    const playerId = String(parsed.playerId ?? '').trim().toLowerCase();
    const sourceId = playerId.match(/(?:understat_player_|player_)(\d+)$/)?.[1] ?? null;
    const rosters = [raw?.rosters?.h, raw?.rosters?.a]
      .flatMap((roster: any) => Object.values(roster ?? {})) as any[];
    // Older imports may not have the provider roster tree, but can still
    // contain the normalized playerStats array produced by Understat. Use it
    // as a read-only settlement fallback instead of leaving valid props open.
    const normalizedStats = Array.isArray(raw?.playerStats)
      ? raw.playerStats
      : Array.isArray(raw?.details?.playerStats)
        ? raw.details.playerStats
        : [];
    if (rosters.length === 0 && normalizedStats.length > 0) {
      const normalizedPlayer = normalizedStats.find((entry: any) => {
        const entryId = String(entry?.sourcePlayerId ?? entry?.source_player_id ?? entry?.playerId ?? entry?.player_id ?? '').trim();
        const normalizedName = normalizePlayerNameForProp(String(entry?.playerName ?? entry?.player_name ?? entry?.name ?? ''));
        return (sourceId && entryId === sourceId)
          || entryId.toLowerCase() === playerId
          || normalizedName === playerId;
      });
      if (normalizedPlayer) {
        const numeric = (value: unknown): number | null => {
          return observedMarketCount(value);
        };
        const value = parsed.marketType === 'shots'
          ? numeric(normalizedPlayer.shots)
          : parsed.marketType === 'yellow'
            ? numeric(normalizedPlayer.yellowCards ?? normalizedPlayer.yellow_cards ?? normalizedPlayer.raw?.yellow_card)
            : parsed.marketType === 'goals'
              ? numeric(normalizedPlayer.goals)
              : numeric(normalizedPlayer.shotsOnTarget ?? normalizedPlayer.shots_on_target);
        return value === null ? null : { value, marketType: parsed.marketType };
      }
    }
    const player = rosters.find((entry: any) => {
      const entryId = String(entry?.player_id ?? entry?.id ?? '').trim();
      const normalizedName = normalizePlayerNameForProp(String(entry?.player ?? entry?.name ?? ''));
      return (sourceId && entryId === sourceId) || normalizedName === playerId;
    });
    if (!player) {
      return hasValidUnderstatMatchDetails(raw)
        ? { value: 0, marketType: parsed.marketType, didNotPlay: true }
        : null;
    }

    const playerEntryId = String(player?.player_id ?? player?.id ?? '').trim();
    const duplicatedPlayer = rosters.filter((entry: any) => String(entry?.player_id ?? entry?.id ?? '').trim() === playerEntryId).length !== 1;
    if (duplicatedPlayer) return null;
    const homeRoster = Object.values(raw?.rosters?.h ?? {}) as any[];
    const side = homeRoster.includes(player) ? 'h' : 'a';
    const teamShots = raw?.shots?.[side];
    const shots = Array.isArray(teamShots)
      ? teamShots.filter((shot: any) => String(shot?.player_id ?? '').trim() === playerEntryId) : [];
    const result = (shot: any) => String(shot?.result ?? '').trim().toLowerCase().replace(/\s+/g, '');
    const knownResults = new Set(['goal', 'savedshot', 'missedshots', 'blockedshot', 'shotonpost', 'owngoal']);
    const shotIds = Array.isArray(teamShots) ? teamShots.map((shot: any) => String(shot?.id ?? '').trim()).filter(Boolean) : [];
    const uniqueShotIds = new Set(shotIds).size === shotIds.length;
    const rosterShots = observedMarketCount(player?.shots);
    const completeShots = uniqueShotIds && Array.isArray(teamShots)
      && teamShots.every((shot: any) => String(shot?.player_id ?? '').trim() && knownResults.has(result(shot)))
      && rosterShots !== null
      && shots.filter((shot: any) => result(shot) !== 'owngoal').length === rosterShots;
    const onTarget = completeShots
      ? shots.filter((shot: any) => ['goal', 'savedshot'].includes(result(shot))).length : null;
    const numberOrNull = (value: unknown): number | null => {
      return observedMarketCount(value);
    };

    let value: number | null = null;
    if (parsed.marketType === 'shots') value = numberOrNull(player?.shots);
    if (parsed.marketType === 'sot') value = onTarget;
    if (parsed.marketType === 'yellow') value = numberOrNull(player?.yellow_card ?? player?.yellow_cards ?? player?.yellowCards);
    if (parsed.marketType === 'goals') value = numberOrNull(player?.goals);
    return value === null ? null : { value, marketType: parsed.marketType };
  }

  private evaluateSelectionForMatch(
    selection: string,
    matchRow: any
  ): { status: 'WON' | 'LOST' | 'VOID'; reason: string } | null {
    const s = String(selection ?? '').trim().toLowerCase();
    const playerProp = parsePlayerPropSelectionKey(selection) ?? parseLegacyPlayerPropOddsKey(selection);
    if (playerProp) {
      const stat = this.getPlayerMatchStat(selection, matchRow);
      if (!stat) return null;
      if (stat.didNotPlay) {
        return { status: 'VOID', reason: 'giocatore non schierato' };
      }
      const line = Number(playerProp.line);
      const result = this.decideOverUnder(stat.value, playerProp.side, line);
      const labels: Record<PlayerPropMarketType, string> = {
        shots: 'tiri giocatore',
        sot: 'tiri in porta giocatore',
        yellow: 'gialli giocatore',
        goals: 'gol giocatore',
      };
      return { status: result, reason: `${labels[stat.marketType]}: ${stat.value} rispetto a ${line}` };
    }
    const hg = Number(matchRow?.home_goals);
    const ag = Number(matchRow?.away_goals);
    if (!Number.isFinite(hg) || !Number.isFinite(ag)) return null;

    const totalGoals = hg + ag;
    const homeWins = hg > ag;
    const awayWins = ag > hg;
    const draw = hg === ag;
    const settled = (status: 'WON' | 'LOST' | 'VOID', reason: string) => ({ status, reason });

    if (s === 'homewin') return settled(homeWins ? 'WON' : 'LOST', 'Esito 1X2');
    if (s === 'draw') return settled(draw ? 'WON' : 'LOST', 'Esito 1X2');
    if (s === 'awaywin') return settled(awayWins ? 'WON' : 'LOST', 'Esito 1X2');
    if (s === 'btts') return settled(hg > 0 && ag > 0 ? 'WON' : 'LOST', 'Entrambe segnano');
    if (s === 'bttsno') return settled(hg === 0 || ag === 0 ? 'WON' : 'LOST', 'No goal/goal');
    if (s === 'double_chance_1x') return settled(homeWins || draw ? 'WON' : 'LOST', 'Double chance 1X');
    if (s === 'double_chance_x2') return settled(awayWins || draw ? 'WON' : 'LOST', 'Double chance X2');
    if (s === 'double_chance_12') return settled(!draw ? 'WON' : 'LOST', 'Double chance 12');

    if (s === 'dnb_home') {
      if (draw) return settled('VOID', 'Draw no bet (pareggio)');
      return settled(homeWins ? 'WON' : 'LOST', 'Draw no bet casa');
    }
    if (s === 'dnb_away') {
      if (draw) return settled('VOID', 'Draw no bet (pareggio)');
      return settled(awayWins ? 'WON' : 'LOST', 'Draw no bet ospite');
    }

    const exact = s.match(/^exact_(\d+)-(\d+)$/);
    if (exact) {
      const exHg = Number(exact[1]);
      const exAg = Number(exact[2]);
      return settled(hg === exHg && ag === exAg ? 'WON' : 'LOST', 'Risultato esatto');
    }

    const goalOu = s.match(/^(over|under)(\d+)$/);
    if (goalOu) {
      const line = this.parseMarketLine(goalOu[2]);
      if (line === null) return null;
      if (line > 7.5) return null;
      return settled(this.decideOverUnder(totalGoals, goalOu[1] as 'over' | 'under', line), 'Over/Under goal');
    }

    const teamTotals = s.match(/^team_(home|away)_(over|under)_([0-9]+(?:\.[0-9]+)?)$/);
    if (teamTotals) {
      const side = teamTotals[1];
      const actual = side === 'home' ? hg : ag;
      const line = this.parseMarketLine(teamTotals[3]);
      if (line === null) return null;
      return settled(this.decideOverUnder(actual, teamTotals[2] as 'over' | 'under', line), `Team total ${side}`);
    }

    const ahAway = s.match(/^ahcp_away_(-?[0-9]+(?:\.[0-9]+)?)$/);
    if (ahAway) {
      const line = Number(ahAway[1]);
      if (!Number.isFinite(line)) return null;
      const adjustedAway = ag + line;
      if (adjustedAway > hg) return settled('WON', 'Asian handicap ospite');
      if (adjustedAway < hg) return settled('LOST', 'Asian handicap ospite');
      return settled('VOID', 'Asian handicap ospite (push)');
    }
    const ahHome = s.match(/^ahcp_(-?[0-9]+(?:\.[0-9]+)?)$/);
    if (ahHome) {
      const line = Number(ahHome[1]);
      if (!Number.isFinite(line)) return null;
      const adjustedHome = hg + line;
      if (adjustedHome > ag) return settled('WON', 'Asian handicap casa');
      if (adjustedHome < ag) return settled('LOST', 'Asian handicap casa');
      return settled('VOID', 'Asian handicap casa (push)');
    }

    const numOrNull = (v: unknown): number | null => observedMarketCount(v);

    const homeShots = numOrNull(matchRow?.home_shots);
    const awayShots = numOrNull(matchRow?.away_shots);
    const homeSot = numOrNull(matchRow?.home_shots_on_target);
    const awaySot = numOrNull(matchRow?.away_shots_on_target);
    const homeFouls = numOrNull(matchRow?.home_fouls);
    const awayFouls = numOrNull(matchRow?.away_fouls);
    const homeCorners = numOrNull(matchRow?.home_corners);
    const awayCorners = numOrNull(matchRow?.away_corners);
    const homeYellow = numOrNull(matchRow?.home_yellow_cards);
    const awayYellow = numOrNull(matchRow?.away_yellow_cards);
    const homeRed = numOrNull(matchRow?.home_red_cards);
    const awayRed = numOrNull(matchRow?.away_red_cards);

    const prefixedStats = s.match(/^(shots_total|shots_home|shots_away|sot_total|corners|fouls|yellow|cards_total)_(over|under)_([0-9]+(?:\.[0-9]+)?)$/);
    if (prefixedStats) {
      const domain = prefixedStats[1];
      const side = prefixedStats[2] as 'over' | 'under';
      const line = this.parseMarketLine(prefixedStats[3]);
      if (line === null) return null;

      let actual: number | null = null;
      if (domain === 'shots_total') {
        actual = homeShots !== null && awayShots !== null ? homeShots + awayShots : null;
      } else if (domain === 'shots_home') {
        actual = homeShots;
      } else if (domain === 'shots_away') {
        actual = awayShots;
      } else if (domain === 'sot_total') {
        actual = homeSot !== null && awaySot !== null ? homeSot + awaySot : null;
      } else if (domain === 'corners') {
        actual = homeCorners !== null && awayCorners !== null ? homeCorners + awayCorners : null;
      } else if (domain === 'fouls') {
        actual = homeFouls !== null && awayFouls !== null ? homeFouls + awayFouls : null;
      } else if (domain === 'yellow') {
        actual = homeYellow !== null && awayYellow !== null ? homeYellow + awayYellow : null;
      } else if (domain === 'cards_total') {
        if (homeYellow === null || awayYellow === null || homeRed === null || awayRed === null) return null;
        actual = homeYellow + awayYellow + 2 * (homeRed + awayRed);
      }

      if (actual === null) return null;
      return settled(this.decideOverUnder(actual, side, line), `${domain} over/under`);
    }

    const legacyStats = s.match(/^(shots|sot|corners|fouls|cards)_(over|under)(\d+)$/);
    if (legacyStats) {
      const domain = legacyStats[1];
      const side = legacyStats[2] as 'over' | 'under';
      const line = this.parseMarketLine(legacyStats[3]);
      if (line === null) return null;

      let actual: number | null = null;
      if (domain === 'shots') {
        actual = homeShots !== null && awayShots !== null ? homeShots + awayShots : null;
      } else if (domain === 'sot') {
        actual = homeSot !== null && awaySot !== null ? homeSot + awaySot : null;
      } else if (domain === 'corners') {
        actual = homeCorners !== null && awayCorners !== null ? homeCorners + awayCorners : null;
      } else if (domain === 'fouls') {
        actual = homeFouls !== null && awayFouls !== null ? homeFouls + awayFouls : null;
      } else if (domain === 'cards') {
        actual = homeYellow !== null && awayYellow !== null ? homeYellow + awayYellow : null;
      }

      if (actual === null) return null;
      return settled(this.decideOverUnder(actual, side, line), `${domain} legacy over/under`);
    }

    const compactStats = s.match(/^(shots|shotshome|shotsaway|shotsot|corners|yellow|cardstotal|fouls)(over|under)(\d+)$/);
    if (compactStats) {
      const domain = compactStats[1];
      const side = compactStats[2] as 'over' | 'under';
      const line = this.parseMarketLine(compactStats[3]);
      if (line === null) return null;

      let actual: number | null = null;
      if (domain === 'shots') {
        actual = homeShots !== null && awayShots !== null ? homeShots + awayShots : null;
      } else if (domain === 'shotshome') {
        actual = homeShots;
      } else if (domain === 'shotsaway') {
        actual = awayShots;
      } else if (domain === 'shotsot') {
        actual = homeSot !== null && awaySot !== null ? homeSot + awaySot : null;
      } else if (domain === 'corners') {
        actual = homeCorners !== null && awayCorners !== null ? homeCorners + awayCorners : null;
      } else if (domain === 'yellow') {
        actual = homeYellow !== null && awayYellow !== null ? homeYellow + awayYellow : null;
      } else if (domain === 'cardstotal') {
        if (homeYellow === null || awayYellow === null || homeRed === null || awayRed === null) return null;
        actual = homeYellow + awayYellow + 2 * (homeRed + awayRed);
      } else if (domain === 'fouls') {
        actual = homeFouls !== null && awayFouls !== null ? homeFouls + awayFouls : null;
      }

      if (actual === null) return null;
      return settled(this.decideOverUnder(actual, side, line), `${domain} compact over/under`);
    }

    return null;
  }

  evaluateSelectionAgainstMatch(
    selection: string,
    matchRow: any
  ): { status: 'WON' | 'LOST' | 'VOID'; reason: string } | null {
    return this.evaluateSelectionForMatch(selection, matchRow);
  }

  async settlePendingPredictionsForMatch(matchId: string, matchRow: any): Promise<{ settled: number; unresolved: number }> {
    const pending = await this.db.getPendingPredictions(matchId);
    return this.settlePredictionRowsForMatch(pending, matchRow);
  }

  private async settlePredictionRowsForMatch(
    pending: any[],
    matchRow: any,
  ): Promise<{ settled: number; unresolved: number }> {
    let settled = 0;
    let unresolved = 0;

    const writes: Array<{ predictionId: string; result: 'win' | 'loss' | 'void' }> = [];
    for (const prediction of pending) {
      const decision = this.evaluateSelectionForMatch(String(prediction.selection ?? ''), matchRow);
      if (!decision) {
        unresolved++;
        continue;
      }
      const result = decision.status === 'WON' ? 'win' : decision.status === 'LOST' ? 'loss' : 'void';
      writes.push({ predictionId: String(prediction.prediction_id), result });
    }

    if (typeof (this.db as any).settlePredictionsBatch === 'function') {
      settled = await (this.db as any).settlePredictionsBatch(writes);
    } else {
      for (const write of writes) {
        await this.db.settlePrediction(write.predictionId, write.result);
        settled++;
      }
    }

    return { settled, unresolved };
  }

  /** Fast daily path: settles only predictions linked to classified bet opportunities. */
  async settlePendingBetOpportunityPredictionsForCompletedMatches(
    limit = 500,
  ): Promise<{ matches: number; settled: number; unresolved: number }> {
    const pending = await this.db.getPendingBetOpportunityPredictions();
    const byMatch = new Map<string, any[]>();
    for (const row of pending) {
      const matchId = String(row?.match_id ?? '').trim();
      if (!matchId) continue;
      const rows = byMatch.get(matchId) ?? [];
      rows.push(row);
      byMatch.set(matchId, rows);
    }

    const matchIds = Array.from(byMatch.keys()).slice(0, Math.max(1, Math.trunc(limit)));
    const matchRows = typeof (this.db as any).getMatchesByIds === 'function'
      ? await (this.db as any).getMatchesByIds(matchIds)
      : await Promise.all(matchIds.map((matchId) => this.db.getMatchById(matchId)));
    const matchesById = new Map<string, any>(matchRows.filter(Boolean).map((row: any) => [String(row.match_id), row]));
    let matches = 0;
    let settled = 0;
    let unresolved = 0;
    for (const matchId of matchIds) {
      const rows = byMatch.get(matchId) ?? [];
      const matchRow = matchesById.get(matchId);
      if (!matchRow || matchRow.home_goals === null || matchRow.away_goals === null) continue;
      const result = await this.settlePredictionRowsForMatch(rows, matchRow);
      matches++;
      settled += result.settled;
      unresolved += result.unresolved;
    }

    return { matches, settled, unresolved };
  }

  /** Settles every archived prediction for completed matches, including non-bets. */
  async settlePendingPredictionsForCompletedMatches(limit = 500): Promise<{ matches: number; settled: number; unresolved: number }> {
    if (!Number.isFinite(limit)) throw new Error('Invalid completed prediction match limit');
    const maximumSettledMatches = Math.max(1, Math.trunc(limit));
    const matchIds = await this.db.getPendingPredictionMatchIdsForCompletedMatches();
    const batchSize = Math.min(25, maximumSettledMatches);
    let matches = 0;
    let settled = 0;
    let unresolved = 0;
    let settledMatches = 0;

    for (let offset = 0; offset < matchIds.length; offset += batchSize) {
      const batchIds = matchIds.slice(offset, offset + batchSize);
      const pending = await this.db.getPendingPredictionsForCompletedMatches(batchIds);
      const pendingByMatch = new Map<string, any[]>();
      for (const row of pending) {
        const matchId = String(row.match_id ?? '').trim();
        const rows = pendingByMatch.get(matchId) ?? [];
        rows.push(row);
        pendingByMatch.set(matchId, rows);
      }
      // Player props require raw_json; retain full observations only for this small batch.
      const matchRows = typeof (this.db as any).getMatchesByIds === 'function'
        ? await (this.db as any).getMatchesByIds(batchIds)
        : await Promise.all(batchIds.map((matchId) => this.db.getMatchById(matchId)));
      const matchesById = new Map<string, any>(matchRows.filter(Boolean).map((row: any) => [String(row.match_id), row]));
      for (const matchId of batchIds) {
        const matchRow = matchesById.get(matchId);
        if (!matchRow || matchRow.home_goals === null || matchRow.away_goals === null) continue;
        const result = await this.settlePredictionRowsForMatch(pendingByMatch.get(matchId) ?? [], matchRow);
        matches++;
        settled += result.settled;
        unresolved += result.unresolved;
        // Missing per-market observations stay pending without starving later batches.
        if (result.settled > 0 && ++settledMatches >= maximumSettledMatches) return { matches, settled, unresolved };
      }
    }

    return { matches, settled, unresolved };
  }

  private async resolvePlayedMatchForBet(
    bet: any,
    prefetchedById?: any,
    idLookupCompleted = false,
  ): Promise<any | null> {
    const byId = idLookupCompleted
      ? (prefetchedById ?? null)
      : await this.db.getMatchById(String(bet?.match_id ?? ''));
    if (byId && byId.home_goals !== null && byId.away_goals !== null) return byId;

    const rawMatchDate = String(bet?.match_date ?? '').trim();
    if (rawMatchDate) {
      const scheduledAt = new Date(rawMatchDate);
      if (!Number.isNaN(scheduledAt.getTime()) && scheduledAt.getTime() > Date.now()) {
        return null;
      }
    }

    const homeTeamName = String(bet?.home_team_name ?? '').trim();
    const awayTeamName = String(bet?.away_team_name ?? '').trim();
    if (!homeTeamName || !awayTeamName) return null;

    return this.db.findPlayedMatchByTeams(
      homeTeamName,
      awayTeamName,
      bet?.competition ? String(bet.competition) : undefined,
      bet?.match_date ? String(bet.match_date) : undefined
    );
  }

  private rawUnderstatDetails(matchRow: any): UnderstatMatchPayload | null {
    try {
      const payload = typeof matchRow?.raw_json === 'string'
        ? JSON.parse(matchRow.raw_json)
        : matchRow?.raw_json;
      const details = payload?.details ?? payload;
      return hasValidUnderstatMatchDetails(details) ? details : null;
    } catch {
      return null;
    }
  }

  private async refreshUnderstatDetailsForSettlement(matchRow: any): Promise<any> {
    if (this.rawUnderstatDetails(matchRow)) return matchRow;
    const sourceId = String(matchRow?.match_id ?? '').match(/^understat_(\d+)$/i)?.[1];
    if (!sourceId) return matchRow;

    let detail: UnderstatMatchPayload | null = null;
    try {
      detail = await this.understat.getMatchDetails(Number(sourceId));
    } catch {
      return matchRow;
    }
    if (!detail) return matchRow;

    let existingPayload: any = {};
    try {
      existingPayload = typeof matchRow?.raw_json === 'string'
        ? JSON.parse(matchRow.raw_json)
        : (matchRow?.raw_json ?? {});
    } catch {
      existingPayload = {};
    }
    const rawJson = JSON.stringify({
      match: existingPayload?.match ?? existingPayload,
      details: detail,
    });
    await this.db.updateMatchRawJson(String(matchRow.match_id), rawJson);
    return { ...matchRow, raw_json: rawJson };
  }

  private async settleBetInternal(
    betId: string,
    status: 'WON' | 'LOST' | 'VOID',
    returnAmount?: number,
    notes?: string,
    suppliedBetRow?: any,
  ) {
    const betRow = suppliedBetRow ?? await this.db.getBet(betId);
    if (!betRow) throw new Error('Scommessa non trovata');
    if (betRow.status !== 'PENDING') {
      return { settled: false, bet: betRow, budget: await this.db.getBudget(betRow.user_id) };
    }

    const baseReturn =
      status === 'WON'
        ? (returnAmount ?? Number(betRow.stake) * Number(betRow.odds))
        : status === 'VOID'
          ? (returnAmount ?? Number(betRow.stake))
          : 0;
    const actualReturn = Number.isFinite(baseReturn) ? baseReturn : 0;
    const profit = actualReturn - Number(betRow.stake ?? 0);

    const settlement = await this.db.settlePendingBetAtomically({
      betId: betRow.bet_id,
      userId: betRow.user_id,
      status,
      returnAmount: Number(actualReturn.toFixed(2)),
      profit: Number(profit.toFixed(2)),
      settledAt: new Date().toISOString(),
      notes: notes ?? betRow.notes ?? null,
    });
    return settlement;
  }

  async syncPendingBets(userId: string) {
    const pendingBets = await this.db.getBets(userId, 'PENDING');
    let unresolved = 0;
    const refreshedMatches = new Map<string, any>();
    const predictionsSettledForMatches = new Set<string>();
    const matchIds = [...new Set(pendingBets.map((bet: any) => String(bet.match_id ?? '')).filter(Boolean))];
    const supportsMatchPrefetch = typeof (this.db as any).getMatchesByIds === 'function';
    const prefetchedMatches = supportsMatchPrefetch
      ? await (this.db as any).getMatchesByIds(matchIds)
      : [];
    const matchesById = new Map<string, any>(
      prefetchedMatches.filter(Boolean).map((row: any) => [String(row.match_id), row]),
    );
    const pendingSettlements: Array<{
      betId: string;
      userId: string;
      status: 'WON' | 'LOST' | 'VOID';
      returnAmount: number;
      profit: number;
      settledAt: string;
      notes: string | null;
    }> = [];

    for (const bet of pendingBets) {
      const matchId = String(bet.match_id ?? '');
      let matchRow = refreshedMatches.get(matchId)
        ?? await this.resolvePlayedMatchForBet(bet, matchesById.get(matchId), supportsMatchPrefetch);
      if (!matchRow) {
        unresolved++;
        continue;
      }

      const selection = String(bet.selection ?? '');
      const isPlayerProp = isPlayerPropSelection(selection)
        || parseLegacyPlayerPropOddsKey(selection) !== null;
      if (isPlayerProp && !this.rawUnderstatDetails(matchRow)) {
        matchRow = await this.refreshUnderstatDetailsForSettlement(matchRow);
      }
      refreshedMatches.set(matchId, matchRow);

      if (!predictionsSettledForMatches.has(matchId)) {
        await this.settlePendingPredictionsForMatch(matchId, matchRow);
        predictionsSettledForMatches.add(matchId);
      }

      const decision = this.evaluateSelectionForMatch(String(bet.selection ?? ''), matchRow);
      if (!decision) {
        unresolved++;
        continue;
      }

      const returnAmount =
        decision.status === 'WON'
          ? Number(bet.stake ?? 0) * Number(bet.odds ?? 0)
          : decision.status === 'VOID'
            ? Number(bet.stake ?? 0)
            : 0;

      const roundedReturn = Number(returnAmount.toFixed(2));
      pendingSettlements.push({
        betId: String(bet.bet_id),
        userId: String(bet.user_id),
        status: decision.status,
        returnAmount: roundedReturn,
        profit: Number((roundedReturn - Number(bet.stake ?? 0)).toFixed(2)),
        settledAt: new Date().toISOString(),
        notes: `Auto-settle (${decision.reason})`,
      });
    }

    if (pendingSettlements.length > 0 && typeof (this.db as any).settlePendingBetsAtomically === 'function') {
      const result = await (this.db as any).settlePendingBetsAtomically(pendingSettlements);
      return { settled: Number(result.settled ?? 0), unresolved, budget: result.budget ?? null };
    }

    let settled = 0;
    for (const item of pendingSettlements) {
      const result = await this.db.settlePendingBetAtomically(item);
      if (result.settled) settled++;
    }
    const budget = await this.db.getBudget(userId);
    return { settled, unresolved, budget };
  }

  async placeBet(
    userId: string,
    matchId: string,
    marketName: string,
    selection: string,
    odds: number,
    stake: number,
    ourProbability: number,
    expectedValue: number,
    meta?: { homeTeamName?: string; awayTeamName?: string; competition?: string; matchDate?: string | Date; source?: 'manual' | 'automation' | 'unknown'; predictionId?: string | null; skipPendingSync?: boolean }
  ) {
    const normalizedStake = Number(stake);
    if (!Number.isFinite(normalizedStake) || normalizedStake <= 0) throw new Error('Importo puntata non valido');
    if (normalizedStake < 1) throw new Error('Puntata minima bookmaker: 1 EUR');
    if (!Number.isFinite(Number(odds)) || Number(odds) <= 1) throw new Error('Quota non valida');

    if (!meta?.skipPendingSync) await this.syncPendingBets(userId);
    const predictionId = meta?.predictionId ?? await this.db.findPredictionForBet(matchId, marketName, selection);
    const bet = {
      betId: uuidv4(),
      userId,
      matchId,
      homeTeamName: meta?.homeTeamName ?? null,
      awayTeamName: meta?.awayTeamName ?? null,
      competition: meta?.competition ?? null,
      matchDate: meta?.matchDate ?? null,
      marketName,
      selection,
      odds: Number(odds),
      stake: Number(normalizedStake.toFixed(2)),
      ourProbability: Number(ourProbability),
      expectedValue: Number(expectedValue),
      status: 'PENDING',
      placedAt: new Date(),
      dataQuality: 'post_fix',
      source: meta?.source ?? 'manual',
      predictionId,
    };

    const placement = await this.db.placeBetAtomically(bet);
    if ('reason' in placement) {
      if (placement.reason === 'duplicate') throw new Error('Scommessa gia fatta');
      if (placement.availableBudget === null) throw new Error('Budget non trovato');
      throw new Error(`Budget insufficiente: EUR ${placement.availableBudget.toFixed(2)} disponibili`);
    }
    const newBudget = await this.db.getBudget(userId);
    return { bet, budget: newBudget };
  }

  async settleBet(betId: string, won: boolean, returnAmount?: number) {
    const status: 'WON' | 'LOST' = won ? 'WON' : 'LOST';
    return this.settleBetInternal(betId, status, returnAmount, 'Settle manuale');
  }

  private mapCompletedMatches(rawMatches: any[]): MatchData[] {
    const optionalNumber = (value: unknown): number | undefined =>
      value == null || !Number.isFinite(Number(value)) ? undefined : Number(value);
    const optionalCount = (value: unknown): number | undefined => observedMarketCount(value) ?? undefined;
    return rawMatches
      .filter((m: any) => m.home_goals != null && m.away_goals != null &&
        String(m.match_id ?? '').trim() &&
        Number.isFinite(Number(m.home_goals)) && Number(m.home_goals) >= 0 &&
        Number.isFinite(Number(m.away_goals)) && Number(m.away_goals) >= 0 &&
        String(m.home_team_id ?? '').trim() && String(m.away_team_id ?? '').trim() &&
        Number.isFinite(historicalTimestamp(m.date)))
      .map((m: any) => ({
        matchId: String(m.match_id), homeTeamId: String(m.home_team_id), awayTeamId: String(m.away_team_id),
        date: new Date(historicalTimestamp(m.date)), homeGoals: Number(m.home_goals), awayGoals: Number(m.away_goals),
        homeXG: optionalNumber(m.home_xg), awayXG: optionalNumber(m.away_xg),
        homeShotsOnTarget: optionalCount(m.home_shots_on_target),
        awayShotsOnTarget: optionalCount(m.away_shots_on_target),
        homeTotalShots: optionalCount(m.home_shots),
        awayTotalShots: optionalCount(m.away_shots),
        homePossession: optionalNumber(m.home_possession),
        awayPossession: optionalNumber(m.away_possession),
        homeFouls: optionalNumber(m.home_fouls),
        awayFouls: optionalNumber(m.away_fouls),
        homeYellowCards: optionalCount(m.home_yellow_cards),
        awayYellowCards: optionalCount(m.away_yellow_cards),
        homeRedCards: optionalCount(m.home_red_cards),
        awayRedCards: optionalCount(m.away_red_cards),
        referee: m.referee,
        competition: m.competition,
        season: m.season,
      }));
  }

  private async loadBacktestMatches(competition: string, season?: string): Promise<MatchData[]> {
    const matches = this.mapCompletedMatches(await this.db.getMatches({ competition, season }));
    if (matches.length < 50) throw new Error(`Servono almeno 50 partite. Disponibili: ${matches.length}`);
    return matches;
  }

  async runWalkForwardBacktest(
    competition: string,
    season?: string,
    historicalOdds?: Record<string, Record<string, number>>,
    options?: {
      initialTrainMatches?: number;
      testWindowMatches?: number;
      stepMatches?: number;
      confidenceLevel?: 'high_only' | 'medium_and_above';
      expandingWindow?: boolean;
      maxFolds?: number;
      saveIndividualRuns?: boolean;
      compareBaseline?: boolean;
      optimizeRankingWeights?: boolean;
    },
    persist = true
  ): Promise<any> {
    if (isTop5BacktestRequest(competition)) {
      return this.runTop5WalkForwardBacktest(season, historicalOdds, options);
    }

    const matches = await this.loadBacktestMatches(competition, season);
    // Post-match reviews have no historical availability guarantees. Do not use
    // their current tuning to select bets in a reconstruction of the past.
    const adaptiveTuning = this.buildEmptyAdaptiveTuningProfile();
    this.backtester.setAdaptiveTuning(adaptiveTuning);
    let oddsDetailMap: Record<string, HistoricalOddsContextEntry>;
    if (historicalOdds && Object.keys(historicalOdds).length > 0) {
      oddsDetailMap = Object.entries(historicalOdds).reduce((acc, [matchId, odds]) => {
        acc[matchId] = {
          odds,
          oddsSource: 'unknown',
          snapshotSource: null,
          capturedAt: null,
          usedFallbackBookmaker: false,
          usedSyntheticOdds: false,
        };
        return acc;
      }, {} as Record<string, HistoricalOddsContextEntry>);
    } else {
      const eurobet = await this.db.getHistoricalOddsDetailMap({ competition, season });
      const footballData = typeof (this.db as any).getFootballDataHistoricalOddsMap === 'function'
        ? await this.db.getFootballDataHistoricalOddsMap({ competition, season })
        : {};
      // Eurobet reale prevale dove presente; football-data (1X2 + O/U 2.5)
      // riempie i buchi → sblocca ROI/CLV reale sui mercati goal (stage 3).
      oddsDetailMap = { ...footballData, ...eurobet } as Record<string, HistoricalOddsContextEntry>;
    }
    const oddsMap = Object.entries(oddsDetailMap).reduce((acc, [matchId, detail]) => {
      acc[matchId] = detail.odds;
      return acc;
    }, {} as Record<string, Record<string, number>>);

    const result = this.backtester.runWalkForwardBacktest(matches, oddsMap, options, oddsDetailMap);
    if (options?.optimizeRankingWeights === true) {
      result.rankingOptimization = this.backtester.runRankingWeightSearch(matches, oddsMap, {
        confidenceLevel: options.confidenceLevel ?? 'medium_and_above',
        maxFolds: Math.min(Number(options.maxFolds ?? 5), 5),
      }, oddsDetailMap);
    }
    const payload: WalkForwardBacktestResult & {
      kind: 'walk_forward';
      competition: string;
      season: string;
    confidenceLevel: 'high_only' | 'medium_and_above';
    adaptiveTuning: AdaptiveEngineTuningProfile;
    historicalOddsCoverage: number;
      reportSnapshot: ReturnType<typeof buildBacktestReport>;
      resultId: number;
    } = {
      kind: 'walk_forward',
      competition,
      season: season ?? 'all',
      confidenceLevel: options?.confidenceLevel ?? 'medium_and_above',
      expandingWindow: options?.expandingWindow !== false,
      adaptiveTuning,
      historicalOddsCoverage: Object.keys(oddsMap).length,
      ...result,
      reportSnapshot: buildBacktestReport({}),
      resultId: 0,
    };
    payload.reportSnapshot = buildBacktestReport(payload);
    if (persist) {
      const resultId = await this.db.saveBacktestResult(competition, season ?? 'all', payload);
      payload.resultId = resultId;
    } else {
      payload.resultId = 0;
    }
    return payload;
  }

  private async runTop5WalkForwardBacktest(
    season?: string,
    historicalOdds?: Record<string, Record<string, number>>,
    options?: {
      initialTrainMatches?: number;
      testWindowMatches?: number;
      stepMatches?: number;
      confidenceLevel?: 'high_only' | 'medium_and_above';
      expandingWindow?: boolean;
      maxFolds?: number;
      saveIndividualRuns?: boolean;
      compareBaseline?: boolean;
      optimizeRankingWeights?: boolean;
    }
  ) {
    const competitionResults: any[] = [];
    const competitionErrors: Array<{ competition: string; message: string }> = [];
    const saveIndividualRuns = options?.saveIndividualRuns === true;

    for (const competition of TOP_5_COMPETITIONS) {
      try {
        competitionResults.push(await this.runWalkForwardBacktest(competition, season, historicalOdds, options, saveIndividualRuns));
      } catch (error) {
        competitionErrors.push({
          competition,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }

    if (competitionResults.length === 0) {
      throw new Error(`Top 5 walk-forward non eseguibile: ${competitionErrors.map((item) => `${item.competition}: ${item.message}`).join(' | ')}`);
    }

    const top5Aggregate = buildTop5BacktestAggregate(competitionResults);
    const probabilityMetrics = mergeBacktestProbabilityMetrics(competitionResults
      .map((result) => result.probabilityMetrics).filter(Boolean));
    const rankingOptimizations = competitionResults
      .map((result) => result?.rankingOptimization)
      .filter(Boolean);
    const payload: Record<string, any> = {
      kind: 'walk_forward',
      isTop5Aggregate: true,
      competition: TOP_5_BACKTEST_KEY,
      competitionLabel: 'Top 5 campionati',
      season: season ?? 'all',
      confidenceLevel: options?.confidenceLevel ?? 'medium_and_above',
      saveIndividualRuns,
      expandingWindow: options?.expandingWindow !== false,
      top5Aggregate,
      aggregate: top5Aggregate,
      byCompetition: top5Aggregate.byCompetition,
      competitionResults,
      competitionErrors,
      detailedBets: competitionResults.flatMap((result) => Array.isArray(result?.detailedBets) ? result.detailedBets : []),
      probabilityMetrics,
      brierScore: probabilityMetrics?.brierScore ?? 0,
      logLoss: probabilityMetrics?.logLoss ?? 0,
      summary: {
        averageBrierScore: probabilityMetrics?.brierScore ?? 0,
        averageLogLoss: probabilityMetrics?.logLoss ?? 0,
      },
      betsPlaced: top5Aggregate.totalBets,
      betsWon: top5Aggregate.byCompetition.reduce((sum, item) => sum + item.betsWon, 0),
      totalStaked: top5Aggregate.totalStaked,
      netProfit: top5Aggregate.profitLoss,
      roi: top5Aggregate.roi,
      winRate: top5Aggregate.winRate,
      averageClv: top5Aggregate.averageClv,
      positiveClvRate: top5Aggregate.positiveClvRate,
      rankingOptimization: rankingOptimizations[0] ?? null,
      overfittingRisk: rankingOptimizations.some((result) => result.overfittingRisk === 'HIGH') ? 'HIGH' : rankingOptimizations.some((result) => result.overfittingRisk === 'MEDIUM') ? 'MEDIUM' : null,
      overfittingWarnings: rankingOptimizations.flatMap((result) => Array.isArray(result.overfittingWarnings) ? result.overfittingWarnings : []),
    };
    payload.reportSnapshot = buildBacktestReport(payload);
    const resultId = await this.db.saveBacktestResult(TOP_5_BACKTEST_KEY, season ?? 'all', payload);
    payload.resultId = resultId;
    return payload;
  }
}

