import API from './api';

export type APriceProposal = {
  id: string; label: string; matchId: string; kickoffAt: string; matchLabel: string; competition?: string;
  selection: 'homeWin' | 'draw' | 'awayWin' | 'over25' | 'under25'; market: string;
  minOdds: number; pinnacleFairOdds: number; pinnacleProbability: number; capturedAt: string;
  reachedBy: { bookmaker: string; odds: number | null; origin: string | null }[];
  best: { bookmaker: string; odds: number; origin: string } | null;
  closing: { probability: number; source: 'pinnacle' | 'average' } | null;
  pinnacleClosing: { probability: number; capturedAt: string } | null;
  result: { home: number; away: number } | null;
  automaticBet: { id: string; bookmaker: string; odds: number; stakeCents: number; returnCents: number | null;
    clvPinnacle: number | null; clvCsv: number | null } | null;
  manualBets: { id: string; itBookmaker: string; oddsTaken: number; stakeCents: number; placedAt: string;
    clvPinnacle: number | null; clvCsv: number | null }[];
};

export async function getAPriceProposals(): Promise<APriceProposal[]> {
  const response = await API.get('/a-price/proposals');
  if (response.data?.success !== true || !Array.isArray(response.data.data)) throw new Error('Proposte A-prezzo non disponibili.');
  return response.data.data;
}

export async function recordAPriceManualBet(proposalId: string,
  input: { itBookmaker: string; oddsTaken: number; stakeCents: number }): Promise<unknown> {
  const response = await API.post(`/a-price/proposals/${encodeURIComponent(proposalId)}/manual-bets`, input);
  if (response.data?.success !== true) throw new Error(response.data?.error || 'Registrazione non riuscita.');
  return response.data.data;
}
