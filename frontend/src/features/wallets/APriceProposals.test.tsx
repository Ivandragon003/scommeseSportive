import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import API from '../../utils/api';
import APriceProposals from './APriceProposals';

jest.mock('../../utils/api', () => ({ __esModule: true, default: { get: jest.fn(), post: jest.fn() } }));
const mockedGet = API.get as jest.Mock;
const mockedPost = API.post as jest.Mock;

const base = {
  label: 'A-prezzo', kickoffAt: new Date(Date.now() + 3_600_000).toISOString(), competition: 'Serie A',
  market: '1x2', pinnacleFairOdds: 1.6, pinnacleProbability: 0.625, capturedAt: new Date().toISOString(),
  closing: null, pinnacleClosing: null, result: null, manualBets: [],
};
const reached = { ...base, id: 'aprice:11111111-1111-4111-8111-111111111111', matchId: 'm1', matchLabel: 'Inter – Monza',
  selection: 'homeWin', minOdds: 1.584, reachedBy: [{ bookmaker: '888sport', odds: 1.62, origin: 'sport888 (.com)' }],
  best: { bookmaker: '888sport', odds: 1.62, origin: 'sport888 (.com)' },
  automaticBet: { id: 'aprice-bet:1', bookmaker: '888sport', odds: 1.62, stakeCents: 1200, returnCents: null, clvPinnacle: null, clvCsv: null } };
const unreached = { ...base, id: 'aprice:22222222-2222-4222-8222-222222222222', matchId: 'm2', matchLabel: 'Lecce – Sassuolo',
  selection: 'under25', minOdds: 1.7, reachedBy: [], best: { bookmaker: 'Betsson', odds: 1.66, origin: 'betsson (.com)' },
  automaticBet: null };

describe('APriceProposals', () => {
  beforeEach(() => { jest.clearAllMocks(); mockedGet.mockResolvedValue({ data: { success: true, data: [reached, unreached] } }); });

  test('lists every match with the minimum odds, the foreign origin and the 888-only automatic bet', async () => {
    render(<APriceProposals />);
    expect(await screen.findByText('888sport 1,62 (sport888 (.com))')).toBeTruthy();
    expect(screen.getByText('1,58')).toBeTruthy();
    expect(screen.getByText('Nessuno fra quelli dell’API · migliore Betsson 1,66 (betsson (.com))')).toBeTruthy();
    expect(screen.getByText('nessuna: 888 non raggiunge la quota minima')).toBeTruthy();
    expect(screen.getByText(/non dai siti \.it/)).toBeTruthy();
  });

  test('records the Italian site and the odds taken on a proposal that no API brand reaches', async () => {
    mockedPost.mockResolvedValue({ data: { success: true, data: { id: 'aprice-manual:1' } } });
    render(<APriceProposals />);
    await screen.findByText('Lecce – Sassuolo');
    const form = screen.getByRole('form', { name: 'Registra la tua giocata su Lecce – Sassuolo' });
    fireEvent.change(form.querySelector('select')!, { target: { value: 'eurobet.it' } });
    const [taken, stake] = Array.from(form.querySelectorAll('input'));
    fireEvent.change(taken, { target: { value: '1,72' } });
    fireEvent.change(stake, { target: { value: '10' } });
    fireEvent.click(form.querySelector('button')!);
    await waitFor(() => expect(mockedPost).toHaveBeenCalledWith(`/a-price/proposals/${encodeURIComponent(unreached.id)}/manual-bets`,
      { itBookmaker: 'eurobet.it', oddsTaken: 1.72, stakeCents: 1000 }));
  });
});
