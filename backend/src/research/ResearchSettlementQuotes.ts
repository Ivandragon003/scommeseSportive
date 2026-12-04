import { PredictionService } from '../services/PredictionService';
import { appQuoteSettlementSupported, RecommendationQuote } from './AppRecommendationQuotes';
import { GoalSettlement, settleGoalQuote } from './GoalSettlement';
import type { ResearchQuote } from './ResearchEvaluation';

export function appQuoteMissingStatisticFields(quote: RecommendationQuote, match: Record<string, any>): string[] {
  const fields = quote.market === 'cards_total'
    ? ['home_yellow_cards', 'away_yellow_cards', 'home_red_cards', 'away_red_cards']
    : quote.market === 'yellow_cards' ? ['home_yellow_cards', 'away_yellow_cards']
      : quote.market === 'shots_on_target' ? ['home_shots_on_target', 'away_shots_on_target']
        : quote.market !== 'shots' ? []
          : quote.team === 'home' ? ['home_shots'] : quote.team === 'away' ? ['away_shots'] : ['home_shots', 'away_shots'];
  return fields.filter(field => !validObservedCount(match[field]));
}

const validObservedCount = (value: any): boolean => value !== null && value !== undefined
  && typeof value !== 'boolean' && String(value).trim() !== ''
  && Number.isSafeInteger(Number(value)) && Number(value) >= 0;
const unresolved = (): GoalSettlement => ({ status: 'UNRESOLVED', returnMultiplier: null });
let statEvaluator: PredictionService | undefined;

/** Keep read-only ledger checks outside the version-pinned C recommendation module. */
export function assessStoredAppQuote(quote: RecommendationQuote, match: Record<string, any>): GoalSettlement {
  if (!quote || !match || !appQuoteSettlementSupported(quote)) return unresolved();
  if (settleGoalQuote(quote as ResearchQuote, 0, 0).status !== 'UNRESOLVED') {
    return settleGoalQuote(quote as ResearchQuote, match.home_goals, match.away_goals);
  }
  if (appQuoteMissingStatisticFields(quote, match).length
    || !validObservedCount(match.home_goals) || !validObservedCount(match.away_goals)) return unresolved();
  const domain = quote.market === 'cards_total' ? 'cards_total' : quote.market === 'yellow_cards' ? 'yellow'
    : quote.market === 'shots_on_target' ? 'sot_total' : quote.team ? `shots_${quote.team}` : 'shots_total';
  // This method uses only its arguments; avoid constructor recovery/background work.
  statEvaluator ??= Object.create(PredictionService.prototype) as PredictionService;
  const result = statEvaluator.evaluateSelectionAgainstMatch(`${domain}_${quote.side}_${quote.line!.toFixed(1)}`, match);
  return result ? { status: result.status, returnMultiplier: result.status === 'WON' ? quote.odds : result.status === 'VOID' ? 1 : 0 } : unresolved();
}
