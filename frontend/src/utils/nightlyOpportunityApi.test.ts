import API from './api';
import { getNightlyOpportunities } from './nightlyOpportunityApi';

jest.mock('./api', () => ({ __esModule: true, default: { get: jest.fn() } }));
const page = { rows: [{ id: 'low', family: 'A', matchId: 'match', selection: 'over25', classification: 'LOW',
  origin: 'NIGHTLY', createdAt: '2026-12-05T02:00:00Z', snapshot: { quote: { odds: 2.1, bookmaker: 'Bookmaker', source: 'odds_api', capturedAt: '2026-12-05T02:00:00Z' } } }], total: 1, offset: 0, limit: 50 };
beforeEach(() => jest.clearAllMocks());
test('reads preserved real quotes without applying a live freshness limit', async () => {
  (API.get as jest.Mock).mockResolvedValue({ data: { success: true, data: page } });
  expect(await getNightlyOpportunities({ offset: 0, limit: 50 })).toEqual(page);
});
test('rejects malformed or synthetic quote archives instead of rendering an empty success', async () => {
  (API.get as jest.Mock).mockResolvedValue({ data: { success: true, data: { ...page, rows: [{ ...page.rows[0], snapshot: { quote: { ...page.rows[0].snapshot.quote, source: 'model_completion' } } }] } } });
  await expect(getNightlyOpportunities({ offset: 0, limit: 50 })).rejects.toThrow('Archivio LOW');
});
