import API from './api';

export type NightlyOpportunity = {
  id: string; matchId: string; family: 'A' | 'C'; selection: string; classification: 'LOW';
  createdAt: string; origin: 'NIGHTLY';
  snapshot: { matchLabel?: string; kickoffAt?: string; market?: string; quote: {
    odds: number; bookmaker: string; source: string; capturedAt: string; updatedAt?: string;
  } };
};
export type NightlyOpportunityPage = { rows: NightlyOpportunity[]; total: number; offset: number; limit: number };
export type NightlyOpportunityQuery = { family?: 'A' | 'C'; from?: string; to?: string; offset: number; limit: number };
const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

export async function getNightlyOpportunities(query: NightlyOpportunityQuery, signal?: AbortSignal): Promise<NightlyOpportunityPage> {
  const response = await API.get('/wallets/opportunities/nightly', { params: query, signal });
  const data = response.data?.data;
  if (response.data?.success !== true || !data || !Array.isArray(data.rows) || !count(data.total)
    || !count(data.offset) || !count(data.limit) || data.limit < 1 || data.total < data.rows.length
    || !data.rows.every((row: any) => row && typeof row.id === 'string' && typeof row.matchId === 'string'
      && ['A', 'C'].includes(row.family) && row.classification === 'LOW' && row.origin === 'NIGHTLY'
      && typeof row.selection === 'string' && Number.isFinite(Date.parse(row.createdAt))
      && row.snapshot?.quote && Number.isFinite(row.snapshot.quote.odds) && row.snapshot.quote.odds > 1
      && typeof row.snapshot.quote.bookmaker === 'string' && row.snapshot.quote.bookmaker.trim()
      && row.snapshot.quote.source === 'odds_api' && Number.isFinite(Date.parse(row.snapshot.quote.capturedAt)))) {
    throw new Error('Archivio LOW notturno non disponibile.');
  }
  return data;
}
