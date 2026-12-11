/**
 * A-prezzo selection rule (backend/experiments/a-price/PROTOCOLLO.md, version 3). Pure functions only: no database,
 * no provider calls and no Model A probabilities. Prices come from foreign sites of ADM-licensed brands and
 * are never attributed to the Italian site.
 */

export const A_PRICE_PROTOCOL_SHA256 = '8d0f85d0692a073911d1347471b8853407a694c4e8aee88d0628476519aace65';
export const A_PRICE_LABEL = 'A-prezzo';
export const A_PRICE_MIN_ODDS = 1.30;
export const A_PRICE_TOLERANCE = 0.99;
export const A_PRICE_STAKE_BASIS_POINTS = 100;
/** The only API brand whose Italian site the user can play automatically. */
export const A_PRICE_AUTOMATIC_BRAND = '888sport';

/** Odds API title -> API key and the real site the price comes from. Betfair Exchange is excluded (gross odds). */
export const A_PRICE_ITALIAN_BRANDS: Readonly<Record<string, { key: string; origin: string; italianSite: string }>> = {
  'Codere (IT)': { key: 'codere_it', origin: 'codere_it (.it)', italianSite: 'codere.it' },
  'William Hill': { key: 'williamhill', origin: 'williamhill (.com)', italianSite: 'williamhill.it' },
  Betsson: { key: 'betsson', origin: 'betsson (.com)', italianSite: 'betsson.it' },
  '888sport': { key: 'sport888', origin: 'sport888 (.com)', italianSite: '888 Italia' },
  'LeoVegas (SE)': { key: 'leovegas_se', origin: 'leovegas_se (.com/sv-se)', italianSite: 'leovegas.it' },
  'Marathon Bet': { key: 'marathonbet', origin: 'marathonbet (.co.uk)', italianSite: 'marathonbet.it' },
  'Winamax (FR)': { key: 'winamax_fr', origin: 'winamax_fr (.fr)', italianSite: 'winamax.it' },
  'Winamax (DE)': { key: 'winamax_de', origin: 'winamax_de (.de)', italianSite: 'winamax.it' },
};

export type APriceSelection = 'homeWin' | 'draw' | 'awayWin' | 'over25' | 'under25';
export type APriceQuote = { bookmaker: string; market: string; selection: string; odds: number; capturedAt: string;
  source?: string; line?: number | null; usedSyntheticOdds?: boolean };
export type APriceBrandPrice = { odds: number; origin: string; key: string };
export type APriceProposal = {
  market: '1x2' | 'totals'; selection: APriceSelection; minOdds: number; pinnacleProbability: number;
  pinnacleFairOdds: number; capturedAt: string; pinnacleSheet: Record<string, number>;
  italianPrices: Record<string, APriceBrandPrice>;
  /** Brands of the table whose price reaches the minimum, best price first. */
  reachedBy: string[];
  best: ({ bookmaker: string } & APriceBrandPrice) | null;
  /** 888sport price when it reaches the minimum: the only automatic bet. */
  automaticOdds: number | null;
};
export type APriceDecision = { proposal: APriceProposal } | { proposal: null; reason: string };

const GROUPS: { market: '1x2' | 'totals'; selections: APriceSelection[] }[] = [
  { market: '1x2', selections: ['homeWin', 'draw', 'awayWin'] },
  { market: 'totals', selections: ['over25', 'under25'] },
];

/** Shin probabilities without margin for one complete sheet. */
export function shinProbabilities(odds: number[]): number[] {
  if (odds.length < 2 || odds.some((value) => !Number.isFinite(value) || value <= 1)) throw new Error('a_price_invalid_sheet');
  const q = odds.map((value) => 1 / value), total = q.reduce((sum, value) => sum + value, 0);
  const probs = (z: number) => q.map((value) => (Math.sqrt(z * z + 4 * (1 - z) * value * value / total) - z) / (2 * (1 - z)));
  let z = 0;
  if (total > 1) {
    let low = 0, high = 0.4;
    for (let i = 0; i < 80; i++) {
      const mid = (low + high) / 2;
      if (probs(mid).reduce((sum, value) => sum + value, 0) > 1) low = mid; else high = mid;
    }
    z = (low + high) / 2;
  }
  const p = probs(z), sum = p.reduce((acc, value) => acc + value, 0);
  return p.map((value) => value / sum);
}

const usable = (quote: APriceQuote, kickoffAt: string): boolean => quote.source === 'odds_api' && quote.usedSyntheticOdds !== true
  && Number.isFinite(quote.odds) && quote.odds > 1 && Number.isFinite(Date.parse(quote.capturedAt))
  && Date.parse(quote.capturedAt) < Date.parse(kickoffAt);

/** Applies the frozen rule to the quotes of one capture. The outcome never depends on a bookmaker price. */
export function selectAPriceProposal(quotes: APriceQuote[], kickoffAt: string): APriceDecision {
  const valid = quotes.filter((quote) => usable(quote, kickoffAt));
  const outcomes: { market: '1x2' | 'totals'; selection: APriceSelection; probability: number; capturedAt: string;
    sheet: Record<string, number> }[] = [];
  for (const group of GROUPS) {
    const pin = group.selections.map((selection) => valid.find((quote) => quote.bookmaker === 'Pinnacle'
      && quote.market === group.market && quote.selection === selection));
    if (pin.some((quote) => !quote)) continue;
    const fair = shinProbabilities(pin.map((quote) => quote!.odds));
    const sheet = Object.fromEntries(group.selections.map((key, i) => [key, pin[i]!.odds]));
    group.selections.forEach((selection, i) => outcomes.push({ market: group.market, selection, probability: fair[i],
      capturedAt: pin[i]!.capturedAt, sheet }));
  }
  if (!outcomes.length) return { proposal: null, reason: 'no_complete_pinnacle_sheet' };
  const eligible = outcomes.filter((outcome) => A_PRICE_TOLERANCE / outcome.probability >= A_PRICE_MIN_ODDS);
  if (!eligible.length) return { proposal: null, reason: 'no_outcome_with_minimum_at_least_1_30' };
  const chosen = eligible.reduce((a, b) => (b.probability > a.probability ? b : a));
  const minOdds = A_PRICE_TOLERANCE / chosen.probability;
  const italianPrices: Record<string, APriceBrandPrice> = {};
  for (const quote of valid) {
    const brand = A_PRICE_ITALIAN_BRANDS[quote.bookmaker];
    if (!brand || quote.market !== chosen.market || quote.selection !== chosen.selection) continue;
    if (!italianPrices[quote.bookmaker] || quote.odds > italianPrices[quote.bookmaker].odds) {
      italianPrices[quote.bookmaker] = { odds: quote.odds, origin: brand.origin, key: brand.key };
    }
  }
  const ranked = Object.entries(italianPrices).sort(([, a], [, b]) => b.odds - a.odds || a.key.localeCompare(b.key));
  const reachedBy = ranked.filter(([, price]) => price.odds >= minOdds).map(([name]) => name);
  const auto = italianPrices[A_PRICE_AUTOMATIC_BRAND];
  return { proposal: { market: chosen.market, selection: chosen.selection, minOdds, pinnacleProbability: chosen.probability,
    pinnacleFairOdds: 1 / chosen.probability, capturedAt: chosen.capturedAt, pinnacleSheet: chosen.sheet, italianPrices, reachedBy,
    best: ranked.length ? { bookmaker: ranked[0][0], ...ranked[0][1] } : null,
    automaticOdds: auto && auto.odds >= minOdds ? auto.odds : null } };
}

/** 1X2 and Over/Under 2.5 never push: the multiplier is the odds or zero. */
export function aPriceWon(selection: APriceSelection, homeGoals: number, awayGoals: number): boolean {
  return { homeWin: homeGoals > awayGoals, draw: homeGoals === awayGoals, awayWin: homeGoals < awayGoals,
    over25: homeGoals + awayGoals > 2.5, under25: homeGoals + awayGoals < 2.5 }[selection];
}

/** Stake rule: 1% of the A portfolio equity, rounded down to the cent, at least 1 cent. */
export function aPriceStakeCents(equityCents: number): number {
  return Math.max(1, Math.floor(equityCents * A_PRICE_STAKE_BASIS_POINTS / 10000));
}

/** Closing probability of the proposed outcome from one football-data CSV row: Pinnacle if present, else average. */
export function aPriceClosingProbability(row: Record<string, string>, selection: APriceSelection):
  { probability: number; source: 'pinnacle' | 'average'; odds: number[] } | null {
  const price = (value: string | undefined) => { const n = Number(value); return Number.isFinite(n) && n > 1 ? n : null; };
  const columns = { pinnacle: { one: ['PSCH', 'PSCD', 'PSCA'], ou: ['PC>2.5', 'PC<2.5'] },
    average: { one: ['AvgCH', 'AvgCD', 'AvgCA'], ou: ['AvgC>2.5', 'AvgC<2.5'] } };
  for (const source of ['pinnacle', 'average'] as const) {
    const totals = selection === 'over25' || selection === 'under25';
    const odds = (totals ? columns[source].ou : columns[source].one).map((column) => price(row[column]));
    if (odds.some((value) => value === null)) continue;
    const p = shinProbabilities(odds as number[]);
    const index = totals ? (selection === 'over25' ? 0 : 1) : ['homeWin', 'draw', 'awayWin'].indexOf(selection);
    return { probability: p[index], source, odds: odds as number[] };
  }
  return null;
}

export type APriceProviderEvent = { matchId: string; homeTeam: string; awayTeam: string; commenceTime: string; capturedAt?: string;
  bookmakers: { bookmakerKey: string; markets: { marketKey: string; outcomes: { name: string; price: number; point?: number }[] }[] }[] };

/** Pinnacle closing from a provider event: h2h by team names and Draw, totals only when the main line is 2.5. */
export function aPricePinnacleClosing(event: APriceProviderEvent, selection: APriceSelection):
  { probability: number; sheet: Record<string, number> } | null {
  const pinnacle = event.bookmakers.find((bookmaker) => bookmaker.bookmakerKey === 'pinnacle');
  if (!pinnacle) return null;
  if (selection === 'over25' || selection === 'under25') {
    const market = pinnacle.markets.find((m) => m.marketKey === 'totals');
    const over = market?.outcomes.find((o) => o.name === 'Over' && o.point === 2.5);
    const under = market?.outcomes.find((o) => o.name === 'Under' && o.point === 2.5);
    if (!over || !under || !(over.price > 1) || !(under.price > 1)) return null;
    const p = shinProbabilities([over.price, under.price]);
    return { probability: selection === 'over25' ? p[0] : p[1], sheet: { over25: over.price, under25: under.price } };
  }
  const market = pinnacle.markets.find((m) => m.marketKey === 'h2h');
  const price = (name: string) => market?.outcomes.find((o) => o.name === name)?.price;
  const odds = [price(event.homeTeam), price('Draw'), price(event.awayTeam)];
  if (odds.some((value) => !(Number(value) > 1))) return null;
  const p = shinProbabilities(odds as number[]);
  return { probability: p[['homeWin', 'draw', 'awayWin'].indexOf(selection)],
    sheet: { homeWin: odds[0] as number, draw: odds[1] as number, awayWin: odds[2] as number } };
}
