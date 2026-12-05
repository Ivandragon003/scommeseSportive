import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import NightlyOpportunityArchive from './NightlyOpportunityArchive';
import { getNightlyOpportunities, NightlyOpportunityPage } from '../../utils/nightlyOpportunityApi';

jest.mock('../../utils/nightlyOpportunityApi');
const get = getNightlyOpportunities as jest.MockedFunction<typeof getNightlyOpportunities>;
const data: NightlyOpportunityPage = { rows: [{ id: 'saved', family: 'C', matchId: 'match', selection: 'under25',
  classification: 'LOW', origin: 'NIGHTLY', createdAt: '2026-12-05T02:10:00Z',
  snapshot: { matchLabel: 'Casa – Ospite', quote: { odds: 2.45, bookmaker: 'Bookmaker reale', source: 'odds_api', capturedAt: '2026-12-05T02:09:00Z' } } }], total: 51, offset: 0, limit: 50 };
beforeEach(() => { jest.resetAllMocks(); get.mockResolvedValue(data); });

test('paginates saved-only quotes without creating a transaction', async () => {
  render(<NightlyOpportunityArchive model="all" from="" to="" />);
  expect(await screen.findByText('Quota conservata: 2.45 · Bookmaker reale')).toBeTruthy();
  expect(screen.getByText(/non sono quote aggiornate/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'LOW successive' }));
  await waitFor(() => expect(get).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 50, limit: 50 }), expect.anything()));
});

test('failed reads remain explicit and can be retried', async () => {
  get.mockRejectedValueOnce(new Error('offline'));
  render(<NightlyOpportunityArchive model="A" from="2026-12-01" to="2026-12-06" />);
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(screen.queryByText('Nessuna opportunità LOW nei filtri scelti.')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Riprova opportunità LOW' }));
  expect(await screen.findByText('Casa – Ospite')).toBeTruthy();
});
