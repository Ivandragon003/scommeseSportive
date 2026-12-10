import { isPlayerDataEnabled } from './PlayerDataConfig';

export const MATCH_EVENT_ADDITIONAL_MARKETS: string[] = [
  'h2h_3_way',
  'spreads',
  'alternate_totals',
  'alternate_spreads',
  'alternate_totals_cards',
  'alternate_spreads_cards',
  'team_totals',
  'alternate_team_totals',
  'btts',
  'double_chance',
  'draw_no_bet',
  'player_shots',
  'player_shots_on_target',
  'player_goal_scorer_anytime',
  'alternate_totals_corners',
  'alternate_spreads_corners',
  'alternate_team_totals_corners',
  'corners_1x2',
];

export const enabledMatchEventMarkets = (): string[] => isPlayerDataEnabled()
  ? [...MATCH_EVENT_ADDITIONAL_MARKETS]
  : MATCH_EVENT_ADDITIONAL_MARKETS.filter((market) => !market.startsWith('player_'));

/**
 * Event markets that automation does not pay for: corners are disabled in the engine, no model prices team
 * goal totals, and this build cannot read or price double chance (corrected Model A can and requests it).
 */
const UNPLAYABLE_EVENT_MARKETS: ReadonlySet<string> = new Set([
  'alternate_totals_corners', 'alternate_spreads_corners', 'alternate_team_totals_corners', 'corners_1x2',
  'team_totals', 'alternate_team_totals',
  'double_chance',
]);

export const playableMatchEventMarkets = (): string[] =>
  enabledMatchEventMarkets().filter((market) => !UNPLAYABLE_EVENT_MARKETS.has(market));

export const hasCurrentMatchMarketCoverage = (markets: unknown): boolean => {
  if (!Array.isArray(markets)) return false;
  const requested = new Set(markets.map((market) => String(market).trim()).filter(Boolean));
  return enabledMatchEventMarkets().every((market) => requested.has(market))
    && !requested.has('correct_score');
};
