import params from './model-a-cards-p3star.json';
import { negBinOver } from '../models/utils/MathUtils';

/**
 * Frozen P3* card adjustment of corrected A (docs/performance/model-a-cards-hypotheses-2026-12-09.md).
 * mu* = mu x L[league] x exp(b_gap (|pHome - pAway| - c_gap) + b_derby (derby - c_derby)), r unchanged.
 * pHome/pAway are the raw Dixon-Coles + Poisson-xG ensemble 1X2, before form, calibration and blending.
 * Only booking-point lines change; yellow-only lines keep the baseline.
 */
export const CARDS_P3STAR_SOURCE_SHA256: string = params.sourceSha256;
type Pair = [string, string];
const derbies = params.derbies as unknown as Record<string, Pair[]>;
const level = params.level as Record<string, number>;
const { slopes, centring } = params;

if (params.schema !== 'model-a-cards-p3star-v1' || !/^[a-f0-9]{64}$/.test(CARDS_P3STAR_SOURCE_SHA256)
  || ![slopes.gapFitA, slopes.derby, centring.gapFitA, centring.derby].every(Number.isFinite)
  || Object.values(level).some((value) => !Number.isFinite(value) || value <= 0)) {
  throw new Error('Invalid frozen card P3* parameters');
}

export function isCardsDerby(competition: string | undefined, homeTeamId: string, awayTeamId: string): boolean {
  return (derbies[competition ?? ''] ?? []).some(([a, b]) =>
    (a === homeTeamId && b === awayTeamId) || (a === awayTeamId && b === homeTeamId));
}

/** Multiplier on the expected booking points; 1 when the 1X2 inputs are unusable. */
export function cardsP3StarMultiplier(input: { competition?: string; homeTeamId: string; awayTeamId: string;
  homeWin: unknown; awayWin: unknown }): number {
  const home = Number(input.homeWin), away = Number(input.awayWin);
  if (!Number.isFinite(home) || !Number.isFinite(away) || home < 0 || away < 0 || home + away > 1 + 1e-9) return 1;
  const derby = isCardsDerby(input.competition, input.homeTeamId, input.awayTeamId) ? 1 : 0;
  const intensity = Math.exp(slopes.gapFitA * (Math.abs(home - away) - centring.gapFitA)
    + slopes.derby * (derby - centring.derby));
  return (level[input.competition ?? ''] ?? 1) * intensity;
}

type CardsLike = { expectedTotalCards: number; negBinParams: { r: number };
  overUnderTotal?: Record<string, { over: number; under: number }> };

/** Apply P3* to the card distribution and to the cardsTotal* keys of the flat probabilities, in place. */
export function applyCardsP3Star(cards: CardsLike | undefined, flat: Record<string, number>,
  input: { competition?: string; homeTeamId: string; awayTeamId: string }): number {
  if (!cards || !Number.isFinite(cards.expectedTotalCards) || cards.expectedTotalCards <= 0) return 1;
  const multiplier = cardsP3StarMultiplier({ ...input, homeWin: flat.homeWin, awayWin: flat.awayWin });
  if (multiplier === 1) return 1;
  const mu = cards.expectedTotalCards * multiplier;
  const r = Math.max(3, cards.negBinParams.r * 0.82);
  const table: Record<string, { over: number; under: number }> = {};
  for (const line of Object.keys(cards.overUnderTotal ?? {})) {
    const over = negBinOver(Number(line), mu, r);
    table[line] = { over: parseFloat(over.toFixed(6)), under: parseFloat((1 - over).toFixed(6)) };
    const key = line.replace('.', '');
    flat[`cardsTotalOver${key}`] = table[line].over;
    flat[`cardsTotalUnder${key}`] = table[line].under;
  }
  cards.overUnderTotal = table;
  cards.expectedTotalCards = parseFloat(mu.toFixed(4));
  return multiplier;
}
