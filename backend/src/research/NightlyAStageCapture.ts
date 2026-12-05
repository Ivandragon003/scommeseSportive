import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import type { BetOpportunity, MarketOddsGroup } from '../models/value/ValueBettingEngine';
import { alignOddsKeysInternal, type PredictionResponse } from '../services/PredictionService';
import { CANONICAL_RECOMMENDATION_POLICY, isVisibleCanonicalTeamBet, type SharedPredictionOdds } from '../services/CanonicalBetRecommendation';
import type { RecommendationQuote } from './AppRecommendationQuotes';
import { paperSelectionKey } from './PaperBetSelections';
import { recommendationQuoteReason } from './ResearchRecommendationPolicy';
import { researchHash, researchJson } from './ResearchStore';
import type { RecommendationJob } from './ResearchRecommendationStore';

export const NIGHTLY_A_STAGE_SCHEMA = 'nightly-a-stages-v1';
const MAX_CAPTURE_BYTES = 16 * 1024 * 1024;
export type NightlyACandidateBoard = { groups: Record<string, MarketOddsGroup>; values: readonly BetOpportunity[] };
type ObservedOpportunity = BetOpportunity & { bookmakerName?: string };
type ProviderQuote = RecommendationQuote & { usedSyntheticOdds?: boolean };
type ObservedPass = {
  kind: 'aggregate' | 'bookmaker'; asOf: string; inferredAt: string;
  sharedOdds: SharedPredictionOdds; quotes: readonly RecommendationQuote[];
  candidateBoard?: NightlyACandidateBoard; result: PredictionResponse;
};

const hash = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const fraction = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value)
  && value >= 0 && value <= 1 ? value : null;
const percent = (value: unknown): number | null => typeof value === 'number' ? fraction(value / 100) : null;
const iso = (value: unknown) => typeof value === 'string' && /(?:z|[+-]\d{2}:\d{2})$/i.test(value) ? Date.parse(value) : NaN;

function quoteView({ market, selection, side, line, team, odds, bookmaker, source,
  capturedAt, updatedAt, priceType, timestampEvidence, usedSyntheticOdds }: ProviderQuote) {
  return { market, selection, side, line, team, odds, bookmaker, source, capturedAt, updatedAt, priceType, timestampEvidence, usedSyntheticOdds };
}

function sameMarketUpdate(left: RecommendationQuote, right: RecommendationQuote): boolean {
  return left.bookmaker === right.bookmaker && left.market === right.market && left.line === right.line && left.team === right.team
    && iso(left.capturedAt) === iso(right.capturedAt) && iso(left.updatedAt) === iso(right.updatedAt);
}

function marketNoVig(quote: RecommendationQuote, board: readonly RecommendationQuote[], kind: ObservedPass['kind'],
  group: MarketOddsGroup | undefined) {
  const sides = quote.market === '1x2' ? ['home', 'draw', 'away'] : quote.market === 'btts' ? ['yes', 'no']
    : ['totals', 'team_totals', 'shots', 'shots_on_target', 'yellow_cards', 'cards_total'].includes(quote.market)
      && typeof quote.line === 'number' && quote.line % 1 === .5 ? ['under', 'over'] : null;
  if (!sides || !sides.includes(quote.side)) return null;
  const sameMarket = board.filter(other => sameMarketUpdate(quote, other));
  const prices = sides.map(side => [...new Set(sameMarket.filter(other => other.side === side).map(other => other.odds))]);
  if (prices.some(values => values.length !== 1)) return null;
  if (kind === 'aggregate') {
    if (!group || group.odds !== quote.odds) return null;
    const companions = prices.filter((_, index) => sides[index] !== quote.side).map(([price]) => price).sort((a, b) => a - b);
    const actual = [...group.companions].sort((a, b) => a - b);
    if (companions.length !== actual.length || companions.some((price, index) => price !== actual[index])) return null;
  }
  return (1 / quote.odds) / prices.reduce((sum, [price]) => sum + 1 / price, 0);
}

function quality(opportunity: BetOpportunity | undefined) {
  if (!opportunity) return null;
  const { dataQuality, dataWarnings, riskReasons, contextStrength, uncertaintyFactor,
    calibrationSampleSize, calibrationReliability, categoryCalibrationStatus, companionOddsAvailable,
    dynamicEvThreshold, edge, edgeNoVig, isValueBet, evReason, marketCategory, marketTier, rankingScore } = opportunity;
  return { dataQuality, dataWarnings, riskReasons, contextStrength, uncertaintyFactor, calibrationSampleSize, calibrationReliability,
    categoryCalibrationStatus, companionOddsAvailable, dynamicEvThreshold, edge, edgeNoVig, isValueBet, evReason, marketCategory, marketTier, rankingScore };
}

function boundQuotes(pass: ObservedPass) {
  const aligned = alignOddsKeysInternal(pass.sharedOdds.odds);
  const quotesBySelection = new Map<string, RecommendationQuote>();
  const ambiguous = new Set<string>();
  for (const quote of pass.quotes) {
    const packetBookmaker = pass.result.canonicalRecommendation?.odds.bookmakerBySelection[quote.selection];
    if (quote.timestampEvidence !== 'provider_update' || (quote as ProviderQuote).usedSyntheticOdds === true || iso(quote.updatedAt) > iso(quote.capturedAt)
      || recommendationQuoteReason(quote, new Date(pass.asOf), 'A')
      || !Number.isFinite(iso(quote.updatedAt)) || !Number.isFinite(iso(quote.capturedAt))
      || packetBookmaker !== quote.bookmaker || aligned[quote.selection] !== quote.odds) continue;
    const previous = quotesBySelection.get(quote.selection);
    if (previous && researchHash(quoteView(previous)) !== researchHash(quoteView(quote))) ambiguous.add(quote.selection);
    quotesBySelection.set(quote.selection, quote);
  }
  return [...quotesBySelection.values()].filter(quote => !ambiguous.has(quote.selection)).sort((a, b) => a.selection.localeCompare(b.selection));
}

function stagesForBoard(job: RecommendationJob, pass: ObservedPass) {
  const packet = pass.result.canonicalRecommendation;
  if (!packet || packet.asOf !== pass.asOf || packet.policyVersion !== CANONICAL_RECOMMENDATION_POLICY
    || packet.model.source !== 'PredictionService' || !/^APP-A-[a-f0-9]+$/.test(packet.model.version)
    || ![packet.model.codeHash, packet.model.configHash, packet.model.stateHash].every(hash)
    || packet.odds.source !== 'odds_api' || packet.odds.capturedAt !== pass.sharedOdds.capturedAt
    || pass.result.matchId !== job.matchId || !(iso(pass.asOf) <= iso(pass.inferredAt) && iso(pass.inferredAt) < iso(job.kickoffAt))) {
    throw new Error('inference_identity_or_time_invalid');
  }
  const quotes = boundQuotes(pass);
  if (pass.kind === 'bookmaker' && new Set(quotes.map(quote => quote.bookmaker)).size > 1) throw new Error('incoherent_bookmaker_board');
  const boardId = researchHash({ jobId: job.id, kind: pass.kind, asOf: pass.asOf, model: packet.model,
    input: pass.sharedOdds, quotes: quotes.map(quoteView) });
  const boardValues = new Map(pass.candidateBoard?.values.map(value => [value.selection, value]));
  const opportunities = new Map(pass.result.valueOpportunities.map(value => [value.selection, value]));
  const rows = quotes.map(quote => {
    const { market, selection } = quote;
    const selectionKey = paperSelectionKey(quote);
    // Both computations are already run by PredictionService. The fallback
    // board has its own category calibration/blending path and isn't a decision.
    const exact = (value?: ObservedOpportunity) => value?.bookmakerOdds === quote.odds
      && (!value.bookmakerName || value.bookmakerName === quote.bookmaker) ? value : undefined;
    const opportunity = exact(opportunities.get(selection));
    const prefilter = exact(boardValues.get(selection));
    const evaluated = opportunity ?? prefilter;
    const canonicalRank = packet.ranked.findIndex(item => item.selection === selection && Number(item.bookmakerOdds) === quote.odds);
    const canonicalSelected = packet.selected?.selection === selection && Number(packet.selected.bookmakerOdds) === quote.odds;
    const visible = canonicalRank >= 0 || (opportunity && isVisibleCanonicalTeamBet({ ...opportunity, kellyFraction: 1, suggestedStakePercent: 1 }));
    const recordedDecision = fraction(packet.probabilities.decision[selection]);
    const candidateDecision = percent((opportunity ?? (canonicalRank >= 0 ? packet.ranked[canonicalRank] : undefined))?.ourProbability);
    const decision = candidateDecision === recordedDecision ? recordedDecision : null;
    return {
      rowId: researchHash({ boardId, selection, quote: quoteView(quote) }), selection, selectionKey, market,
      marketCategory: evaluated?.marketCategory ?? null, quote: quoteView(quote),
      stagePath: opportunity ? 'operational_opportunity' : prefilter ? 'prefilter_board' : 'quote_only',
      status: canonicalSelected ? 'canonical_selected' : visible ? 'eligible_opportunity'
        : opportunity ? 'emitted_opportunity' : prefilter ? 'prefilter_only' : 'not_evaluated',
      canonicalRank: canonicalRank >= 0 ? canonicalRank + 1 : null,
      decisionPath: decision !== null ? opportunity ? 'operational_opportunity' : 'canonical_rank' : null,
      confidence: evaluated?.confidence ?? null, ev: percentLikeReturn(evaluated?.expectedValue),
      quoteReasonAtInference: recommendationQuoteReason(quote, new Date(pass.inferredAt), 'A'),
      probabilities: { contextual: fraction(packet.probabilities.raw[selection]), calibrated: percent(evaluated?.calibratedProbability),
        blended: percent(evaluated?.blendedProbability), decision,
        marketNoVig: marketNoVig(quote, quotes, pass.kind, pass.candidateBoard?.groups[selection]) },
      marketNoVigObserved: percent(evaluated?.marketProbabilityNoVig),
      qualityEvidence: quality(evaluated),
      calibrationInput: percent(evaluated?.modelProbability),
    };
  });
  return { boardId, kind: pass.kind, asOf: pass.asOf, inferredAt: pass.inferredAt, model: packet.model,
    prefilterBoardObserved: pass.candidateBoard !== undefined, quotesSupplied: quotes.length, rows,
    inputPriceCount: Object.keys(pass.sharedOdds.odds).length, unmatchedQuoteCount: pass.quotes.length - quotes.length };
}

function percentLikeReturn(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value / 100 : null;
}

/** Observer only. A capture failure is accounted for in evidence rather than in A/C execution. */
export class NightlyAStageCapture {
  private readonly boards = new Map<string, ReturnType<typeof stagesForBoard>>();
  private inferencePasses = 0;
  private captureFailures = 0;

  constructor(private readonly job: RecommendationJob) {}

  failed(): void { this.inferencePasses++; this.captureFailures++; }

  observe(pass: ObservedPass): void {
    this.inferencePasses++;
    try {
      const board = stagesForBoard(this.job, pass);
      this.boards.set(board.boardId, board);
    } catch { this.captureFailures++; }
  }

  snapshot(captureCompletedAt: string, appQuotesLoaded: number, bookmakerSheetsLoaded: number, providerEventId: unknown) {
    const { id: jobId, matchId, kickoffAt, runId, originInputId } = this.job;
    return { schemaVersion: NIGHTLY_A_STAGE_SCHEMA, family: 'A', jobId, matchId, kickoffAt, runId, originInputId,
      captureCompletedAt, providerEventId: typeof providerEventId === 'string' ? providerEventId : null,
      inputAvailableThrough: null, inputAvailability: 'technical_only',
      coverage: { appQuotesLoaded, bookmakerSheetsLoaded, inferencePasses: this.inferencePasses, capturedBoards: this.boards.size,
        captureFailures: this.captureFailures, scope: 'already_invoked_a_prediction_boards_and_bound_provider_quotes' },
      precision: { contextual: 'packet_fraction', modelStages: 'observed_engine_percent_rounded_to_two_decimals',
        decision: 'packet_fraction_when_bound_to_the_same_path', marketNoVig: 'complete_book_inverse_odds' },
      boards: [...this.boards.values()] };
  }

  envelope(...args: Parameters<NightlyAStageCapture['snapshot']>) {
    const snapshot = this.snapshot(...args);
    const omission = (reason: string) => ({ ...snapshot,
      coverage: { ...snapshot.coverage, capturedBoards: 0, omittedBoards: snapshot.boards.length, omission: reason }, boards: [] });
    const pack = (bytes: Buffer) => ({ schemaVersion: 'nightly-a-stages-envelope-v1', codec: 'gzip+base64',
      payloadSha256: createHash('sha256').update(bytes).digest('hex'), byteLength: bytes.length,
      payload: gzipSync(bytes, { level: 1 }).toString('base64') });
    try {
      const bytes = Buffer.from(researchJson(snapshot));
      if (bytes.length <= MAX_CAPTURE_BYTES) {
        const envelope = pack(bytes);
        if (Buffer.byteLength(envelope.payload, 'base64') <= MAX_CAPTURE_BYTES) return envelope;
      }
      return omission('capture_size_limit');
    } catch { return omission('capture_serialization_failed'); }
  }
}
