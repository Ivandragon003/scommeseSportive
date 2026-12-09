import { createHash } from 'node:crypto';
import type { Client } from '@libsql/client';
import { reviewedSourceIdentityConsistent } from './ReviewedSourceIdentity';
import { CSV_FIELDS } from './FinalObservationCsv';
import {
  canonicalTeamName, createLibsqlFootballDataDb, FOOTBALL_DATA_LEAGUE_CODES,
  matchKey, parseFootballDataCsv, seasonToFootballDataCode, syncFootballData,
  type FootballDataDb, type FootballDataRow, type FootballDataSyncSummary, type LibsqlLike,
} from './FootballDataService';

const FIELDS = ['home_shots', 'away_shots', 'home_shots_on_target', 'away_shots_on_target',
  'home_fouls', 'away_fouls', 'home_corners', 'away_corners', 'home_yellow_cards', 'away_yellow_cards',
  'home_red_cards', 'away_red_cards', 'referee'] as const;
// Provenance from before and after the November 2026 move to the bare host.
const FOOTBALL_DATA_CSV_HOSTS = new Set(['football-data.co.uk', 'www.football-data.co.uk']);
const SHOT_FIELDS = new Set<string>(['home_shots', 'away_shots', 'home_shots_on_target', 'away_shots_on_target']);
const COUNT_COLUMNS = ['HS', 'AS', 'HST', 'AST', 'HF', 'AF', 'HC', 'AC', 'HY', 'AY', 'HR', 'AR'];

export type CapturedSupplementInput = {
  client: Client; csv: string; competition: string; seasonStart: number;
  acquiredAt: string; asOf: string; sourceUrl: string; sha256: string;
  excludedMatchIds?: readonly string[];
  nightlyCsvAttemptId?: number;
};
export type CapturedSupplementResult = {
  csvRows: number; eligibleRows: number; unmatchedRows: number; ambiguousRows: number; scoreMismatchRows: number;
  updatedMatchIds: string[]; updatedTeamIds: string[]; summary: FootballDataSyncSummary | null;
  shotFieldEvidence?: { receiptStatus: 'verified_local_receipt' | 'unverified_receipt' | 'storage_unavailable'; recordedFields: number };
};

function timestamp(value: string): number {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) return NaN;
  const time = Date.parse(value);
  const day = value.slice(0, 10);
  const calendar = new Date(`${day}T00:00:00Z`);
  return Number.isFinite(time) && Number.isFinite(calendar.getTime()) && calendar.toISOString().slice(0, 10) === day ? time : NaN;
}
function count(value: unknown): number | null {
  if ((typeof value !== 'number' && typeof value !== 'string') || (typeof value === 'string' && !value.trim())) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}
function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Import a previously captured CSV inside one explicit caller-visible transaction. */
export async function importCapturedSupplement(input: CapturedSupplementInput): Promise<CapturedSupplementResult> {
  if (input.excludedMatchIds !== undefined && (!Array.isArray(input.excludedMatchIds)
    || input.excludedMatchIds.some(id => typeof id !== 'string' || !id.trim()))) throw new Error('supplement_exclusions_invalid');
  const excluded = new Set(input.excludedMatchIds ?? []);
  const code = FOOTBALL_DATA_LEAGUE_CODES[input.competition];
  if (!code || !Number.isInteger(input.seasonStart) || input.seasonStart < 2000 || input.seasonStart > 9998) throw new Error('supplement_scope_invalid');
  if (typeof input.csv !== 'string' || !/^[a-f0-9]{64}$/.test(input.sha256 ?? '')
    || createHash('sha256').update(input.csv, 'utf8').digest('hex') !== input.sha256) throw new Error('supplement_hash_invalid');
  const acquired = timestamp(input.acquiredAt), asOf = timestamp(input.asOf);
  if (!Number.isFinite(acquired) || !Number.isFinite(asOf) || acquired > asOf) throw new Error('supplement_time_invalid');
  let url: URL;
  try { url = new URL(input.sourceUrl); } catch { throw new Error('supplement_source_invalid'); }
  const sourcePath = `/mmz4281/${seasonToFootballDataCode(input.seasonStart)}/${code}.csv`;
  if (url.protocol !== 'https:' || !FOOTBALL_DATA_CSV_HOSTS.has(url.hostname) || url.port || url.username || url.password
    || url.pathname !== sourcePath || url.search || url.hash) throw new Error('supplement_source_invalid');
  const lines = input.csv.split(/\r?\n/).filter((line) => line.trim());
  if (lines.length < 2 || lines.some((line) => line.includes('"'))) throw new Error('supplement_csv_invalid');
  const header = lines[0].replace(/^\uFEFF/, '').split(',');
  const required = ['Div', 'Date', 'HomeTeam', 'AwayTeam', 'FTHG', 'FTAG'];
  if (required.some((name) => header.filter((col) => col === name).length !== 1)
    || COUNT_COLUMNS.some((name) => header.filter((col) => col === name).length > 1)) throw new Error('supplement_header_invalid');
  const fields = lines.slice(1).map((line) => line.split(','));
  for (const cols of fields) {
    if (cols.length !== header.length || cols[header.indexOf('Div')]?.trim() !== code) throw new Error('supplement_scope_invalid');
    const rawDate = cols[header.indexOf('Date')]?.trim();
    const m = /^(\d{2})\/(\d{2})\/(\d{2}|\d{4})$/.exec(rawDate ?? '');
    if (!m) throw new Error('supplement_date_invalid');
    const year = Number(m[3].length === 2 ? `20${m[3]}` : m[3]);
    const iso = `${year}-${m[2]}-${m[1]}`;
    const date = new Date(`${iso}T00:00:00Z`);
    if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== iso
      || iso < `${input.seasonStart}-07-01` || iso >= `${input.seasonStart + 1}-07-01`
      || date.getTime() > acquired) throw new Error('supplement_date_invalid');
    if (count(cols[header.indexOf('FTHG')]) === null || count(cols[header.indexOf('FTAG')]) === null) throw new Error('supplement_score_invalid');
    for (const name of COUNT_COLUMNS) {
      const index = header.indexOf(name);
      if (index >= 0 && cols[index]?.trim() && count(cols[index]) === null) throw new Error('supplement_count_invalid');
    }
  }
  const parsed = parseFootballDataCsv(input.csv);
  if (parsed.length !== fields.length || parsed.some((row) => !canonicalTeamName(row.homeTeam) || !canonicalTeamName(row.awayTeam)
    || canonicalTeamName(row.homeTeam) === canonicalTeamName(row.awayTeam))) throw new Error('supplement_csv_invalid');

  const tx = await input.client.transaction('write');
  try {
    // Expose only execute: the existing adapter must not create nested batches.
    const executor: LibsqlLike = { execute: (statement) => tx.execute(statement as any) };
    const adapter = createLibsqlFootballDataDb(executor);
    let shotFieldEvidence: CapturedSupplementResult['shotFieldEvidence'];
    let receipt: { requestedAt: string; finishedAt: string } | null = null;
    if (input.nightlyCsvAttemptId !== undefined) {
      shotFieldEvidence = { receiptStatus: 'storage_unavailable', recordedFields: 0 };
      const schema = await tx.execute(`SELECT name FROM sqlite_master WHERE type='table' AND name IN
        ('nightly_csv_attempts','nightly_csv_snapshots','final_observation_sources','model_a_shot_field_observations')`);
      if (schema.rows.length === 4) shotFieldEvidence.receiptStatus = 'unverified_receipt';
      if (schema.rows.length === 4 && Number.isSafeInteger(input.nightlyCsvAttemptId) && input.nightlyCsvAttemptId > 0) {
        const found = (await tx.execute({ sql: `SELECT a.requested_at,a.finished_at,s.csv FROM nightly_csv_snapshots s
          JOIN nightly_csv_attempts a ON a.id=s.attempt_id WHERE a.id=? AND a.season=? AND s.code=?
            AND s.sha256=? AND s.acquired_at=? AND a.status IN ('success','partial') AND julianday(a.finished_at)<=julianday('now')`,
        args: [input.nightlyCsvAttemptId, input.seasonStart, code, input.sha256, input.acquiredAt] })).rows[0];
        const requestedAt = String(found?.requested_at ?? ''), finishedAt = String(found?.finished_at ?? '');
        const requested = timestamp(requestedAt), finished = timestamp(finishedAt);
        // Manually seeded receipts use the same time for acquisition, reservation and finish.
        if (found?.csv === input.csv && requested <= acquired && acquired <= finished && requested < finished && finished <= asOf) {
          receipt = { requestedAt, finishedAt };
          shotFieldEvidence.receiptStatus = 'verified_local_receipt';
        }
      }
    }
    const candidates = await adapter.getMatchesForCompetition(input.competition, [input.seasonStart]);
    const scores = await tx.execute({ sql: `SELECT match_id, home_goals, away_goals, source, source_match_id, date FROM matches
      WHERE competition = ? AND date >= ? AND date < ?`,
    args: [input.competition, `${input.seasonStart}-07-01`, `${input.seasonStart + 1}-07-01`] });
    const byId = new Map(scores.rows.map((row) => [String(row.match_id), row]));
    const index = new Map<string, typeof candidates>();
    const blockedKeys = new Set<string>();
    for (const match of candidates) {
      const key = matchKey(match.date, match.home_team_name ?? '', match.away_team_name ?? '');
      const identityConsistent = input.competition !== 'Ligue 1'
        || (reviewedSourceIdentityConsistent('FL1', input.seasonStart, match.home_team_id ?? undefined, [match.home_team_name])
          && reviewedSourceIdentityConsistent('FL1', input.seasonStart, match.away_team_id ?? undefined, [match.away_team_name]));
      if (excluded.has(match.match_id) || !identityConsistent) { blockedKeys.add(key); continue; }
      const row = byId.get(match.match_id);
      const providerId = count(row?.source_match_id);
      const allowedSource = row?.source === 'understat' || (row?.source === 'football_data_org'
        && providerId !== null && providerId > 0 && match.match_id === `football_data_org_${providerId}`);
      if (!row || !allowedSource || count(row.home_goals) === null || count(row.away_goals) === null
        || !Number.isFinite(Date.parse(String(row.date))) || Date.parse(String(row.date)) > acquired) continue;
      index.set(key, [...(index.get(key) ?? []), match]);
    }
    const sourceCounts = new Map<string, number>();
    for (const row of parsed) { const key = matchKey(row.date, row.homeTeam, row.awayTeam); sourceCounts.set(key, (sourceCounts.get(key) ?? 0) + 1); }
    let unmatchedRows = 0, ambiguousRows = 0, scoreMismatchRows = 0;
    const eligibleLines: string[] = [];
    const eligibleIds = new Set<string>();
    for (const [i, row] of parsed.entries()) {
      const key = matchKey(row.date, row.homeTeam, row.awayTeam), found = index.get(key) ?? [];
      if (blockedKeys.has(key)) { ambiguousRows++; continue; }
      if (!found.length) { unmatchedRows++; continue; }
      if (found.length !== 1 || sourceCounts.get(key)! > 1) { ambiguousRows++; continue; }
      const score = byId.get(found[0].match_id)!;
      if (count(score.home_goals) !== row.homeGoals || count(score.away_goals) !== row.awayGoals) { scoreMismatchRows++; continue; }
      eligibleLines.push(lines[i + 1]);
      eligibleIds.add(found[0].match_id);
    }
    const fieldReport = () => shotFieldEvidence ? { shotFieldEvidence } : {};
    const empty = (): CapturedSupplementResult => ({ csvRows: parsed.length, eligibleRows: 0, unmatchedRows, ambiguousRows, scoreMismatchRows,
      updatedMatchIds: [], updatedTeamIds: [], summary: null, ...fieldReport() });
    if (!eligibleLines.length) { await tx.commit(); return empty(); }
    let receiptContentStored = false;
    const wrapped: FootballDataDb = {
      getMatchesForCompetition: async (competition, years) =>
        (await adapter.getMatchesForCompetition(competition, years)).filter((match) => eligibleIds.has(match.match_id)),
      saveMarketOdds: async () => false,
      fillSupplementalStats: async (matchId: string, row: FootballDataRow) => {
        const before = (await tx.execute({ sql: `SELECT ${FIELDS.join(', ')}, raw_json FROM matches WHERE match_id = ?`, args: [matchId] })).rows[0];
        if (!before) throw new Error('supplement_match_missing');
        let raw: Record<string, unknown>;
        if (before.raw_json == null) raw = {};
        else {
          try { const parsedRaw = JSON.parse(String(before.raw_json)); if (!object(parsedRaw)) throw new Error('invalid'); raw = parsedRaw; }
          catch { throw new Error('supplement_raw_invalid'); }
        }
        const existing = raw.fieldProvenance;
        if (existing !== undefined && !object(existing)) throw new Error('supplement_provenance_invalid');
        const changed = await adapter.fillSupplementalStats(matchId, row);
        if (!changed) return false;
        const after = (await tx.execute({ sql: `SELECT ${FIELDS.join(', ')} FROM matches WHERE match_id = ?`, args: [matchId] })).rows[0];
        if (!after) throw new Error('supplement_match_missing');
        const provenance = existing as Record<string, unknown> | undefined;
        const additions: Array<{ field: string; evidence: string }> = [];
        for (const field of FIELDS) {
          const wasMissing = field === 'referee' ? !String(before[field] ?? '').trim() : before[field] == null;
          const isPresent = field === 'referee' ? !!String(after[field] ?? '').trim() : after[field] != null;
          if (!wasMissing || !isPresent) continue;
          if (provenance && Object.prototype.hasOwnProperty.call(provenance, field)) throw new Error('supplement_provenance_conflict');
          additions.push({ field, evidence: JSON.stringify({ source: 'football-data.co.uk', sourceUrl: input.sourceUrl,
            acquiredAt: input.acquiredAt, payloadSha256: input.sha256, version: 'football-data-supplement-v1' }) });
        }
        if (!additions.length) throw new Error('supplement_change_unverified');
        const duplicateRoots = await tx.execute({ sql: `SELECT COUNT(*) AS count FROM json_each(COALESCE(?, '{}')) WHERE key = 'fieldProvenance'`,
          args: [before.raw_json] });
        if (Number(duplicateRoots.rows[0]?.count ?? 0) > 1) throw new Error('supplement_provenance_invalid');
        const paths = additions.map(() => '?, json(?)').join(', ');
        const args = additions.flatMap(({ field, evidence }) => [`$.fieldProvenance.${field}`, evidence]);
        await tx.execute({ sql: `UPDATE matches SET raw_json = json_set(COALESCE(raw_json, '{}'), ${paths}) WHERE match_id = ?`,
          args: [...args, matchId] });
        const kickoffAt = String(byId.get(matchId)!.date);
        if (receipt && shotFieldEvidence && Date.parse(kickoffAt) < acquired) {
          const observedShots = additions.filter(({ field }) => SHOT_FIELDS.has(field)
            && after[field] === row[CSV_FIELDS[field]] && Number.isSafeInteger(after[field]) && Number(after[field]) >= 0);
          if (observedShots.length && !receiptContentStored) {
            await tx.execute({ sql: `INSERT INTO final_observation_sources(sha256,csv,source,acquired_at)
              VALUES(?,?,'football_data_csv',?) ON CONFLICT(sha256) DO NOTHING`, args: [input.sha256, input.csv, input.acquiredAt] });
            receiptContentStored = true;
          }
          for (const { field } of observedShots) {
            const written = await tx.execute({ sql: `INSERT INTO model_a_shot_field_observations
              (match_id,field,value,kickoff_at,source_sha256,code,season_start,attempt_id,requested_at,acquired_at,finished_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(match_id,field) DO NOTHING`,
            args: [matchId, field, Number(after[field]), kickoffAt, input.sha256, code, input.seasonStart,
              input.nightlyCsvAttemptId!, receipt.requestedAt, input.acquiredAt, receipt.finishedAt] });
            shotFieldEvidence.recordedFields += Number(written.rowsAffected ?? 0);
          }
        }
        return true;
      },
    };
    const filteredCsv = [lines[0], ...eligibleLines].join('\n');
    const summary = await syncFootballData(wrapped, { competitions: [input.competition], seasonStartYears: [input.seasonStart],
      now: new Date(asOf), fetcher: async (league, season) => {
        if (league !== code || season !== seasonToFootballDataCode(input.seasonStart)) throw new Error('supplement_scope_invalid');
        return filteredCsv;
      } });
    if (summary.errors.length || summary.pending || summary.matched !== eligibleLines.length || summary.oddsWritten !== 0) throw new Error('supplement_sync_failed');
    await tx.commit();
    return { csvRows: parsed.length, eligibleRows: eligibleLines.length, unmatchedRows, ambiguousRows, scoreMismatchRows,
      updatedMatchIds: summary.updatedMatchIds, updatedTeamIds: summary.updatedTeamIds, summary, ...fieldReport() };
  } catch (error) {
    await tx.rollback();
    throw error;
  }
}
