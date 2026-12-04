import { BrowserRouter } from 'react-router-dom';
import { selectOption } from '../testSelect';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { LegacyBetsManager as BetsManager } from './BetsManager';
import * as api from '../utils/api';

jest.mock('../utils/api');

const mockedApi = api as jest.Mocked<typeof api>;
beforeEach(() => { window.history.replaceState(null, '', '/bets'); });
const renderBets = () => render(<BrowserRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}><BetsManager activeUser="user1" /></BrowserRouter>);

const budgetPayload = {
  total_budget: 1000,
  available_budget: 760,
  total_staked: 240,
  total_won: 330,
  total_lost: 110,
  roi: 9.2,
  win_rate: 57.1,
};

const betsPayload = [
  {
    bet_id: 'bet_pending',
    home_team_name: 'Inter',
    away_team_name: 'Milan',
    competition: 'Serie A',
    market_name: 'Totali Goal',
    selection: 'Over 2.5 Goal',
    odds: 2.1,
    stake: 20,
    our_probability: 0.57,
    profit: null,
    status: 'PENDING',
    placed_at: '2026-04-22T10:00:00.000Z',
    source: 'manual',
  },
  {
    bet_id: 'bet_won',
    home_team_name: 'Juventus',
    away_team_name: 'Roma',
    competition: 'Serie A',
    market_name: 'Draw No Bet - Casa',
    selection: 'dnb_home',
    odds: 1.9,
    stake: 15,
    our_probability: 0.57,
    profit: 13.5,
    status: 'WON',
    placed_at: '2026-04-21T18:00:00.000Z',
    source: 'automation',
  },
];

describe('BetsManager', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    mockedApi.getBudget.mockResolvedValue({ data: budgetPayload } as any);
    mockedApi.getBets.mockResolvedValue({ data: betsPayload } as any);
  });

  test('mostra giocate aperte e storico con stati leggibili', async () => {
    renderBets();

    expect((await screen.findAllByText('IN ATTESA')).length).toBeGreaterThan(0);
    expect(screen.getByText('VINTA')).toBeTruthy();
    expect(screen.getAllByText(/Inter.*Milan/i).length).toBeGreaterThan(0);
    expect(screen.getByText(/Juventus.*Roma/i)).toBeTruthy();
  });

  test('traduce i mercati legacy e non espone i codici tecnici', async () => {
    renderBets();

    fireEvent.click(await screen.findByRole('button', { name: /Apri dettaglio Juventus Roma/i }));
    expect((await screen.findAllByText(/Pareggio non conta \(DNB\)/i)).length).toBeGreaterThan(0);
    expect(screen.queryByText('Draw No Bet - Casa')).toBeNull();
    expect(screen.queryByText('dnb_home')).toBeNull();
  });

  test('applica i filtri istantaneamente senza ricaricare o oscurare la pagina', async () => {
    renderBets();

    await screen.findByRole('button', { name: 'Vinte' });
    expect(mockedApi.getBudget).toHaveBeenCalledTimes(1);
    expect(mockedApi.getBets).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Vinte' }));

    expect(await screen.findByText(/Juventus.*Roma/i)).toBeTruthy();
    expect(screen.queryByText(/Inter.*Milan/i)).toBeNull();
    expect(screen.queryByLabelText(/Caricamento giocate/i)).toBeNull();
    expect(mockedApi.getBets).toHaveBeenCalledTimes(1);
    expect(mockedApi.getBudget).toHaveBeenCalledTimes(1);
  });

  test('mantiene lo storico consultabile quando la vista iniziale mostra le giocate aperte', async () => {
    renderBets();

    expect((await screen.findByRole('button', { name: 'In attesa' })).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('region', { name: /Giocate in attesa/i })).toBeTruthy();
    expect(screen.getByRole('region', { name: /Storico giocate/i })).toBeTruthy();
    expect(screen.getByText(/Juventus.*Roma/i)).toBeTruthy();
  });

  test('offre le viste mobile aperte chiuse e tutte senza richieste aggiuntive', async () => {
    renderBets();

    fireEvent.click(await screen.findByRole('button', { name: 'Chiuse' }));

    expect(screen.queryByRole('region', { name: /Giocate aperte/i })).toBeNull();
    expect(screen.getByRole('region', { name: /Storico giocate/i })).toBeTruthy();
    expect(mockedApi.getBets).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: /^Tutte$/ }));
    expect(screen.getByRole('region', { name: /Giocate in attesa/i })).toBeTruthy();
  });

  test('filtra lo storico per esito e competizione', async () => {
    mockedApi.getBets.mockResolvedValue({
      data: [
        ...betsPayload,
        {
          ...betsPayload[1],
          bet_id: 'bet_lost_premier',
          home_team_name: 'Arsenal',
          away_team_name: 'Chelsea',
          competition: 'Premier League',
          status: 'LOST',
          profit: -15,
        },
      ],
    } as any);

    renderBets();

    selectOption(await screen.findByLabelText('Filtra storico per esito'), 'LOST');
    expect(screen.getByText(/Arsenal.*Chelsea/i)).toBeTruthy();
    expect(screen.queryByText(/Juventus.*Roma/i)).toBeNull();

    selectOption(screen.getByLabelText('Filtra storico per competizione'), 'Serie A');
    expect(screen.queryByText(/Arsenal.*Chelsea/i)).toBeNull();
  });

  test('i filtri di esito non si contraddicono cambiando vista', async () => {
    mockedApi.getBets.mockResolvedValue({ data: [...betsPayload,
      { ...betsPayload[1], bet_id: 'lost', home_team_name: 'Arsenal', away_team_name: 'Chelsea', status: 'LOST' },
    ] } as any);
    renderBets();
    fireEvent.click(await screen.findByRole('button', { name: 'Vinte' }));
    selectOption(screen.getByLabelText('Filtra storico per esito'), 'LOST');
    expect(screen.getByText(/Arsenal.*Chelsea/i)).toBeTruthy();
    expect(screen.queryByText(/Juventus.*Roma/i)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^Tutte$/ }));
    expect(screen.getByText(/Juventus.*Roma/i)).toBeTruthy();
    expect(screen.getByText(/Arsenal.*Chelsea/i)).toBeTruthy();
  });

  test('espande una giocata mostrando le informazioni operative del mockup', async () => {
    renderBets();

    fireEvent.click(await screen.findByRole('button', { name: /Apri dettaglio Inter Milan/i }));

    expect(screen.getByText('Quota alla giocata')).toBeTruthy();
    expect(screen.getByText('Probabilità registrata')).toBeTruthy();
    expect(screen.getByText('57%')).toBeTruthy();
    expect(screen.getByText('Giocata il')).toBeTruthy();
    expect(screen.queryByText('Fonte quota')).toBeNull();
  });

  test('filtra le giocate per un intervallo di date e permette di azzerarlo', async () => {
    renderBets();

    fireEvent.click(await screen.findByRole('button', { name: /Intervallo date/i }));
    fireEvent.change(screen.getByLabelText(/Data iniziale/i), { target: { value: '2026-04-22' } });
    fireEvent.change(screen.getByLabelText(/Data finale/i), { target: { value: '2026-04-22' } });
    fireEvent.click(screen.getByRole('button', { name: /Applica intervallo/i }));

    expect(screen.getAllByText(/Inter.*Milan/i).length).toBeGreaterThan(0);
    expect(screen.queryByText(/Juventus.*Roma/i)).toBeNull();
    expect(screen.getByRole('button', { name: /22\/04\/2026/i })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /22\/04\/2026/i }));
    fireEvent.click(screen.getByRole('button', { name: /Azzera intervallo/i }));

    expect(await screen.findByText(/Juventus.*Roma/i)).toBeTruthy();
  });
});


test('desktop closed view provides the same completed records without extra reads', async () => {
  jest.resetAllMocks();
  mockedApi.getBudget.mockResolvedValue({ data: budgetPayload } as any);
  mockedApi.getBets.mockResolvedValue({ data: betsPayload } as any);
  renderBets();
  fireEvent.click(await screen.findByRole('button', { name: 'Giocate chiuse' }));
  expect(screen.queryByRole('region', { name: 'Giocate aperte' })).toBeNull();
  expect(screen.getByText(/Juventus.*Roma/)).toBeTruthy();
  expect(mockedApi.getBets).toHaveBeenCalledTimes(1);
});

test('expanded records retain return, profit and outcome when compact rows hide columns', async () => {
  jest.resetAllMocks();
  mockedApi.getBudget.mockResolvedValue({ data: budgetPayload } as any);
  mockedApi.getBets.mockResolvedValue({ data: betsPayload } as any);
  renderBets();
  fireEvent.click(await screen.findByRole('button', { name: 'Apri dettaglio Juventus Roma' }));
  expect(screen.getByText('Ritorno liquidato')).toBeTruthy();
  expect(screen.getByText('Profitto / perdita')).toBeTruthy();
  const closedRow = screen.getAllByRole('article').find((row) => within(row).queryByRole('button', { name: 'Chiudi dettaglio Juventus Roma' }));
  expect(closedRow).toBeTruthy();
  expect(within(closedRow as HTMLElement).getAllByText('EUR 28.50')).toHaveLength(2);
  expect(within(closedRow as HTMLElement).getByText('EUR 13.50')).toBeTruthy();
  expect(within(closedRow as HTMLElement).getAllByText('VINTA')).toHaveLength(2);
  expect(screen.getAllByRole('article')).toHaveLength(2);
});


test('recorded classification filters stay selected and remove only nonmatching history rows', async () => {
  mockedApi.getBets.mockResolvedValueOnce({data:[{...betsPayload[1],classification:'HIGH'},{...betsPayload[1],bet_id:'low',classification:'LOW',home_team_name:'Low Home'}]} as any);
  renderBets();await screen.findByRole('button',{name:'Apri dettaglio Low Home Roma'});
  const high=screen.getByRole('button',{name:'High',exact:true});fireEvent.click(high);
  expect(high.getAttribute('aria-pressed')).toBe('true');expect(screen.queryByRole('button',{name:'Apri dettaglio Low Home Roma'})).toBeNull();
  fireEvent.click(screen.getByRole('button',{name:'Apri dettaglio Juventus Roma'}));
  expect(screen.getByText('57%')).toBeTruthy();expect(screen.queryByText('Fonte quota')).toBeNull();
});

test('Bets view follows browser back navigation and keeps a valid Router history index', async () => {
  mockedApi.getBudget.mockResolvedValue({ data: budgetPayload } as any);
  mockedApi.getBets.mockResolvedValue({ data: betsPayload } as any);
  renderBets();
  const open = await screen.findByRole('button', { name: 'Aperte' });
  expect(open.getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(screen.getByRole('button', { name: 'Tutte' }));
  expect(new URLSearchParams(window.location.search).get('betsView')).toBe('ALL');
  expect(window.history.state.idx).toBe(1);
  window.history.back();
  await screen.findByRole('button', { name: 'Aperte', pressed: true });
  expect(window.history.state.idx).toBe(0);
});
