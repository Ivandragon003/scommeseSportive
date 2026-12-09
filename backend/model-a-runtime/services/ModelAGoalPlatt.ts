import recipe from './model-a-goal-platt.json';

/**
 * Frozen pooled Platt calibration of A's goal outcomes (recipe 962f7367…, fit on 2023/24).
 * Same mapping and coherence projection as experiments/a-prospective-variants/frozen_goals.py:
 * per-outcome logit-affine map, then 1X2 normalisation, complementary midpoints and
 * non-increasing PAVA on the five total lines. Every other market keeps the isotonic profile.
 */
export const GOAL_PLATT_KEYS = [
  'homeWin', 'draw', 'awayWin',
  'over05', 'under05', 'over15', 'under15', 'over25', 'under25', 'over35', 'under35', 'over45', 'under45',
  'btts', 'bttsNo',
] as const;
export const GOAL_PLATT_RECIPE_SHA256: string = recipe.recipeSha256;
const EPS = 1e-6;
const PROJECTION = '1x2-normalize+pair-midpoint+totals-pava-v1';

type Curve = { slope: number; intercept: number };
const coefficients: Curve[] = GOAL_PLATT_KEYS.map((key) => (recipe.pooledSelection as Record<string, Curve>)[key]);
if (recipe.schema !== 'a-corrected-calibration-shadow-v1' || recipe.algorithm !== 'platt_pooled_selection'
  || recipe.projection !== PROJECTION || !/^[a-f0-9]{64}$/.test(GOAL_PLATT_RECIPE_SHA256)
  || JSON.stringify(recipe.scoreKeys) !== JSON.stringify(GOAL_PLATT_KEYS)
  || coefficients.some((c) => !c || !Number.isFinite(c.slope) || !Number.isFinite(c.intercept) || c.slope < 0)) {
  throw new Error('Invalid frozen goal Platt recipe');
}

function map(probability: number, { slope, intercept }: Curve): number {
  if ((slope === 1 && intercept === 0) || probability === 0 || probability === 1) return probability;
  const p = Math.max(EPS, Math.min(1 - EPS, probability));
  const z = slope * Math.log(p / (1 - p)) + intercept;
  return z >= 0 ? 1 / (1 + Math.exp(-z)) : Math.exp(z) / (1 + Math.exp(z));
}

function nonIncreasing(values: number[]): number[] {
  const blocks: Array<[number, number]> = [];
  for (const value of values) {
    blocks.push([value, 1]);
    while (blocks.length > 1) {
      const [rightSum, rightCount] = blocks[blocks.length - 1];
      const [leftSum, leftCount] = blocks[blocks.length - 2];
      if (!(leftSum / leftCount < rightSum / rightCount)) break;
      blocks.splice(-2, 2, [leftSum + rightSum, leftCount + rightCount]);
    }
  }
  return blocks.flatMap(([sum, count]) => Array<number>(count).fill(sum / count));
}

const valid = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;

/**
 * Coherent goal probabilities, plus double chance and draw-no-bet derived from the calibrated 1X2.
 * Returns null when the sporting vector is incomplete: the caller then keeps its isotonic values.
 */
export function goalPlattProbabilities(raw: Record<string, number>): Record<string, number> | null {
  const input = GOAL_PLATT_KEYS.map((key) => raw?.[key]);
  if (!input.every(valid)) return null;
  const mapped = input.map((p, index) => map(p, coefficients[index]));
  const mass = mapped[0] + mapped[1] + mapped[2];
  if (!(mass > 0)) return null;
  const [home, draw, away] = mapped.slice(0, 3).map((p) => p / mass);
  const overs = nonIncreasing([3, 5, 7, 9, 11].map((index) => (mapped[index] + 1 - mapped[index + 1]) / 2));
  const yes = (mapped[13] + 1 - mapped[14]) / 2;
  const result: Record<string, number> = { homeWin: home, draw, awayWin: away, btts: yes, bttsNo: 1 - yes };
  ['05', '15', '25', '35', '45'].forEach((line, index) => {
    result[`over${line}`] = overs[index];
    result[`under${line}`] = 1 - overs[index];
  });
  result.double_chance_1x = home + draw;
  result.double_chance_x2 = draw + away;
  result.double_chance_12 = home + away;
  if (home + away > 0) {
    result.dnb_home = home / (home + away);
    result.dnb_away = away / (home + away);
  }
  if (!Object.values(result).every(valid)) return null;
  return result;
}

/** Replace only the goal outcomes the flat vector actually carries; all other calibrated keys stay unchanged. */
export function applyGoalPlatt(raw: Record<string, number>, calibrated: Record<string, number>): Record<string, number> {
  const goals = goalPlattProbabilities(raw);
  if (!goals) return calibrated;
  const result = { ...calibrated };
  for (const [key, value] of Object.entries(goals)) {
    if (Object.prototype.hasOwnProperty.call(calibrated, key)) result[key] = value;
  }
  return result;
}
