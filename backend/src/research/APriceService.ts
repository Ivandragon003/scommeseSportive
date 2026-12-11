import { randomUUID } from 'node:crypto';
import type { Transaction } from '@libsql/client';
import { researchJson } from './ResearchStore';
import { A_PRICE_AUTOMATIC_BRAND, A_PRICE_ITALIAN_BRANDS, A_PRICE_LABEL, A_PRICE_PROTOCOL_SHA256, A_PRICE_STAKE_BASIS_POINTS,
  aPriceClosingProbability, aPricePinnacleClosing, aPriceStakeCents, aPriceWon, selectAPriceProposal, type APriceProviderEvent,
  type APriceQuote, type APriceSelection } from './APriceStrategy';

type Executor = Pick<Transaction, 'execute'>;
export type APriceDatabase = { runResearchTransaction<T>(work: (tx: Transaction) => Promise<T>): Promise<T> };
type Row = Record<string, any>;

export class APriceActionError extends Error {
  constructor(message: string, public readonly status = 409) { super(message); }
}

const LEAGUE_CODES: Readonly<Record<string, string>> = { 'Serie A': 'I1', 'Premier League': 'E0', 'La Liga': 'SP1', Bundesliga: 'D1', 'Ligue 1': 'F1' };
const rows = async (tx: Executor, sql: string, args: any[] = []): Promise<Row[]> =>
  (await tx.execute({ sql, args })).rows.map((row) => ({ ...row }));
const tableExists = async (tx: Executor, name: string): Promise<boolean> =>
  (await rows(tx, "SELECT name FROM sqlite_master WHERE type='table' AND name=?", [name])).length === 1;
const schemaReady = (tx: Executor) => tableExists(tx, 'a_price_proposals');
const csvRows = (csv: string): Record<string, string>[] => {
  const lines = csv.replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean);
  const header = lines[0]?.split(',') ?? [];
  return lines.slice(1).map((line) => Object.fromEntries(line.split(',').map((value, i) => [header[i], value])));
};
const csvDay = (value: string): string => { const [d, m, y] = String(value).split('/'); return `${y?.length === 2 ? `20${y}` : y}-${m}-${d}`; };
const shiftDay = (day: string, delta: number): string => new Date(Date.parse(`${day}T00:00:00Z`) + delta * 864e5).toISOString().slice(0, 10);
const clv = (odds: number | null | undefined, probability: number | null | undefined): number | null =>
  odds && probability ? odds * probability - 1 : null;

/** A-prezzo: proposals from quotes already saved by the Nightly, 888 virtual bets in the A portfolio, manual records. */
export class APriceService {
  constructor(private readonly db: APriceDatabase, private readonly clock = () => new Date()) {}

  /** Evaluates the first saved capture of each upcoming match once; the automatic bet exists only when 888sport reaches the minimum. */
  async propose(): Promise<{ evaluated: number; proposed: number; automatic: number; skipped: Record<string, number> }> {
    return this.db.runResearchTransaction(async (tx) => {
      if (!await schemaReady(tx)) throw new Error('a_price_schema_required');
      const now = this.clock().toISOString();
      const inputs = await rows(tx, `SELECT i.id, i.captured_at, i.kickoff_at, i.snapshot_json, j.match_id
        FROM research_execution_inputs i JOIN research_execution_jobs j ON j.id=i.job_id
        WHERE julianday(i.kickoff_at) > julianday(?) AND julianday(i.captured_at) < julianday(i.kickoff_at)
          AND NOT EXISTS (SELECT 1 FROM a_price_proposals p WHERE p.match_id=j.match_id)
        ORDER BY j.match_id, i.captured_at, i.id`, [now]);
      const first = new Map<string, Row>();
      for (const input of inputs) if (!first.has(input.match_id)) first.set(input.match_id, input);
      const summary = { evaluated: first.size, proposed: 0, automatic: 0, skipped: {} as Record<string, number> };
      const skip = (reason: string) => { summary.skipped[reason] = (summary.skipped[reason] ?? 0) + 1; };
      for (const input of first.values()) {
        const snapshot = JSON.parse(String(input.snapshot_json));
        const decision = selectAPriceProposal(Array.isArray(snapshot.quotes) ? snapshot.quotes as APriceQuote[] : [], String(input.kickoff_at));
        if (decision.proposal === null) { skip('reason' in decision ? decision.reason : 'no_proposal'); continue; }
        const proposal = decision.proposal, id = `aprice:${randomUUID()}`;
        await tx.execute({ sql: `INSERT INTO a_price_proposals(id,protocol_sha256,match_id,input_id,market,selection,min_odds,
          pinnacle_probability,pinnacle_fair_odds,best_odds,best_bookmaker,best_origin,reached_by_json,captured_at,kickoff_at,evidence_json,created_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, args: [id, A_PRICE_PROTOCOL_SHA256, input.match_id, input.id, proposal.market,
          proposal.selection, proposal.minOdds, proposal.pinnacleProbability, proposal.pinnacleFairOdds, proposal.best?.odds ?? null,
          proposal.best?.bookmaker ?? null, proposal.best?.origin ?? null, JSON.stringify(proposal.reachedBy), proposal.capturedAt,
          input.kickoff_at, researchJson({ label: A_PRICE_LABEL, italianPrices: proposal.italianPrices, pinnacleSheet: proposal.pinnacleSheet,
            pricesAreForeignSites: true }), now] });
        summary.proposed++;
        if (proposal.automaticOdds === null) { skip(proposal.reachedBy.length ? 'reached_only_by_other_brands' : 'reached_by_no_api_brand'); continue; }
        if (await this.placeAutomatic(tx, id, input.match_id, proposal.selection, proposal.automaticOdds, now)) summary.automatic++;
        else skip('automatic_bet_portfolio_insufficient');
      }
      return summary;
    });
  }

  private async placeAutomatic(tx: Executor, proposalId: string, matchId: string, selection: string, odds: number, now: string): Promise<boolean> {
    const [portfolio] = await rows(tx, `SELECT COALESCE(SUM(available_delta_cents),0) AS available,
      COALESCE(SUM(available_delta_cents+committed_delta_cents),0) AS equity FROM research_ledger WHERE portfolio_id='shadow_A'`);
    const equity = Number(portfolio?.equity ?? 0), stake = aPriceStakeCents(equity);
    // The proposal stays recorded; without funds there is no automatic bet.
    if (equity <= 0 || stake > Number(portfolio?.available ?? 0)) return false;
    const betId = `aprice-bet:${proposalId.slice('aprice:'.length)}`;
    await tx.execute({ sql: `INSERT INTO a_price_bets(id,proposal_id,portfolio_id,bookmaker,match_id,selection,odds,stake_cents,base_equity_cents,placed_at)
      VALUES (?,?,'shadow_A',?,?,?,?,?,?,?)`, args: [betId, proposalId, A_PRICE_AUTOMATIC_BRAND, matchId, selection, odds, stake, equity, now] });
    await tx.execute({ sql: `INSERT INTO research_ledger(id,portfolio_id,bet_id,event,available_delta_cents,committed_delta_cents,created_at)
      VALUES (?,'shadow_A',NULL,'STAKE',?,?,?)`, args: [`stake:${betId}`, -stake, stake, now] });
    return true;
  }

  /** Settles automatic bets on the official score and releases the stake in the A portfolio ledger. */
  async settle(): Promise<{ checked: number; settled: number }> {
    return this.db.runResearchTransaction(async (tx) => {
      if (!await schemaReady(tx)) throw new Error('a_price_schema_required');
      const pending = await rows(tx, `SELECT b.id,b.selection,b.odds,b.stake_cents,b.match_id,m.home_goals,m.away_goals
        FROM a_price_bets b JOIN matches m ON m.match_id=b.match_id
        WHERE NOT EXISTS (SELECT 1 FROM a_price_settlements s WHERE s.bet_id=b.id)`);
      let settled = 0;
      const now = this.clock().toISOString();
      for (const bet of pending) {
        if (bet.home_goals === null || bet.away_goals === null
          || !Number.isSafeInteger(Number(bet.home_goals)) || !Number.isSafeInteger(Number(bet.away_goals))) continue;
        const won = aPriceWon(bet.selection as APriceSelection, Number(bet.home_goals), Number(bet.away_goals));
        const multiplier = won ? Number(bet.odds) : 0, returnCents = Math.round(Number(bet.stake_cents) * multiplier);
        await tx.execute({ sql: 'INSERT INTO a_price_settlements(bet_id,multiplier,return_cents,evidence_json,settled_at) VALUES (?,?,?,?,?)',
          args: [bet.id, multiplier, returnCents, researchJson({ matchId: bet.match_id, homeGoals: Number(bet.home_goals),
            awayGoals: Number(bet.away_goals), status: won ? 'WON' : 'LOST' }), now] });
        await tx.execute({ sql: `INSERT INTO research_ledger(id,portfolio_id,bet_id,event,available_delta_cents,committed_delta_cents,created_at)
          VALUES (?,'shadow_A',NULL,'SETTLE',?,?,?)`, args: [`settle:${bet.id}`, returnCents, -Number(bet.stake_cents), now] });
        settled++;
      }
      return { checked: pending.length, settled };
    });
  }

  /** Saves the closing probability once per proposal from the latest Nightly football-data CSV (Pinnacle, else average). */
  async recordClosings(): Promise<{ checked: number; recorded: number; sources: Record<string, number> }> {
    return this.db.runResearchTransaction(async (tx) => {
      if (!await schemaReady(tx) || !await tableExists(tx, 'nightly_csv_snapshots')) return { checked: 0, recorded: 0, sources: {} };
      const pending = await rows(tx, `SELECT p.id,p.selection,m.competition,m.date,m.fd_odds_json FROM a_price_proposals p
        JOIN matches m ON m.match_id=p.match_id
        WHERE m.home_goals IS NOT NULL AND m.away_goals IS NOT NULL AND m.fd_odds_json IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM a_price_closings c WHERE c.proposal_id=p.id)`);
      const sheets = new Map<string, { rows: Record<string, string>[]; acquiredAt: string } | null>();
      const summary = { checked: pending.length, recorded: 0, sources: {} as Record<string, number> };
      const now = this.clock().toISOString();
      for (const proposal of pending) {
        const code = LEAGUE_CODES[proposal.competition];
        if (!code) continue;
        if (!sheets.has(code)) {
          const [latest] = await rows(tx, 'SELECT csv,acquired_at FROM nightly_csv_snapshots WHERE code=? ORDER BY acquired_at DESC LIMIT 1', [code]);
          sheets.set(code, latest ? { rows: csvRows(String(latest.csv)), acquiredAt: String(latest.acquired_at) } : null);
        }
        const sheet = sheets.get(code);
        const closing = JSON.parse(String(proposal.fd_odds_json))?.closing;
        if (!sheet || !closing?.homeWin) continue;
        const day = String(proposal.date).slice(0, 10), days = [day, shiftDay(day, -1), shiftDay(day, 1)];
        const hits = sheet.rows.filter((row) => days.includes(csvDay(row.Date)) && Number(row.AvgCH) === closing.homeWin
          && Number(row.AvgCD) === closing.draw && Number(row.AvgCA) === closing.awayWin);
        if (hits.length !== 1) continue;
        const result = aPriceClosingProbability(hits[0], proposal.selection as APriceSelection);
        if (!result) continue;
        await tx.execute({ sql: 'INSERT INTO a_price_closings(proposal_id,source,probability,evidence_json,recorded_at) VALUES (?,?,?,?,?)',
          args: [proposal.id, result.source, result.probability, researchJson({ csvCode: code, csvAcquiredAt: sheet.acquiredAt,
            csvDate: hits[0].Date, closingOdds: result.odds }), now] });
        summary.recorded++;
        summary.sources[result.source] = (summary.sources[result.source] ?? 0) + 1;
      }
      return summary;
    });
  }

  /** Proposals still waiting for the Pinnacle closing, with the provider event id saved by the Nightly capture. */
  async pendingPinnacleClosings(fromIso: string, toIso: string): Promise<{ proposalId: string; matchId: string; competition: string;
    kickoffAt: string; eventId: string; selection: APriceSelection }[]> {
    return this.db.runResearchTransaction(async (tx) => {
      if (!await schemaReady(tx)) return [];
      const pending = await rows(tx, `SELECT p.id,p.match_id,p.selection,p.kickoff_at,m.competition,i.snapshot_json
        FROM a_price_proposals p JOIN matches m ON m.match_id=p.match_id JOIN research_execution_inputs i ON i.id=p.input_id
        WHERE julianday(p.kickoff_at)>julianday(?) AND julianday(p.kickoff_at)<=julianday(?)
          AND NOT EXISTS (SELECT 1 FROM a_price_pinnacle_closings c WHERE c.proposal_id=p.id)
        ORDER BY p.kickoff_at,p.id`, [fromIso, toIso]);
      return pending.flatMap((p) => {
        const eventId = JSON.parse(String(p.snapshot_json))?.metadata?.providerEventId;
        return typeof eventId === 'string' && eventId ? [{ proposalId: String(p.id), matchId: String(p.match_id),
          competition: String(p.competition), kickoffAt: String(p.kickoff_at), eventId, selection: p.selection as APriceSelection }] : [];
      });
    });
  }

  /** Saves the Pinnacle closing of one proposal from a provider event captured before kickoff. */
  async recordPinnacleClosing(proposalId: string, event: APriceProviderEvent): Promise<boolean> {
    return this.db.runResearchTransaction(async (tx) => {
      const [proposal] = await rows(tx, `SELECT p.id,p.selection,p.kickoff_at FROM a_price_proposals p
        WHERE p.id=? AND NOT EXISTS (SELECT 1 FROM a_price_pinnacle_closings c WHERE c.proposal_id=p.id)`, [proposalId]);
      const capturedAt = event.capturedAt ?? this.clock().toISOString();
      if (!proposal || Date.parse(capturedAt) >= Date.parse(String(proposal.kickoff_at))) return false;
      const closing = aPricePinnacleClosing(event, proposal.selection as APriceSelection);
      if (!closing) return false;
      await tx.execute({ sql: `INSERT INTO a_price_pinnacle_closings(proposal_id,probability,captured_at,kickoff_at,evidence_json,recorded_at)
        VALUES (?,?,?,?,?,?)`, args: [proposalId, closing.probability, capturedAt, proposal.kickoff_at,
        researchJson({ eventId: event.matchId, commenceTime: event.commenceTime, pinnacleSheet: closing.sheet }), this.clock().toISOString()] });
      return true;
    });
  }

  /** The user's real bet on any proposal: Italian bookmaker and odds taken. Not a portfolio movement. */
  async recordManual(proposalId: string, input: any): Promise<Row> {
    const itBookmaker = typeof input?.itBookmaker === 'string' ? input.itBookmaker.trim() : '';
    const oddsTaken = Number(input?.oddsTaken), stakeCents = Number(input?.stakeCents);
    if (!/^aprice:[0-9a-f-]{36}$/.test(String(proposalId))) throw new APriceActionError('Proposta non valida.', 400);
    if (!itBookmaker || itBookmaker.length > 80) throw new APriceActionError('Indica il bookmaker .it usato.', 400);
    if (!Number.isFinite(oddsTaken) || oddsTaken <= 1 || oddsTaken > 1000) throw new APriceActionError('Quota presa non valida.', 400);
    if (!Number.isSafeInteger(stakeCents) || stakeCents <= 0) throw new APriceActionError('Importo non valido.', 400);
    return this.db.runResearchTransaction(async (tx) => {
      if (!await schemaReady(tx)) throw new APriceActionError('A-prezzo non è ancora disponibile.', 503);
      const [proposal] = await rows(tx, 'SELECT id,match_id,selection,kickoff_at FROM a_price_proposals WHERE id=?', [proposalId]);
      if (!proposal) throw new APriceActionError('Proposta non trovata.', 404);
      const now = this.clock();
      const placedAt = input?.placedAt ? new Date(String(input.placedAt)) : now;
      if (!Number.isFinite(placedAt.getTime()) || placedAt.getTime() > now.getTime()
        || placedAt.getTime() >= Date.parse(String(proposal.kickoff_at))) {
        throw new APriceActionError('La giocata deve essere stata fatta prima del calcio d\'inizio.', 400);
      }
      const id = `aprice-manual:${randomUUID()}`;
      await tx.execute({ sql: `INSERT INTO a_price_manual_bets(id,proposal_id,match_id,selection,it_bookmaker,odds_taken,stake_cents,placed_at,recorded_at)
        VALUES (?,?,?,?,?,?,?,?,?)`, args: [id, proposal.id, proposal.match_id, proposal.selection, itBookmaker, oddsTaken, stakeCents,
        placedAt.toISOString(), now.toISOString()] });
      return { id, proposalId: proposal.id, itBookmaker, oddsTaken, stakeCents };
    });
  }

  /** Recent proposals with brands reaching the minimum, the 888 automatic bet, closing reference and manual records. */
  async list(limit = 200): Promise<Row[]> {
    return this.db.runResearchTransaction(async (tx) => {
      if (!await schemaReady(tx)) return [];
      const proposals = await rows(tx, `SELECT p.*,m.home_team_name,m.away_team_name,m.competition,m.home_goals,m.away_goals,
        b.id AS bet_id,b.odds AS bet_odds,b.stake_cents AS bet_stake_cents,s.return_cents AS bet_return_cents,
        c.probability AS closing_probability,c.source AS closing_source,
        pc.probability AS pinnacle_closing_probability,pc.captured_at AS pinnacle_closing_captured_at
        FROM a_price_proposals p LEFT JOIN matches m ON m.match_id=p.match_id
        LEFT JOIN a_price_bets b ON b.proposal_id=p.id LEFT JOIN a_price_settlements s ON s.bet_id=b.id
        LEFT JOIN a_price_closings c ON c.proposal_id=p.id
        LEFT JOIN a_price_pinnacle_closings pc ON pc.proposal_id=p.id
        ORDER BY p.kickoff_at DESC LIMIT ?`, [Math.max(1, Math.min(500, limit))]);
      const manual = await rows(tx, 'SELECT * FROM a_price_manual_bets ORDER BY recorded_at');
      return proposals.map((p) => {
        const evidence = JSON.parse(String(p.evidence_json));
        const reachedBy: string[] = JSON.parse(String(p.reached_by_json));
        const closing = p.closing_probability == null ? null : { probability: p.closing_probability, source: p.closing_source };
        const pinnacleClosing = p.pinnacle_closing_probability == null ? null
          : { probability: p.pinnacle_closing_probability, capturedAt: p.pinnacle_closing_captured_at };
        return { id: p.id, label: A_PRICE_LABEL, matchId: p.match_id, kickoffAt: p.kickoff_at,
          matchLabel: `${p.home_team_name ?? ''} – ${p.away_team_name ?? ''}`, competition: p.competition,
          selection: p.selection, market: p.market, minOdds: p.min_odds, pinnacleFairOdds: p.pinnacle_fair_odds,
          pinnacleProbability: p.pinnacle_probability, capturedAt: p.captured_at,
          reachedBy: reachedBy.map((name) => ({ bookmaker: name, odds: evidence.italianPrices?.[name]?.odds ?? null,
            origin: evidence.italianPrices?.[name]?.origin ?? A_PRICE_ITALIAN_BRANDS[name]?.origin ?? null })),
          best: p.best_odds == null ? null : { bookmaker: p.best_bookmaker, odds: p.best_odds, origin: p.best_origin },
          closing, pinnacleClosing, result: p.home_goals == null || p.away_goals == null ? null : { home: p.home_goals, away: p.away_goals },
          automaticBet: p.bet_id ? { id: p.bet_id, bookmaker: A_PRICE_AUTOMATIC_BRAND, odds: p.bet_odds, stakeCents: p.bet_stake_cents,
            returnCents: p.bet_return_cents ?? null, clvPinnacle: clv(p.bet_odds, pinnacleClosing?.probability),
            clvCsv: clv(p.bet_odds, closing?.probability) } : null,
          manualBets: manual.filter((m) => m.proposal_id === p.id).map((m) => ({ id: m.id, itBookmaker: m.it_bookmaker,
            oddsTaken: m.odds_taken, stakeCents: m.stake_cents, placedAt: m.placed_at, clvPinnacle: clv(m.odds_taken, pinnacleClosing?.probability),
            clvCsv: clv(m.odds_taken, closing?.probability) })) };
      });
    });
  }
}

export const A_PRICE_STAKE_PERCENT = A_PRICE_STAKE_BASIS_POINTS / 100;
export { A_PRICE_ITALIAN_BRANDS };
