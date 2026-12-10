import { canonicalTeamName, FootballDataRow } from '../services/FootballDataService';
import { createClient, type InStatement } from '@libsql/client';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { automatedBetOpportunityKey } from '../services/AutomatedBetPlanningService';
import type { LowerDivisionHistoryBatch } from '../services/FootballDataService';
import type { VerifiedFinalMatchResult } from '../services/MatchResultsRefreshService';
import { ShortReadCache } from '../services/ShortReadCache';
import { isPlayerDataEnabled } from '../services/PlayerDataConfig';
import { ResearchStore } from '../research/ResearchStore';
import { ResearchRecommendationStore } from '../research/ResearchRecommendationStore';
import { ResearchMonitoringStore } from '../research/ResearchMonitoring';
import { ResearchExperimentStore } from '../research/ResearchExperimentStore';
import { ChallengerAdoptionStore } from '../research/ChallengerAdoption';
import { RuntimeOddsRequestStore } from '../services/odds-provider/RuntimeOddsRequestStore';
import type { SmartOddsRequestStore } from '../services/odds-provider/SmartOddsRequestStore';
import { assessFinalObservations } from '../services/FinalObservationLock';
import { CURRENT_ODDS_MAPPING, LEGACY_ODDS_MAPPING, UNATTRIBUTED_BULK_SOURCE, isMisattributedEurobetSource, quarantineLegacyShotTotals } from '../services/OddsSnapshotQuarantine';

type SqlArgs = Record<string, any> | any[];
const MATCH_UPSERT_CHUNK_SIZE = 100;
const GENERIC_WRITE_CHUNK_SIZE = 100;

export class MatchBatchCommitError extends Error {
  readonly committedCount: number;

  constructor(committedCount: number, cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(`Match batch failed after ${committedCount} committed row(s): ${detail}`);
    this.name = 'MatchBatchCommitError';
    this.committedCount = committedCount;
  }
}
// A NULL supplement never replaces stored data; identical imports need no UPDATE.
const MATCH_UPDATE_COLUMNS = [
  'home_team_id', 'away_team_id', 'home_team_name', 'away_team_name', 'date',
  'home_goals', 'away_goals', 'home_xg', 'away_xg',
  'home_shots', 'away_shots', 'home_shots_on_target', 'away_shots_on_target',
  'home_possession', 'away_possession', 'home_fouls', 'away_fouls',
  'home_yellow_cards', 'away_yellow_cards', 'home_red_cards', 'away_red_cards',
  'home_corners', 'away_corners', 'referee', 'competition', 'season',
  'source', 'source_match_id', 'raw_json',
];
const LOCKED_MATCH_FIELDS = [
  ['home_goals', 'homeGoals'], ['away_goals', 'awayGoals'],
  ['home_xg', 'homeXG'], ['away_xg', 'awayXG'],
  ['home_shots', 'homeShots'], ['away_shots', 'awayShots'],
  ['home_shots_on_target', 'homeShotsOT'], ['away_shots_on_target', 'awayShotsOT'],
  ['home_fouls', 'homeFouls'], ['away_fouls', 'awayFouls'],
  ['home_corners', 'homeCorners'], ['away_corners', 'awayCorners'],
  ['home_yellow_cards', 'homeYellow'], ['away_yellow_cards', 'awayYellow'],
  ['home_red_cards', 'homeRed'], ['away_red_cards', 'awayRed'], ['referee', 'referee'],
] as const;
const MATCH_CONFLICT_SQL = `INSERT INTO final_observation_conflicts(match_id, field, existing_value, attempted_value)
  ${LOCKED_MATCH_FIELDS.map(([column, parameter]) => `SELECT :matchId, '${column}', matches.${column}, :${parameter}
    FROM matches JOIN final_observations ON final_observations.match_id=matches.match_id
      AND final_observations.field='${column}'
    WHERE matches.match_id=:matchId AND :${parameter} IS NOT NULL AND :${parameter} IS NOT matches.${column}`).join(' UNION ALL ')}
  UNION ALL SELECT :matchId, 'date', matches.date, :date
    FROM matches JOIN match_kickoff_observations ON match_kickoff_observations.match_id=matches.match_id
    WHERE matches.match_id=:matchId AND :date IS NOT NULL AND :date IS NOT matches.date`;
const MATCH_UPSERT_SQL = `
      INSERT INTO matches (
        match_id, home_team_id, away_team_id, home_team_name, away_team_name,
        date, home_goals, away_goals, home_xg, away_xg,
        home_shots, away_shots, home_shots_on_target, away_shots_on_target,
        home_possession, away_possession, home_fouls, away_fouls,
        home_yellow_cards, away_yellow_cards, home_red_cards, away_red_cards,
        home_corners, away_corners,
        referee, competition, season, source, source_match_id, raw_json
      ) VALUES (
        :matchId, :homeTeamId, :awayTeamId, :homeTeamName, :awayTeamName,
        :date, :homeGoals, :awayGoals, :homeXG, :awayXG,
        :homeShots, :awayShots, :homeShotsOT, :awayShotsOT,
        :homePoss, :awayPoss, :homeFouls, :awayFouls,
        :homeYellow, :awayYellow, :homeRed, :awayRed,
        :homeCorners, :awayCorners,
        :referee, :competition, :season, :source, :sourceMatchId, :rawJson
      )
      ON CONFLICT(match_id) DO UPDATE SET
        ${MATCH_UPDATE_COLUMNS.map((column) => column === 'date'
    ? `date = CASE WHEN EXISTS (SELECT 1 FROM match_kickoff_observations WHERE match_id=matches.match_id) THEN matches.date ELSE COALESCE(excluded.date, matches.date) END`
    : LOCKED_MATCH_FIELDS.some(([field]) => field === column)
    ? `${column} = CASE WHEN EXISTS (SELECT 1 FROM final_observations WHERE match_id=matches.match_id AND field='${column}') THEN matches.${column} ELSE COALESCE(excluded.${column}, matches.${column}) END`
    : `${column} = COALESCE(excluded.${column}, matches.${column})`).join(',\n        ')}
      WHERE ${MATCH_UPDATE_COLUMNS.map((column) => `(excluded.${column} IS NOT NULL AND excluded.${column} IS NOT matches.${column})`).join('\n         OR ')}
    `;
// Listing endpoints never consume the potentially large raw provider payload. Keeping
// this projection explicit also makes accidental SELECT * regressions visible in review.
const MATCH_LIST_COLUMNS = [
  'match_id', 'home_team_id', 'away_team_id', 'home_team_name', 'away_team_name',
  'date', 'home_goals', 'away_goals', 'home_xg', 'away_xg',
  'home_shots', 'away_shots', 'home_shots_on_target', 'away_shots_on_target',
  'home_possession', 'away_possession', 'home_fouls', 'away_fouls',
  'home_yellow_cards', 'away_yellow_cards', 'home_red_cards', 'away_red_cards',
  'home_corners', 'away_corners', 'referee', 'competition', 'season',
  'source', 'source_match_id', 'created_at',
].join(', ');
type HistoricalOddsDetail = {
  odds: Record<string, number>;
  oddsSource: 'odds_api' | 'eurobet_scraper' | 'fallback' | 'synthetic' | 'unknown';
  snapshotSource: string | null;
  selectedBookmakerKey?: string | null;
  selectedBookmakerName?: string | null;
  capturedAt: string | null;
  closingOdds?: Record<string, number>;
  closingCapturedAt?: string | null;
  closingSource?: string | null;
  closingBookmakerKey?: string | null;
  closingBookmakerName?: string | null;
  closingRejectedReason?: 'missing_closing_odds' | 'non_eurobet_snapshot' | 'snapshot_after_kickoff_rejected' | null;
  usedFallbackBookmaker: boolean;
  usedSyntheticOdds: boolean;
};

/**
 * Prediction records are immutable evidence. The only allowed mutation is the
 * single settlement transition from pending to a final result.
 */
export const PREDICTION_IMMUTABILITY_STATEMENTS = [
  `CREATE TRIGGER IF NOT EXISTS predictions_immutable_update
   BEFORE UPDATE ON predictions
   BEGIN
     SELECT CASE WHEN NOT (
       OLD.result = 'pending'
       AND NEW.result IN ('win', 'loss', 'void')
       AND OLD.settled_at IS NULL
       AND NEW.settled_at IS NOT NULL
       AND NEW.prediction_id IS OLD.prediction_id
       AND NEW.match_id IS OLD.match_id
       AND NEW.market IS OLD.market
       AND NEW.selection IS OLD.selection
       AND NEW.raw_probability IS OLD.raw_probability
       AND NEW.calibrated_probability IS OLD.calibrated_probability
       AND NEW.model_version IS OLD.model_version
       AND NEW.source IS OLD.source
       AND NEW.odds_at_prediction IS OLD.odds_at_prediction
       AND NEW.implied_probability IS OLD.implied_probability
       AND NEW.novig_probability IS OLD.novig_probability
       AND NEW.has_complementary_odds IS OLD.has_complementary_odds
       AND NEW.ev IS OLD.ev
       AND NEW.ev_reason IS OLD.ev_reason
       AND NEW.kelly IS OLD.kelly
       AND NEW.confidence_computed IS OLD.confidence_computed
       AND NEW.snapshot_type IS OLD.snapshot_type
       AND NEW.sample_size_at_time IS OLD.sample_size_at_time
       AND NEW.created_at IS OLD.created_at
       AND NEW.is_promoted_to_bet IS OLD.is_promoted_to_bet
       AND NEW.supersedes_prediction_id IS OLD.supersedes_prediction_id
       AND NEW.has_full_market_logging IS OLD.has_full_market_logging
       AND NEW.has_immutability_enforced IS OLD.has_immutability_enforced
       AND NEW.has_generic_void_handling IS OLD.has_generic_void_handling
       AND NEW.has_configurable_thresholds IS OLD.has_configurable_thresholds
     ) THEN RAISE(ABORT, 'predictions are immutable; only pending to final result is allowed') END;
   END`,
  `CREATE TRIGGER IF NOT EXISTS predictions_immutable_delete
   BEFORE DELETE ON predictions
   BEGIN
     SELECT RAISE(ABORT, 'predictions are append-only; delete is not allowed');
   END`,
];

/** Report/backtest eligibility is fail-closed: NULL and every value other than 1 are rejected. */
export const isPredictionReportEligible = (row: Record<string, any> | null | undefined): boolean => {
  if (!row) return false;
  return [
    row.has_full_market_logging,
    row.has_immutability_enforced,
    row.has_generic_void_handling,
    row.has_configurable_thresholds,
  ].every((value) => Number(value) === 1);
};

export class DatabaseService {
  private db: ReturnType<typeof createClient>;
  public readonly research: ResearchStore;
  public readonly recommendations: ResearchRecommendationStore;
  public readonly researchMonitoring: ResearchMonitoringStore;
  public readonly researchExperiments: ResearchExperimentStore;
  public readonly challengerAdoption: ChallengerAdoptionStore;
  public readonly oddsRequests: SmartOddsRequestStore;
  private static optionalColumnsCheckPromise: Promise<void> | null = null;
  private initPromise: Promise<void>;
  private schedulerRunRetention: number;
  private teamAverageLoads = new Map<string, Promise<void>>();
  private dirtyTeamAverageLoads = new Set<string>();
  private teamHistoricalCoverageCache = new ShortReadCache<Awaited<ReturnType<DatabaseService['loadTeamHistoricalCoverageBatch']>>>();

  constructor(options?: { skipSchemaBootstrap?: boolean }) {
    const url = (process.env.TURSO_DATABASE_URL ?? '').trim();
    const authToken = (process.env.TURSO_AUTH_TOKEN ?? '').trim();

    if (!url) {
      throw new Error('Missing TURSO_DATABASE_URL. Set a Turso/libSQL URL before starting the backend.');
    }
    if (!authToken) {
      throw new Error('Missing TURSO_AUTH_TOKEN. Set a fresh Turso auth token before starting the backend.');
    }

    this.db = createClient({ url, authToken });
    this.schedulerRunRetention = Math.max(
      10,
      Math.min(Number(process.env.SCHEDULER_RUN_RETENTION ?? 100) || 100, 1000)
    );
    this.initPromise = options?.skipSchemaBootstrap
      ? this.execute('PRAGMA foreign_keys = ON', undefined, true).then(() => undefined)
      : this.initialize();
    this.research = new ResearchStore(this.db, () => this.initPromise);
    this.recommendations = new ResearchRecommendationStore(this.db, () => this.initPromise, { research: this.research });
    this.researchMonitoring = new ResearchMonitoringStore(this.db, () => this.initPromise);
    this.researchExperiments = new ResearchExperimentStore(this.db, () => this.initPromise);
    this.challengerAdoption = new ChallengerAdoptionStore(this.db, () => this.initPromise);
    this.oddsRequests = new RuntimeOddsRequestStore(this.db, () => this.initPromise);
  }

  private normalizeValue(value: unknown): unknown {
    if (typeof value === 'bigint') return Number(value);
    return value;
  }

  private normalizeRow(row: Record<string, unknown> | null | undefined): any {
    if (!row) return null;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(row)) out[k] = this.normalizeValue(v);
    return out;
  }

  private normalizeRows(rows: Array<Record<string, unknown>>): any[] {
    return rows.map((row) => this.normalizeRow(row));
  }

  private async execute(sql: string, args?: SqlArgs, skipInit = false): Promise<any> {
    if (!skipInit) await this.initPromise;
    if (args === undefined) return this.db.execute(sql);
    return this.db.execute({ sql, args });
  }

  private async executeBatch(statements: string[], skipInit = false): Promise<void> {
    if (!skipInit) await this.initPromise;
    const clientWithBatch = this.db as ReturnType<typeof createClient> & {
      batch?: (stmts: string[]) => Promise<unknown>;
    };

    if (typeof clientWithBatch.batch === 'function') {
      try {
        await clientWithBatch.batch(statements);
        return;
      } catch {
        // Fallback to sequential execution when batch is unsupported or fails.
      }
    }

    for (const statement of statements) {
      await this.execute(statement, undefined, true);
    }
  }

  private async run(sql: string, args?: SqlArgs): Promise<void> {
    await this.execute(sql, args);
  }

  /** Optional research sink; schema is provisioned separately, never on startup. */
  async appendModelAProspectiveForecast(record: { id: string; matchId: string; forecastAt: string; kickoffAt: string; payload: string; durable?: boolean }): Promise<void> {
    const result = await this.execute(`INSERT OR IGNORE INTO model_a_prospective_forecasts(id, match_id, forecast_at, kickoff_at, payload_json)
      SELECT ?, ?, ?, ?, ? WHERE ?=1 OR julianday('now') < julianday(?)`,
    [record.id, record.matchId, record.forecastAt, record.kickoffAt, record.payload, record.durable ? 1 : 0, record.kickoffAt]);
    if (result.rowsAffected !== 1) {
      const existing = await this.get('SELECT match_id, forecast_at, kickoff_at, payload_json FROM model_a_prospective_forecasts WHERE id=?', [record.id]);
      if (!existing || existing.match_id !== record.matchId || existing.forecast_at !== record.forecastAt
        || existing.kickoff_at !== record.kickoffAt || existing.payload_json !== record.payload) {
        throw new Error('forecast not inserted: kickoff passed or conflicting identifier');
      }
    }
  }

  /** Explicit research result association; not called by sync or schema bootstrap. */
  async appendModelAProspectiveResult(event: { evidenceId: string; matchId: string; source: string; kickoffAt: string;
    observedAt: string; recordedAt: string; homeGoals: number; awayGoals: number; evidence: string }): Promise<boolean> {
    const result = await this.execute(`INSERT OR IGNORE INTO model_a_prospective_results
      (evidence_id,match_id,source,kickoff_at,observed_at,recorded_at,home_goals,away_goals,evidence_json)
      VALUES (?,?,?,?,?,?,?,?,?)`, [event.evidenceId, event.matchId, event.source, event.kickoffAt,
      event.observedAt, event.recordedAt, event.homeGoals, event.awayGoals, event.evidence]);
    if (result.rowsAffected === 1) return true;
    const existing = await this.get('SELECT * FROM model_a_prospective_results WHERE evidence_id=?', [event.evidenceId]);
    // recorded_at belongs to the first successful delivery and is intentionally
    // not part of the immutable observation's identity.
    if (!existing || existing.match_id !== event.matchId || existing.source !== event.source
      || existing.kickoff_at !== event.kickoffAt || existing.observed_at !== event.observedAt
      || existing.home_goals !== event.homeGoals || existing.away_goals !== event.awayGoals
      || existing.evidence_json !== event.evidence) throw new Error('conflicting prospective result identifier');
    return false;
  }

  /** Keyset page of forecasts whose persisted fixture identity still matches. */
  async getModelAProspectiveResultCandidates(options: { afterMatchId?: string; limit?: number } = {}): Promise<any[]> {
    const limit = Number.isSafeInteger(options.limit) ? Math.max(1, Math.min(200, options.limit!)) : 200;
    return this.all(`SELECT m.*, ht.source_team_id AS home_source_team_id, at.source_team_id AS away_source_team_id
      FROM matches m LEFT JOIN teams ht ON ht.team_id=m.home_team_id LEFT JOIN teams at ON at.team_id=m.away_team_id
      WHERE m.match_id>? AND m.source='understat' AND m.home_goals IS NOT NULL AND m.away_goals IS NOT NULL
      AND EXISTS (SELECT 1 FROM model_a_prospective_forecasts f WHERE f.match_id=m.match_id
        AND julianday(f.kickoff_at)=julianday(m.date) AND json_extract(f.payload_json,'$.homeTeamId')=m.home_team_id
        AND json_extract(f.payload_json,'$.awayTeamId')=m.away_team_id
        AND json_extract(f.payload_json,'$.competition')=m.competition AND json_extract(f.payload_json,'$.season')=m.season)
      ORDER BY m.match_id LIMIT ?`, [options.afterMatchId ?? '', limit]);
  }

  private async all(sql: string, args?: SqlArgs): Promise<any[]> {
    const result = await this.execute(sql, args);
    return this.normalizeRows((result.rows ?? []) as Array<Record<string, unknown>>);
  }

  private async get(sql: string, args?: SqlArgs): Promise<any | null> {
    const rows = await this.all(sql, args);
    return rows.length > 0 ? rows[0] : null;
  }

  private async initialize(): Promise<void> {
    await this.execute('PRAGMA foreign_keys = ON', undefined, true);
    await this.initSchema();
    // `007_automated_bet_decisions.sql` is additive only for a missing table.
    // A deployed legacy table may already exist while that migration is marked
    // applied, or may need its columns before the migration's backfill runs.
    // Make that narrow compatibility boundary safe before migrations, then run
    // the complete post-migration pass below.
    await this.ensureAutomatedBetDecisionCompatibility();
    // Base tables and the 007 compatibility boundary now exist before additive
    // versioned migrations run (Turso rejects ALTER TABLE on a missing table).
    await this.runVersionedMigrations();
    await this.ensureOptionalColumnsOnce();
    await this.ensureAutomatedBetDecisionCompatibility();
    await this.ensureBudgetSessionBackfill();
    await this.ensureDependentSchemaObjects();
  }

  private async ensureBudgetSessionBackfill(): Promise<void> {
    const pendingResult = await this.execute(
      `SELECT
         EXISTS(SELECT 1 FROM budgets WHERE active_session_id IS NULL OR trim(active_session_id) = '' LIMIT 1) AS budgets_missing,
         EXISTS(SELECT 1 FROM bets WHERE budget_session_id IS NULL OR trim(budget_session_id) = '' LIMIT 1) AS bets_missing`,
      undefined,
      true,
    );
    const pending = this.normalizeRow((pendingResult.rows ?? [])[0] as Record<string, unknown> | undefined);
    if (Number(pending?.budgets_missing ?? 0) === 0 && Number(pending?.bets_missing ?? 0) === 0) return;
    await this.execute(
      `INSERT OR IGNORE INTO budget_sessions (session_id, user_id, initial_budget, status, started_at)
       SELECT 'legacy-' || user_id, user_id, total_budget, 'active', COALESCE(created_at, datetime('now'))
       FROM budgets`,
      undefined,
      true,
    );
    await this.execute(
      `UPDATE budgets SET active_session_id = 'legacy-' || user_id
       WHERE active_session_id IS NULL OR trim(active_session_id) = ''`,
      undefined,
      true,
    );
    await this.execute(
      `UPDATE bets SET budget_session_id = 'legacy-' || user_id
       WHERE budget_session_id IS NULL OR trim(budget_session_id) = ''`,
      undefined,
      true,
    );
    await this.execute(
      `CREATE INDEX IF NOT EXISTS idx_bets_budget_session
       ON bets(user_id, budget_session_id, placed_at)`,
      undefined,
      true,
    );
  }

  private async runVersionedMigrations(): Promise<void> {
    await this.execute(
      `CREATE TABLE IF NOT EXISTS schema_migrations (
        version TEXT PRIMARY KEY,
        applied_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`,
      undefined,
      true,
    );

    const migrationsDirectory = join(__dirname, '../../migrations');
    const migrations = readdirSync(migrationsDirectory)
      .filter((file) => /^\d+_.+\.sql$/i.test(file))
      .sort();

    const appliedRows = await this.execute('SELECT version FROM schema_migrations', undefined, true);
    const appliedVersions = new Set(
      (appliedRows.rows ?? []).map((row: any) => String(row.version ?? '')),
    );

    for (const filename of migrations) {
      if (appliedVersions.has(filename)) continue;

      const sql = readFileSync(join(migrationsDirectory, filename), 'utf8').trim();
      if (!sql) continue;
      // Turso/libSQL accepts one statement per execute call. Keep migrations
      // as readable SQL files, but execute their statements individually.
      for (const statement of this.splitMigrationStatements(sql)) {
        const executable = statement.replace(/(^|\r?\n)\s*--[^\r\n]*/g, '$1').trim();
        if (!executable) continue;
        try {
          if (await this.recommendationColumnAlreadyApplied(filename, executable)) continue;
          await this.execute(executable, undefined, true);
        } catch (error) {
          const diagnostic = executable.slice(0, 240);
          const migrationError = new Error(`Migration ${filename} failed at: ${diagnostic}`);
          (migrationError as any).cause = error;
          throw migrationError;
        }
      }
      await this.execute(
        'INSERT INTO schema_migrations (version) VALUES (?)',
        [filename],
        true,
      );
      appliedVersions.add(filename);
    }
  }

  private async recommendationColumnAlreadyApplied(filename: string, statement: string): Promise<boolean> {
    if (filename === '027_deterministic_bet_model.sql' && /^ALTER\s+TABLE\s+bets\s+ADD\s+COLUMN\s+model_family\b/i.test(statement)) {
      const columns = await this.execute('PRAGMA table_info(bets)', undefined, true);
      const column = columns.rows.find((row: any) => row.name === 'model_family');
      if (!column) return false;
      if (String(column.type).toUpperCase() !== 'TEXT' || Number(column.notnull) !== 1 || column.dflt_value !== "'A'") {
        throw new Error('Existing model_family does not match migration 027');
      }
      return true;
    }
    if (filename !== '023_research_recommendation_execution.sql'
      || !/^ALTER\s+TABLE\s+research_bets\s+ADD\s+COLUMN\s+execution_decision_id\s+TEXT\b/i.test(statement)) return false;
    const columns = await this.execute('PRAGMA table_info(research_bets)', undefined, true);
    const column = columns.rows.find((row: any) => row.name === 'execution_decision_id');
    if (!column) return false;
    const foreignKeys = await this.execute('PRAGMA foreign_key_list(research_bets)', undefined, true);
    const reference = foreignKeys.rows.filter((row: any) => row.from === 'execution_decision_id');
    if (String(column.type).toUpperCase() !== 'TEXT' || Number(column.notnull) !== 0
      || column.dflt_value !== null || Number(column.pk) !== 0 || reference.length !== 1
      || reference[0].table !== 'research_execution_decisions' || reference[0].to !== 'id') {
      throw new Error('Existing execution_decision_id does not match migration 023');
    }
    return true;
  }

  private splitMigrationStatements(sql: string): string[] {
    const statements: string[] = [];
    let start = 0;
    let quote: "'" | '"' | '`' | ']' | null = null;
    let lineComment = false;
    let blockComment = false;
    let hasCode = false;
    let prefix: string[] = [];
    let trigger = false;
    let triggerBody = false;
    let triggerCommandStart = false;
    let caseDepth = 0;

    for (let index = 0; index < sql.length; index += 1) {
      const character = sql[index];
      if (lineComment) {
        if (character === '\n' || character === '\r') lineComment = false;
        continue;
      }
      if (blockComment) {
        if (character === '*' && sql[index + 1] === '/') {
          blockComment = false;
          index += 1;
        }
        continue;
      }
      if (quote) {
        if (character === quote) {
          if (quote !== ']' && sql[index + 1] === quote) {
            index += 1;
          } else {
            quote = null;
          }
        }
        continue;
      }
      if (character === '-' && sql[index + 1] === '-') {
        lineComment = true;
        index += 1;
      } else if (character === '/' && sql[index + 1] === '*') {
        blockComment = true;
        index += 1;
      } else if (character === "'" || character === '"' || character === '`' || character === '[') {
        quote = character === '[' ? ']' : character;
        hasCode = true;
        if (triggerBody) triggerCommandStart = false;
      } else if (/[A-Za-z_]/.test(character)) {
        const tokenStart = index;
        while (index + 1 < sql.length && /[A-Za-z0-9_$]/.test(sql[index + 1])) index += 1;
        const token = sql.slice(tokenStart, index + 1).toUpperCase();
        hasCode = true;
        if (prefix.length < 3) prefix.push(token);
        trigger = trigger || (prefix[0] === 'CREATE'
          && (prefix[1] === 'TRIGGER'
            || ((prefix[1] === 'TEMP' || prefix[1] === 'TEMPORARY') && prefix[2] === 'TRIGGER')));
        if (trigger) {
          if (token === 'CASE') caseDepth += 1;
          else if (token === 'END' && caseDepth > 0) caseDepth -= 1;
          else if (token === 'BEGIN' && !triggerBody) {
            triggerBody = true;
            triggerCommandStart = true;
            continue;
          } else if (token === 'END' && triggerCommandStart) triggerBody = false;
          if (triggerBody) triggerCommandStart = false;
        }
      } else if (character === ';') {
        // Trigger commands have their own terminators. Only END; closes the
        // trigger, and CASE ... END must not be mistaken for that outer END.
        if (triggerBody) {
          triggerCommandStart = true;
          continue;
        }
        const statement = sql.slice(start, index).trim();
        if (hasCode) statements.push(statement);
        start = index + 1;
        hasCode = false;
        prefix = [];
        trigger = false;
        triggerCommandStart = false;
        caseDepth = 0;
      } else if (!/\s/.test(character)) {
        hasCode = true;
        if (triggerBody) triggerCommandStart = false;
      }
    }

    if (quote || blockComment || triggerBody || caseDepth > 0) {
      throw new Error('Unterminated SQL quote, comment or trigger in migration');
    }
    const tail = sql.slice(start).trim();
    if (hasCode) statements.push(tail);
    return statements;
  }

  private parseJsonObject(value: unknown): Record<string, any> {
    if (typeof value !== 'string' || value.trim().length === 0) return {};
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  private async initSchema(): Promise<void> {
    const statements = [
      `CREATE TABLE IF NOT EXISTS matches (
        match_id TEXT PRIMARY KEY,
        home_team_id TEXT NOT NULL,
        away_team_id TEXT NOT NULL,
        home_team_name TEXT,
        away_team_name TEXT,
        date TEXT NOT NULL,
        home_goals INTEGER,
        away_goals INTEGER,
        home_xg REAL,
        away_xg REAL,
        home_shots INTEGER,
        away_shots INTEGER,
        home_shots_on_target INTEGER,
        away_shots_on_target INTEGER,
        home_possession REAL,
        away_possession REAL,
        home_fouls INTEGER,
        away_fouls INTEGER,
        home_yellow_cards INTEGER,
        away_yellow_cards INTEGER,
        home_red_cards INTEGER,
        away_red_cards INTEGER,
        home_corners INTEGER,
        away_corners INTEGER,
        referee TEXT,
        competition TEXT,
        season TEXT,
        source TEXT DEFAULT 'manual',
        source_match_id INTEGER,
        raw_json TEXT,
        created_at TEXT DEFAULT (datetime('now'))
      )`,
      `CREATE TABLE IF NOT EXISTS teams (
        team_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        short_name TEXT,
        country TEXT,
        competition TEXT,
        attack_strength REAL DEFAULT 0.0,
        defence_strength REAL DEFAULT 0.0,
        avg_home_shots REAL DEFAULT 12.1,
        avg_away_shots REAL DEFAULT 10.4,
        avg_home_shots_ot REAL DEFAULT 4.8,
        avg_away_shots_ot REAL DEFAULT 3.9,
        avg_home_xg REAL,
        avg_away_xg REAL,
        avg_yellow_cards REAL DEFAULT 1.9,
        avg_red_cards REAL DEFAULT 0.11,
        avg_fouls REAL DEFAULT 11.2,
        avg_home_corners REAL DEFAULT 5.5,
        avg_away_corners REAL DEFAULT 4.5,
        shots_suppression REAL DEFAULT 1.0,
        source_team_id INTEGER,
        team_stats_json TEXT,
        last_updated TEXT DEFAULT (datetime('now'))
      )`,
      `CREATE TABLE IF NOT EXISTS players (
        player_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        team_id TEXT NOT NULL REFERENCES teams(team_id),
        position_code TEXT NOT NULL DEFAULT 'MF',
        avg_shots_per_game REAL DEFAULT 0.0,
        avg_shots_on_target_per_game REAL DEFAULT 0.0,
        avg_xg_per_game REAL DEFAULT 0.0,
        avg_xgot_per_game REAL DEFAULT 0.0,
        total_goals INTEGER DEFAULT 0,
        total_shots INTEGER DEFAULT 0,
        total_shots_on_target INTEGER DEFAULT 0,
        minutes_total INTEGER DEFAULT 0,
        avg_minutes REAL DEFAULT 0.0,
        shots_per90 REAL DEFAULT 0.0,
        shots_on_target_per90 REAL DEFAULT 0.0,
        xg_per90 REAL DEFAULT 0.0,
        shot_on_target_pct REAL DEFAULT 0.0,
        goal_conversion REAL DEFAULT 0.0,
        yellow_cards_total INTEGER DEFAULT 0,
        red_cards_total INTEGER DEFAULT 0,
        cards_per90 REAL DEFAULT 0.0,
        shot_share_of_team REAL DEFAULT 0.0,
        games_played INTEGER DEFAULT 0,
        is_available INTEGER DEFAULT 1,
        source_player_id INTEGER,
        stats_json TEXT,
        last_updated TEXT DEFAULT (datetime('now'))
      )`,
      `CREATE TABLE IF NOT EXISTS referees (
        referee_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        avg_fouls_per_game REAL DEFAULT 22.4,
        avg_yellow_cards_per_game REAL DEFAULT 3.8,
        avg_red_cards_per_game REAL DEFAULT 0.22,
        total_games INTEGER DEFAULT 0,
        dispersion_yellow REAL DEFAULT 12.4,
        last_updated TEXT DEFAULT (datetime('now'))
      )`,
      `CREATE TABLE IF NOT EXISTS model_params (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        competition TEXT NOT NULL,
        season TEXT NOT NULL,
        params_json TEXT NOT NULL,
        fitted_at TEXT DEFAULT (datetime('now')),
        training_matches INTEGER,
        log_likelihood REAL
      )`,
      `CREATE TABLE IF NOT EXISTS users (
        user_id TEXT PRIMARY KEY,
        username TEXT NOT NULL UNIQUE,
        created_at TEXT DEFAULT (datetime('now'))
      )`,
      `CREATE TABLE IF NOT EXISTS admin_sessions (
        session_hash TEXT PRIMARY KEY,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`,
      `CREATE TABLE IF NOT EXISTS budgets (
        user_id TEXT PRIMARY KEY REFERENCES users(user_id),
        total_budget REAL NOT NULL DEFAULT 0,
        available_budget REAL NOT NULL DEFAULT 0,
        total_bets INTEGER DEFAULT 0,
        total_staked REAL DEFAULT 0,
        total_won REAL DEFAULT 0,
        total_lost REAL DEFAULT 0,
        roi REAL DEFAULT 0,
        win_rate REAL DEFAULT 0,
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now'))
      )`,
      `CREATE TABLE IF NOT EXISTS bets (
        bet_id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(user_id),
        match_id TEXT NOT NULL,
        home_team_name TEXT,
        away_team_name TEXT,
        competition TEXT,
        match_date TEXT,
        market_name TEXT NOT NULL,
        selection TEXT NOT NULL,
        odds REAL NOT NULL,
        stake REAL NOT NULL,
        our_probability REAL NOT NULL,
        expected_value REAL NOT NULL,
        status TEXT DEFAULT 'PENDING',
        return_amount REAL,
        profit REAL,
        placed_at TEXT NOT NULL,
        settled_at TEXT,
        notes TEXT
      )`,
      `CREATE TABLE IF NOT EXISTS backtest_results (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        competition TEXT,
        season_range TEXT,
        result_json TEXT NOT NULL,
        run_at TEXT DEFAULT (datetime('now'))
      )`,
      `CREATE TABLE IF NOT EXISTS odds_snapshots (
        snapshot_id TEXT PRIMARY KEY,
        match_id TEXT,
        odds_provider_match_id TEXT,
        competition TEXT,
        home_team_name TEXT NOT NULL,
        away_team_name TEXT NOT NULL,
        commence_time TEXT,
        source TEXT NOT NULL,
        selected_odds_json TEXT,
        live_selected_odds_json TEXT,
        eurobet_odds_json TEXT,
        estimated_odds_json TEXT,
        fallback_odds_json TEXT,
        all_bookmaker_odds_json TEXT,
        selected_bookmaker_key TEXT,
        selected_bookmaker_name TEXT,
        markets_requested_json TEXT,
        used_fallback_bookmaker INTEGER DEFAULT 0,
        used_synthetic_odds INTEGER DEFAULT 0,
        confidence_score REAL,
        captured_at TEXT DEFAULT (datetime('now'))
      )`,
      `CREATE TABLE IF NOT EXISTS predictions (
        prediction_id TEXT PRIMARY KEY,
        match_id TEXT NOT NULL,
        market TEXT NOT NULL,
        selection TEXT NOT NULL,
        raw_probability REAL NOT NULL,
        calibrated_probability REAL,
        model_version TEXT,
        source TEXT,
        odds_at_prediction REAL,
        implied_probability REAL,
        novig_probability REAL,
        has_complementary_odds INTEGER NOT NULL DEFAULT 0,
        ev REAL,
        ev_reason TEXT,
        kelly REAL,
        confidence_computed TEXT,
        snapshot_type TEXT NOT NULL DEFAULT 'update',
        sample_size_at_time INTEGER,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        is_promoted_to_bet INTEGER NOT NULL DEFAULT 0,
        result TEXT NOT NULL DEFAULT 'pending',
        settled_at TEXT,
        supersedes_prediction_id TEXT,
        has_full_market_logging INTEGER NOT NULL DEFAULT 0,
        has_immutability_enforced INTEGER NOT NULL DEFAULT 0,
        has_generic_void_handling INTEGER NOT NULL DEFAULT 0,
        has_configurable_thresholds INTEGER NOT NULL DEFAULT 0
      )`,
      `CREATE TABLE IF NOT EXISTS automated_bet_decisions (
        decision_id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        match_id TEXT NOT NULL,
        market_name TEXT NOT NULL,
        selection TEXT NOT NULL,
        opportunity_key TEXT NOT NULL,
        confidence TEXT,
        bookmaker_odds REAL,
        bookmaker_name TEXT,
        theoretical_stake_percent REAL,
        theoretical_stake_amount REAL,
        ranking_position INTEGER NOT NULL,
        operational_slot INTEGER CHECK (operational_slot IS NULL OR operational_slot BETWEEN 1 AND 3),
        decision_status TEXT NOT NULL CHECK (decision_status IN ('reserved', 'placed', 'dry_run', 'saved_only')),
        exclusion_reason TEXT,
        bet_id TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`,
      `CREATE TABLE IF NOT EXISTS learning_reviews (
        match_id TEXT PRIMARY KEY,
        competition TEXT,
        review_type TEXT NOT NULL,
        review_json TEXT NOT NULL,
        saved_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now'))
      )`,
      `CREATE TABLE IF NOT EXISTS scheduler_runs (
        run_id INTEGER PRIMARY KEY AUTOINCREMENT,
        scheduler_name TEXT NOT NULL,
        trigger TEXT,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        success INTEGER NOT NULL DEFAULT 0,
        duration_ms INTEGER,
        summary_json TEXT,
        error TEXT,
        created_at TEXT DEFAULT (datetime('now'))
      )`,
      `CREATE TABLE IF NOT EXISTS system_runs (
        run_id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_type TEXT NOT NULL,
        component TEXT NOT NULL,
        request_id TEXT,
        external_run_id TEXT,
        provider TEXT,
        competition TEXT,
        meeting_alias TEXT,
        source_used TEXT,
        match_count INTEGER,
        market_count INTEGER,
        fixture_count INTEGER,
        matches_with_base_odds INTEGER,
        matches_with_extended_groups INTEGER,
        duration_ms INTEGER,
        success INTEGER NOT NULL DEFAULT 0,
        warning_count INTEGER DEFAULT 0,
        fallback_used INTEGER DEFAULT 0,
        error_category TEXT,
        warning_json TEXT,
        metadata_json TEXT,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        created_at TEXT DEFAULT (datetime('now'))
      )`,
      'CREATE INDEX IF NOT EXISTS idx_matches_date ON matches(date)',
      'CREATE INDEX IF NOT EXISTS idx_matches_competition ON matches(competition)',
      'CREATE INDEX IF NOT EXISTS idx_matches_home_team_date ON matches(home_team_id, date)',
      'CREATE INDEX IF NOT EXISTS idx_matches_away_team_date ON matches(away_team_id, date)',
      'CREATE INDEX IF NOT EXISTS idx_predictions_match_market ON predictions(match_id, market, created_at)',
      'CREATE INDEX IF NOT EXISTS idx_predictions_match_selection_created ON predictions(match_id, selection, created_at)',
      'CREATE INDEX IF NOT EXISTS idx_predictions_result ON predictions(result, market, created_at)',
      'CREATE INDEX IF NOT EXISTS idx_players_team ON players(team_id)',
      'CREATE INDEX IF NOT EXISTS idx_bets_user ON bets(user_id)',
      'CREATE INDEX IF NOT EXISTS idx_bets_status ON bets(status)',
      'CREATE INDEX IF NOT EXISTS idx_admin_sessions_expires ON admin_sessions(expires_at)',
      'CREATE INDEX IF NOT EXISTS idx_odds_snapshots_match_id ON odds_snapshots(match_id, captured_at)',
      'CREATE INDEX IF NOT EXISTS idx_odds_snapshots_lookup ON odds_snapshots(home_team_name, away_team_name, competition, commence_time)',
      'CREATE INDEX IF NOT EXISTS idx_learning_reviews_competition ON learning_reviews(competition, updated_at)',
      'CREATE INDEX IF NOT EXISTS idx_scheduler_runs_name_started ON scheduler_runs(scheduler_name, started_at DESC)',
      'CREATE INDEX IF NOT EXISTS idx_system_runs_type_started ON system_runs(run_type, started_at DESC)',
      'CREATE INDEX IF NOT EXISTS idx_system_runs_component_started ON system_runs(component, started_at DESC)',
      "INSERT OR IGNORE INTO users (user_id, username) VALUES ('user1', 'Giocatore 1'), ('user2', 'Giocatore 2')",
    ];

    await this.executeBatch(statements, true);
  }

  private async ensureOptionalColumnsOnce(): Promise<void> {
    if (!DatabaseService.optionalColumnsCheckPromise) {
      DatabaseService.optionalColumnsCheckPromise = this.ensureOptionalColumns().catch((error) => {
        DatabaseService.optionalColumnsCheckPromise = null;
        throw error;
      });
    }
    await DatabaseService.optionalColumnsCheckPromise;
  }

  /**
   * SQLite's CREATE TABLE IF NOT EXISTS never evolves an older table. Keep the
   * operational-decision audit readable on databases that predate migration
   * 007, including installations that have already recorded 007 as applied.
   */
  private async ensureAutomatedBetDecisionCompatibility(): Promise<void> {
    await this.ensureTableColumns('automated_bet_decisions', [
      { column: 'decision_id', type: 'TEXT' },
      { column: 'user_id', type: 'TEXT' },
      { column: 'match_id', type: 'TEXT' },
      { column: 'market_name', type: 'TEXT' },
      { column: 'selection', type: 'TEXT' },
      { column: 'opportunity_key', type: 'TEXT' },
      { column: 'confidence', type: 'TEXT' },
      { column: 'bookmaker_odds', type: 'REAL' },
      { column: 'bookmaker_name', type: 'TEXT' },
      { column: 'theoretical_stake_percent', type: 'REAL' },
      { column: 'theoretical_stake_amount', type: 'REAL' },
      { column: 'ranking_position', type: 'INTEGER DEFAULT 0' },
      { column: 'operational_slot', type: 'INTEGER' },
      // SQLite allows ADD COLUMN with this constant DEFAULT, so legacy rows
      // get a safe non-active status without rewriting or dropping data.
      { column: 'decision_status', type: "TEXT NOT NULL DEFAULT 'saved_only'" },
      { column: 'exclusion_reason', type: 'TEXT' },
      { column: 'bet_id', type: 'TEXT' },
      { column: 'created_at', type: 'TEXT' },
    ]);

    await this.execute(
      `UPDATE automated_bet_decisions
       SET opportunity_key = 'legacy:' || COALESCE(NULLIF(trim(decision_id), ''), CAST(rowid AS TEXT))
       WHERE opportunity_key IS NULL OR trim(opportunity_key) = ''`,
      undefined,
      true,
    );
    await this.execute(
      `UPDATE automated_bet_decisions
       SET decision_status = 'saved_only'
       WHERE decision_status IS NULL OR trim(decision_status) = ''`,
      undefined,
      true,
    );
    await this.execute(
      `UPDATE automated_bet_decisions
       SET ranking_position = 0
       WHERE ranking_position IS NULL`,
      undefined,
      true,
    );
    await this.execute(
      `UPDATE automated_bet_decisions
       SET created_at = datetime('now')
       WHERE created_at IS NULL OR trim(created_at) = ''`,
      undefined,
      true,
    );
  }

  /** Create indexes/triggers only after every referenced legacy column exists. */
  private async ensureDependentSchemaObjects(): Promise<void> {
    await this.executeBatch([
      `CREATE INDEX IF NOT EXISTS idx_automated_bet_decisions_match
       ON automated_bet_decisions(match_id, created_at)`,
      `CREATE INDEX IF NOT EXISTS idx_automated_bet_decisions_user
       ON automated_bet_decisions(user_id, created_at)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_automated_bet_decisions_active_slot
       ON automated_bet_decisions(user_id, match_id, operational_slot)
       WHERE operational_slot IS NOT NULL AND decision_status IN ('reserved', 'placed')`,
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_automated_bet_decisions_active_opportunity
       ON automated_bet_decisions(user_id, match_id, opportunity_key)
       WHERE operational_slot IS NOT NULL AND decision_status IN ('reserved', 'placed')`,
      ...PREDICTION_IMMUTABILITY_STATEMENTS,
    ], true);
  }

  async getTableColumns(table: string): Promise<string[]> {
    const result = await this.execute(`PRAGMA table_info(${table})`, undefined, true);
    return this.normalizeRows((result.rows ?? []) as Array<Record<string, unknown>>)
      .map((row: any) => String(row?.name ?? '').trim())
      .filter(Boolean);
  }

  async ensureTableColumns(table: string, columns: Array<{ column: string; type: string }>): Promise<string[]> {
    const existing = new Set(await this.getTableColumns(table));
    const added: string[] = [];

    for (const item of columns) {
      if (existing.has(item.column)) continue;
      await this.execute(`ALTER TABLE ${table} ADD COLUMN ${item.column} ${item.type}`, undefined, true);
      existing.add(item.column);
      added.push(item.column);
    }

    return added;
  }

  private async ensureOptionalColumns(): Promise<void> {
    const columns: Array<{ table: string; column: string; type: string }> = [
      { table: 'matches', column: 'source', type: "TEXT DEFAULT 'manual'" },
      { table: 'matches', column: 'source_match_id', type: 'INTEGER' },
      { table: 'matches', column: 'raw_json', type: 'TEXT' },
      { table: 'matches', column: 'home_corners', type: 'INTEGER' },
      { table: 'matches', column: 'away_corners', type: 'INTEGER' },
      { table: 'teams', column: 'source_team_id', type: 'INTEGER' },
      { table: 'teams', column: 'team_stats_json', type: 'TEXT' },
      { table: 'players', column: 'avg_xg_per_game', type: 'REAL DEFAULT 0.0' },
      { table: 'players', column: 'avg_xgot_per_game', type: 'REAL DEFAULT 0.0' },
      { table: 'players', column: 'total_goals', type: 'INTEGER DEFAULT 0' },
      { table: 'players', column: 'total_shots', type: 'INTEGER DEFAULT 0' },
      { table: 'players', column: 'total_shots_on_target', type: 'INTEGER DEFAULT 0' },
      { table: 'players', column: 'minutes_total', type: 'INTEGER DEFAULT 0' },
      { table: 'players', column: 'avg_minutes', type: 'REAL DEFAULT 0.0' },
      { table: 'players', column: 'shots_per90', type: 'REAL DEFAULT 0.0' },
      { table: 'players', column: 'shots_on_target_per90', type: 'REAL DEFAULT 0.0' },
      { table: 'players', column: 'xg_per90', type: 'REAL DEFAULT 0.0' },
      { table: 'players', column: 'shot_on_target_pct', type: 'REAL DEFAULT 0.0' },
      { table: 'players', column: 'goal_conversion', type: 'REAL DEFAULT 0.0' },
      { table: 'players', column: 'yellow_cards_total', type: 'INTEGER DEFAULT 0' },
      { table: 'players', column: 'red_cards_total', type: 'INTEGER DEFAULT 0' },
      { table: 'players', column: 'cards_per90', type: 'REAL DEFAULT 0.0' },
      { table: 'players', column: 'source_player_id', type: 'INTEGER' },
      { table: 'players', column: 'stats_json', type: 'TEXT' },
      { table: 'bets', column: 'home_team_name', type: 'TEXT' },
      { table: 'bets', column: 'away_team_name', type: 'TEXT' },
      { table: 'bets', column: 'competition', type: 'TEXT' },
      { table: 'bets', column: 'match_date', type: 'TEXT' },
      { table: 'bets', column: 'data_quality', type: "TEXT NOT NULL DEFAULT 'pre_fix'" },
      { table: 'bets', column: 'source', type: "TEXT NOT NULL DEFAULT 'unknown'" },
      { table: 'bets', column: 'budget_session_id', type: 'TEXT' },
      { table: 'bets', column: 'model_family', type: "TEXT NOT NULL DEFAULT 'A'" },
      { table: 'budgets', column: 'active_session_id', type: 'TEXT' },
      { table: 'teams', column: 'avg_home_corners', type: 'REAL DEFAULT 5.5' },
      { table: 'teams', column: 'avg_away_corners', type: 'REAL DEFAULT 4.5' },
      { table: 'teams', column: 'league_id', type: 'TEXT' },
      { table: 'teams', column: 'season', type: 'TEXT' },
      { table: 'teams', column: 'shots_total', type: 'INTEGER' },
      { table: 'teams', column: 'shots_on_target', type: 'INTEGER' },
      { table: 'teams', column: 'shots_pct', type: 'REAL' },
      { table: 'teams', column: 'shots_per90', type: 'REAL' },
      { table: 'teams', column: 'sot_per90', type: 'REAL' },
      { table: 'teams', column: 'xg', type: 'REAL' },
      { table: 'teams', column: 'npxg', type: 'REAL' },
      { table: 'teams', column: 'xag', type: 'REAL' },
      { table: 'teams', column: 'xga', type: 'REAL' },
      { table: 'teams', column: 'fouls_committed', type: 'INTEGER' },
      { table: 'teams', column: 'fouls_drawn', type: 'INTEGER' },
      { table: 'teams', column: 'yellow_cards', type: 'INTEGER' },
      { table: 'teams', column: 'red_cards', type: 'INTEGER' },
      { table: 'teams', column: 'double_yellows', type: 'INTEGER' },
      { table: 'teams', column: 'corners', type: 'INTEGER' },
      // Quote di mercato football-data (apertura+chiusura) per il backtest ROI/CLV reale.
      { table: 'matches', column: 'fd_odds_json', type: 'TEXT' },
      { table: 'predictions', column: 'ev_reason', type: 'TEXT' },
      { table: 'predictions', column: 'has_full_market_logging', type: 'INTEGER NOT NULL DEFAULT 0' },
      { table: 'predictions', column: 'has_immutability_enforced', type: 'INTEGER NOT NULL DEFAULT 0' },
      { table: 'predictions', column: 'has_generic_void_handling', type: 'INTEGER NOT NULL DEFAULT 0' },
      { table: 'predictions', column: 'has_configurable_thresholds', type: 'INTEGER NOT NULL DEFAULT 0' },
      // La provenienza deve viaggiare con lo snapshot: le quote di bookmaker
      // diversi non sono intercambiabili.
      { table: 'odds_snapshots', column: 'selected_bookmaker_key', type: 'TEXT' },
      { table: 'odds_snapshots', column: 'selected_bookmaker_name', type: 'TEXT' },
    ];

    const byTable = new Map<string, Array<{ column: string; type: string }>>();
    for (const item of columns) {
      const current = byTable.get(item.table) ?? [];
      current.push({ column: item.column, type: item.type });
      byTable.set(item.table, current);
    }

    for (const [table, items] of byTable.entries()) {
      try {
        await this.ensureTableColumns(table, items);
      } catch {
        // Ignore additive schema checks that fail on older/local database states.
      }
    }
  }

  // ==================== MATCHES ====================

  async upsertMatch(match: any): Promise<void> {
    await this.upsertMatches([match]);
  }

  async updateMatchRawJson(matchId: string, rawJson: string): Promise<boolean> {
    const result = await this.execute(
      `UPDATE matches SET raw_json = ? WHERE match_id = ?`,
      [rawJson, matchId],
    );
    return Number(result.rowsAffected ?? 0) === 1;
  }

  /**
   * Each chunk is a libSQL write transaction. The explicit cap avoids creating
   * an unbounded single request for a large historical season while preserving
   * all-or-nothing semantics inside every submitted chunk.
   */
  async upsertMatches(matches: any[], chunkSize = MATCH_UPSERT_CHUNK_SIZE): Promise<{ committedCount: number }> {
    if (matches.length === 0) return { committedCount: 0 };
    await this.initPromise;
    const safeChunkSize = Math.max(1, Math.min(Math.trunc(chunkSize) || MATCH_UPSERT_CHUNK_SIZE, MATCH_UPSERT_CHUNK_SIZE));
    let committedCount = 0;
    for (let start = 0; start < matches.length; start += safeChunkSize) {
      const chunk = matches.slice(start, start + safeChunkSize);
      const statements: InStatement[] = chunk.flatMap((match) => {
        const args = this.getMatchUpsertArgs(match) as Record<string, any>;
        const conflictArgs = Object.fromEntries(['matchId', 'date', ...LOCKED_MATCH_FIELDS.map(([, parameter]) => parameter)]
          .map((key) => [key, args[key]]));
        const assessment = assessFinalObservations({ match_id: args.matchId, source: args.source,
          source_match_id: args.sourceMatchId, raw_json: args.rawJson,
          date: args.date, home_team_name: args.homeTeamName, away_team_name: args.awayTeamName,
          home_goals: args.homeGoals, away_goals: args.awayGoals, home_xg: args.homeXG, away_xg: args.awayXG });
        const locks: InStatement[] = assessment.observations.map((item) => ({
          // The evidence and the stored value must still match in the same transaction.
          sql: `INSERT INTO final_observations(match_id,field,value,source,evidence_json,evidence_sha256)
            SELECT :matchId,:field,:value,:source,:evidence,:hash FROM matches
            WHERE match_id=:matchId AND ${item.field}=:value AND raw_json=:rawJson AND date=:date
              AND EXISTS (SELECT 1 FROM teams WHERE team_id=matches.home_team_id AND CAST(source_team_id AS TEXT)=:homeSourceId)
              AND EXISTS (SELECT 1 FROM teams WHERE team_id=matches.away_team_id AND CAST(source_team_id AS TEXT)=:awaySourceId)
              AND NOT EXISTS (SELECT 1 FROM final_observations WHERE match_id=:matchId AND field=:field)`,
          args: { matchId: item.matchId, field: item.field, value: item.value, source: item.source,
            evidence: item.evidenceJson, hash: item.evidenceSha256, rawJson: args.rawJson, date: args.date,
            homeSourceId:String(JSON.parse(item.evidenceJson).match.h.id), awaySourceId:String(JSON.parse(item.evidenceJson).match.a.id) },
        }));
        return [{ sql: MATCH_CONFLICT_SQL, args: conflictArgs }, { sql: MATCH_UPSERT_SQL, args }, ...locks];
      });
      try {
        await this.db.batch(statements, 'write');
        this.markTeamAveragesDirty(matches.slice(start, start + safeChunkSize)
          .flatMap((match) => [match.homeTeamId, match.awayTeamId]));
        committedCount += chunk.length;
      } catch (error) {
        throw new MatchBatchCommitError(committedCount, error);
      }
    }
    return { committedCount };
  }

  private getMatchUpsertArgs(match: any): SqlArgs {
    const observedCount = (value: unknown): number | null => {
      if (value == null || (typeof value !== 'number' && typeof value !== 'string') || (typeof value === 'string' && value.trim() === '')) return null;
      const parsed = Number(value);
      return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
    };
    return {
        matchId: match.matchId,
        homeTeamId: match.homeTeamId,
        awayTeamId: match.awayTeamId,
        homeTeamName: match.homeTeamName ?? null,
        awayTeamName: match.awayTeamName ?? null,
        date: match.date instanceof Date ? match.date.toISOString() : match.date,
        homeGoals: match.homeGoals ?? null,
        awayGoals: match.awayGoals ?? null,
        homeXG: match.homeXG ?? null,
        awayXG: match.awayXG ?? null,
        homeShots: observedCount(match.homeTotalShots),
        awayShots: observedCount(match.awayTotalShots),
        homeShotsOT: observedCount(match.homeShotsOnTarget),
        awayShotsOT: observedCount(match.awayShotsOnTarget),
        homePoss: match.homePossession ?? null,
        awayPoss: match.awayPossession ?? null,
        homeFouls: match.homeFouls ?? null,
        awayFouls: match.awayFouls ?? null,
        homeYellow: observedCount(match.homeYellowCards),
        awayYellow: observedCount(match.awayYellowCards),
        homeRed: observedCount(match.homeRedCards),
        awayRed: observedCount(match.awayRedCards),
        homeCorners: match.homeCorners ?? null,
        awayCorners: match.awayCorners ?? null,
        referee: match.referee ?? null,
        competition: match.competition ?? null,
        season: match.season ?? null,
        source: match.source ?? 'manual',
        sourceMatchId: match.sourceMatchId ?? null,
        rawJson: match.rawJson ?? null,
      };
  }

  async getMatches(filters?: { competition?: string; season?: string; fromDate?: string; toDate?: string; includeRawJson?: boolean }): Promise<any[]> {
    const baseColumns = [
      'match_id',
      'home_team_id', 'away_team_id',
      'home_team_name', 'away_team_name',
      'date',
      'home_goals', 'away_goals',
      'home_xg', 'away_xg',
      'home_shots', 'away_shots',
      'home_shots_on_target', 'away_shots_on_target',
      'home_possession', 'away_possession',
      'home_fouls', 'away_fouls',
      'home_yellow_cards', 'away_yellow_cards',
      'home_red_cards', 'away_red_cards',
      'home_corners', 'away_corners',
      'referee',
      'competition', 'season',
      'source', 'source_match_id',
      'created_at',
    ];
    const columns = filters?.includeRawJson ? [...baseColumns, 'raw_json'] : baseColumns;
    let q = `SELECT ${columns.join(', ')} FROM matches WHERE 1=1`;
    const p: any[] = [];

    if (filters?.competition) {
      q += ' AND competition = ?';
      p.push(filters.competition);
    }
    if (filters?.season) {
      const rawSeason = filters.season.trim();
      if (rawSeason.length > 0) {
        const seasonVariants = Array.from(
          new Set([
            rawSeason,
            rawSeason.includes('/') ? rawSeason.replace('/', '-') : rawSeason,
            rawSeason.includes('-') ? rawSeason.replace('-', '/') : rawSeason,
          ])
        );
        if (seasonVariants.length === 1) {
          q += ' AND season = ?';
          p.push(seasonVariants[0]);
        } else {
          q += ` AND season IN (${seasonVariants.map(() => '?').join(', ')})`;
          p.push(...seasonVariants);
        }
      }
    }
    if (filters?.fromDate) {
      q += ' AND date >= ?';
      p.push(filters.fromDate);
    }
    if (filters?.toDate) {
      q += ' AND date <= ?';
      p.push(filters.toDate);
    }
    q += ' ORDER BY date DESC';
    return this.all(q, p);
  }

  async getModelAFormMatches(competition: string, season: string, teamIds: [string, string], cutoff: string): Promise<any[]> {
    return this.all(
      `SELECT match_id, home_team_id, away_team_id, date, home_goals, away_goals, competition, season
       FROM matches
       WHERE competition = ? AND season IN (?, ?) AND julianday(date) < julianday(?)
         AND home_goals IS NOT NULL AND away_goals IS NOT NULL
         AND (home_team_id IN (?, ?) OR away_team_id IN (?, ?))`,
      [competition, season.replace('-', '/'), season.replace('/', '-'), cutoff, ...teamIds, ...teamIds],
    );
  }

  async countMatches(filters?: { competition?: string; season?: string; fromDate?: string; toDate?: string }): Promise<number> {
    let q = 'SELECT COUNT(*) AS total FROM matches WHERE 1=1';
    const p: any[] = [];

    if (filters?.competition) {
      q += ' AND competition = ?';
      p.push(filters.competition);
    }
    if (filters?.season) {
      const rawSeason = filters.season.trim();
      if (rawSeason.length > 0) {
        const seasonVariants = Array.from(
          new Set([
            rawSeason,
            rawSeason.includes('/') ? rawSeason.replace('/', '-') : rawSeason,
            rawSeason.includes('-') ? rawSeason.replace('-', '/') : rawSeason,
          ])
        );
        if (seasonVariants.length === 1) {
          q += ' AND season = ?';
          p.push(seasonVariants[0]);
        } else {
          q += ` AND season IN (${seasonVariants.map(() => '?').join(', ')})`;
          p.push(...seasonVariants);
        }
      }
    }
    if (filters?.fromDate) {
      q += ' AND date >= ?';
      p.push(filters.fromDate);
    }
    if (filters?.toDate) {
      q += ' AND date <= ?';
      p.push(filters.toDate);
    }

    const row = await this.get(q, p);
    return Number(row?.total ?? 0);
  }

  async getMatchdayRows(filters?: { competition?: string; season?: string }): Promise<Array<{ match_id: string; date: string }>> {
    let q = 'SELECT match_id, date FROM matches WHERE 1=1';
    const p: any[] = [];

    if (filters?.competition) {
      q += ' AND competition = ?';
      p.push(filters.competition);
    }
    if (filters?.season) {
      const rawSeason = filters.season.trim();
      if (rawSeason.length > 0) {
        const seasonVariants = Array.from(
          new Set([
            rawSeason,
            rawSeason.includes('/') ? rawSeason.replace('/', '-') : rawSeason,
            rawSeason.includes('-') ? rawSeason.replace('-', '/') : rawSeason,
          ])
        );
        if (seasonVariants.length === 1) {
          q += ' AND season = ?';
          p.push(seasonVariants[0]);
        } else {
          q += ` AND season IN (${seasonVariants.map(() => '?').join(', ')})`;
          p.push(...seasonVariants);
        }
      }
    }

    q += ' ORDER BY datetime(date) ASC';
    return this.all(q, p);
  }

  async getMatchesCoverageStats(): Promise<{
    totals: {
      totalMatches: number;
      completedMatches: number;
      upcomingMatches: number;
    };
    fields: Record<string, { filled: number; pct: number }>;
    teams: {
      totalTeams: number;
      teamsWithPlayers: number;
      pctWithPlayers: number;
    };
    players: {
      totalPlayers: number;
      avgGamesPlayed: number;
    };
  }> {
    const row = await this.get(
      `
      SELECT
        COUNT(*) AS total_matches,
        SUM(CASE WHEN home_goals IS NOT NULL AND away_goals IS NOT NULL THEN 1 ELSE 0 END) AS completed_matches,
        SUM(CASE WHEN datetime(date) >= datetime('now') THEN 1 ELSE 0 END) AS upcoming_matches,
        SUM(CASE WHEN home_xg IS NOT NULL AND away_xg IS NOT NULL THEN 1 ELSE 0 END) AS with_xg,
        SUM(CASE WHEN (typeof(home_shots) IN ('integer', 'real') AND home_shots >= 0 AND home_shots = CAST(home_shots AS INTEGER)) AND (typeof(away_shots) IN ('integer', 'real') AND away_shots >= 0 AND away_shots = CAST(away_shots AS INTEGER)) THEN 1 ELSE 0 END) AS with_shots,
        SUM(CASE WHEN (typeof(home_shots_on_target) IN ('integer', 'real') AND home_shots_on_target >= 0 AND home_shots_on_target = CAST(home_shots_on_target AS INTEGER)) AND (typeof(away_shots_on_target) IN ('integer', 'real') AND away_shots_on_target >= 0 AND away_shots_on_target = CAST(away_shots_on_target AS INTEGER)) THEN 1 ELSE 0 END) AS with_shots_ot,
        SUM(CASE WHEN home_fouls IS NOT NULL AND away_fouls IS NOT NULL THEN 1 ELSE 0 END) AS with_fouls,
        SUM(CASE WHEN (typeof(home_yellow_cards) IN ('integer', 'real') AND home_yellow_cards >= 0 AND home_yellow_cards = CAST(home_yellow_cards AS INTEGER)) AND (typeof(away_yellow_cards) IN ('integer', 'real') AND away_yellow_cards >= 0 AND away_yellow_cards = CAST(away_yellow_cards AS INTEGER)) THEN 1 ELSE 0 END) AS with_yellow,
        SUM(CASE WHEN (typeof(home_red_cards) IN ('integer', 'real') AND home_red_cards >= 0 AND home_red_cards = CAST(home_red_cards AS INTEGER)) AND (typeof(away_red_cards) IN ('integer', 'real') AND away_red_cards >= 0 AND away_red_cards = CAST(away_red_cards AS INTEGER)) THEN 1 ELSE 0 END) AS with_red,
        SUM(CASE WHEN home_possession IS NOT NULL AND away_possession IS NOT NULL THEN 1 ELSE 0 END) AS with_possession,
        SUM(CASE WHEN referee IS NOT NULL AND TRIM(referee) <> '' THEN 1 ELSE 0 END) AS with_referee
      FROM matches
    `
    );

    const teamsRow = await this.get('SELECT COUNT(*) AS total_teams FROM teams');
    const playersRow = isPlayerDataEnabled() ? await this.get(
      `
      SELECT
        COUNT(*) AS total_players,
        COUNT(DISTINCT team_id) AS teams_with_players,
        AVG(games_played) AS avg_games_played
      FROM players
      WHERE is_available = 1
    `
    ) : null;

    const totalMatches = Number(row?.total_matches ?? 0);
    const pct = (filled: number): number =>
      totalMatches > 0 ? Number(((filled / totalMatches) * 100).toFixed(2)) : 0;
    const safeN = (v: unknown): number => Number(v ?? 0);

    const fieldCounts = {
      xg: safeN(row?.with_xg),
      shots: safeN(row?.with_shots),
      shotsOnTarget: safeN(row?.with_shots_ot),
      fouls: safeN(row?.with_fouls),
      yellowCards: safeN(row?.with_yellow),
      redCards: safeN(row?.with_red),
      possession: safeN(row?.with_possession),
      referee: safeN(row?.with_referee),
    };

    const totalTeams = Number(teamsRow?.total_teams ?? 0);
    const teamsWithPlayers = Number(playersRow?.teams_with_players ?? 0);

    return {
      totals: {
        totalMatches,
        completedMatches: Number(row?.completed_matches ?? 0),
        upcomingMatches: Number(row?.upcoming_matches ?? 0),
      },
      fields: Object.fromEntries(
        Object.entries(fieldCounts).map(([k, filled]) => [k, { filled, pct: pct(filled) }])
      ),
      teams: {
        totalTeams,
        teamsWithPlayers,
        pctWithPlayers: totalTeams > 0 ? Number(((teamsWithPlayers / totalTeams) * 100).toFixed(2)) : 0,
      },
      players: {
        totalPlayers: Number(playersRow?.total_players ?? 0),
        avgGamesPlayed: Number(Number(playersRow?.avg_games_played ?? 0).toFixed(2)),
      },
    };
  }

  async getCompetitionTransitionAudit(): Promise<any> {
    const [competition, references, transitions, lowerSeasons, lowerMatches, byType, byCoverage] = await Promise.all([
      this.get('SELECT COUNT(*) AS total FROM secondary_competitions'),
      this.get('SELECT COUNT(*) AS total FROM source_season_reference'),
      this.get('SELECT COUNT(*) AS total FROM team_competition_transitions'),
      this.get('SELECT COUNT(*) AS total FROM lower_division_team_seasons'),
      this.get('SELECT COUNT(*) AS total FROM lower_division_team_matches'),
      this.all(`
        SELECT transition_type, COUNT(*) AS total
        FROM team_competition_transitions
        GROUP BY transition_type
        ORDER BY transition_type
      `),
      this.all(`
        SELECT coverage_status, source_quality, COUNT(*) AS total
        FROM team_competition_transitions
        GROUP BY coverage_status, source_quality
        ORDER BY coverage_status, source_quality
      `),
    ]);

    const ready = await this.get(`
      SELECT COUNT(*) AS total
      FROM team_competition_transitions t
      LEFT JOIN source_season_reference r
        ON r.source_competition_id = t.source_competition_id
       AND r.source_season = t.source_season
      WHERE t.coverage_status = 'complete'
        AND t.source_quality = 'confirmed'
        AND (t.source_competition_id IS NULL OR r.coverage_status = 'complete')
    `);

    return {
      catalogCount: Number(competition?.total ?? 0),
      seasonReferenceCount: Number(references?.total ?? 0),
      transitionCount: Number(transitions?.total ?? 0),
      lowerDivisionTeamSeasonCount: Number(lowerSeasons?.total ?? 0),
      lowerDivisionTeamMatchCount: Number(lowerMatches?.total ?? 0),
      readyTransitionCount: Number(ready?.total ?? 0),
      byType: byType.map((row: any) => ({ type: row.transition_type, count: Number(row.total ?? 0) })),
      byCoverage: byCoverage.map((row: any) => ({
        coverageStatus: row.coverage_status,
        sourceQuality: row.source_quality,
        count: Number(row.total ?? 0),
      })),
      modelAdjustmentEnabled: false,
      calibrationCandidates: [
        { id: 'transferable_elo_offset', status: 'requires_temporal_backtest' },
        { id: 'bayesian_shrinkage', status: 'requires_temporal_backtest' },
        { id: 'cross_division_anchors', status: 'requires_temporal_backtest' },
      ],
    };
  }

  async getSecondaryCompetitions(): Promise<any[]> {
    return this.all('SELECT * FROM secondary_competitions ORDER BY country, tier, name');
  }

  async upsertTransitionSeasonReference(reference: {
    sourceCompetitionId: string;
    sourceSeason: string;
    teamsCount: number;
    meanPpg: number | null;
    stdevPpg: number | null;
    meanGoalDifferencePerMatch: number | null;
    stdevGoalDifferencePerMatch: number | null;
    matchesPerTeam: number | null;
    matchesObserved: number;
    matchesExpected: number | null;
    coveragePercent: number | null;
    identityCoveragePercent: number | null;
    coverageStatus: 'complete' | 'partial' | 'unknown';
    sourceProvider: string;
    sourceReference: string;
  }): Promise<void> {
    await this.execute(`
      INSERT INTO source_season_reference (
        source_competition_id, source_season, teams_count, mean_ppg, stdev_ppg,
        mean_goal_difference_per_match, stdev_goal_difference_per_match,
        matches_per_team, matches_observed, matches_expected, coverage_percent,
        identity_coverage_percent, coverage_status, source_provider, source_reference, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
      ON CONFLICT(source_competition_id, source_season) DO UPDATE SET
        teams_count = excluded.teams_count,
        mean_ppg = excluded.mean_ppg,
        stdev_ppg = excluded.stdev_ppg,
        mean_goal_difference_per_match = excluded.mean_goal_difference_per_match,
        stdev_goal_difference_per_match = excluded.stdev_goal_difference_per_match,
        matches_per_team = excluded.matches_per_team,
        matches_observed = excluded.matches_observed,
        matches_expected = excluded.matches_expected,
        coverage_percent = excluded.coverage_percent,
        identity_coverage_percent = excluded.identity_coverage_percent,
        coverage_status = excluded.coverage_status,
        source_provider = excluded.source_provider,
        source_reference = excluded.source_reference,
        updated_at = datetime('now')
    `, [
      reference.sourceCompetitionId, reference.sourceSeason, reference.teamsCount,
      reference.meanPpg, reference.stdevPpg, reference.meanGoalDifferencePerMatch,
      reference.stdevGoalDifferencePerMatch, reference.matchesPerTeam,
      reference.matchesObserved, reference.matchesExpected, reference.coveragePercent,
      reference.identityCoveragePercent, reference.coverageStatus,
      reference.sourceProvider, reference.sourceReference,
    ]);
    this.teamHistoricalCoverageCache?.clear();
  }

  async hasCompleteTransitionSeasonReference(sourceCompetitionId: string, sourceSeason: string): Promise<boolean> {
    const row = await this.get(`
      SELECT 1 AS present FROM source_season_reference
      WHERE source_competition_id = ? AND source_season = ? AND coverage_status = 'complete'
        AND matches_observed > 0 AND coverage_percent IS NOT NULL
      LIMIT 1
    `, [sourceCompetitionId, sourceSeason]);
    return Boolean(row);
  }

  async hasTransitionForSourceSeason(sourceCompetitionId: string, sourceSeason: string): Promise<boolean> {
    const row = await this.get(`
      SELECT 1 AS present FROM team_competition_transitions
      WHERE source_competition_id = ? AND source_season = ?
      LIMIT 1
    `, [sourceCompetitionId, sourceSeason]);
    return Boolean(row);
  }

  async hasLowerDivisionTeamHistory(sourceCompetitionId: string, sourceSeason: string): Promise<boolean> {
    const row = await this.get(`
      SELECT 1 AS present FROM lower_division_team_matches
      WHERE source_competition_id = ? AND source_season = ? LIMIT 1
    `, [sourceCompetitionId, sourceSeason]);
    return Boolean(row);
  }

  async hasCompleteLowerDivisionTeamHistory(
    sourceCompetitionId: string,
    sourceSeason: string,
    expectedTeamIds: string[],
    expectedHistoryRows: number,
  ): Promise<boolean> {
    const teamIds = [...new Set(expectedTeamIds.map(String).filter(Boolean))];
    if (teamIds.length === 0) return expectedHistoryRows === 0;
    const placeholders = teamIds.map(() => '?').join(', ');
    const args = [sourceCompetitionId, sourceSeason, ...teamIds];
    const row = await this.get(`
      SELECT
        (SELECT COUNT(*) FROM lower_division_team_matches
         WHERE source_competition_id = ? AND source_season = ?
           AND team_id IN (${placeholders})) AS history_rows,
        (SELECT COUNT(DISTINCT team_id) FROM lower_division_team_matches
         WHERE source_competition_id = ? AND source_season = ?
           AND team_id IN (${placeholders})) AS history_teams,
        (SELECT COUNT(*) FROM lower_division_team_seasons
         WHERE source_competition_id = ? AND source_season = ?
           AND team_id IN (${placeholders})) AS season_rows
    `, [...args, ...args, ...args]);
    return Number(row?.history_rows ?? -1) === expectedHistoryRows
      && Number(row?.history_teams ?? -1) === teamIds.length
      && Number(row?.season_rows ?? -1) === teamIds.length;
  }

  async upsertLowerDivisionHistoryBatch(payload: LowerDivisionHistoryBatch): Promise<void> {
    await this.initPromise;
    const statements: InStatement[] = [];
    for (const season of payload.teamSeasons) {
      statements.push({
        sql: `INSERT INTO lower_division_team_seasons
          (team_id, source_competition_id, source_season, final_rank, matches_played,
           points, ppg, goal_difference, goal_difference_per_match, source_provider,
           source_reference, coverage_status, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
          ON CONFLICT(team_id, source_competition_id, source_season) DO UPDATE SET
            final_rank=excluded.final_rank, matches_played=excluded.matches_played,
            points=excluded.points, ppg=excluded.ppg, goal_difference=excluded.goal_difference,
            goal_difference_per_match=excluded.goal_difference_per_match,
            source_provider=excluded.source_provider, source_reference=excluded.source_reference,
            coverage_status=excluded.coverage_status, updated_at=datetime('now')`,
        args: [season.teamId, season.sourceCompetitionId, season.sourceSeason, season.finalRank,
          season.matchesPlayed, season.points, season.ppg, season.goalDifference,
          season.goalDifferencePerMatch, season.sourceProvider, season.sourceReference, season.coverageStatus],
      });
    }
    for (const match of payload.teamMatches) {
      statements.push({
        sql: `INSERT INTO lower_division_team_matches
          (history_id, team_id, source_competition_id, source_season, played_at, venue,
           opponent_name, goals_for, goals_against, shots_for, shots_against,
           shots_on_target_for, shots_on_target_against, fouls_for, fouls_against,
           corners_for, corners_against, yellow_cards_for, yellow_cards_against,
           red_cards_for, red_cards_against, referee, source_provider, source_reference,
           raw_json, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
          ON CONFLICT DO UPDATE SET
            goals_for=excluded.goals_for, goals_against=excluded.goals_against,
            shots_for=excluded.shots_for, shots_against=excluded.shots_against,
            shots_on_target_for=excluded.shots_on_target_for,
            shots_on_target_against=excluded.shots_on_target_against,
            fouls_for=excluded.fouls_for, fouls_against=excluded.fouls_against,
            corners_for=excluded.corners_for, corners_against=excluded.corners_against,
            yellow_cards_for=excluded.yellow_cards_for, yellow_cards_against=excluded.yellow_cards_against,
            red_cards_for=excluded.red_cards_for, red_cards_against=excluded.red_cards_against,
            referee=excluded.referee, source_reference=excluded.source_reference,
            raw_json=excluded.raw_json, updated_at=datetime('now')`,
        args: [match.historyId, match.teamId, match.sourceCompetitionId, match.sourceSeason,
          match.playedAt, match.venue, match.opponentName, match.goalsFor, match.goalsAgainst,
          match.shotsFor, match.shotsAgainst, match.shotsOnTargetFor, match.shotsOnTargetAgainst,
          match.foulsFor, match.foulsAgainst, match.cornersFor, match.cornersAgainst,
          match.yellowCardsFor, match.yellowCardsAgainst, match.redCardsFor, match.redCardsAgainst,
          match.referee, match.sourceProvider, match.sourceReference, match.rawJson],
      });
    }
    for (const transition of payload.transitions) {
      statements.push({
        sql: `INSERT INTO team_competition_transitions (
          transition_id, team_id, source_competition_id, source_season,
          destination_competition_id, destination_season, transition_type,
          source_rank, source_points, source_matches, source_ppg,
          source_goal_difference, source_goal_difference_per_match,
          transition_mode, coverage_status, source_quality, source_provider,
          source_reference, notes, transition_sequence, source_identity_status, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
        ON CONFLICT(transition_id) DO UPDATE SET
          source_rank=excluded.source_rank, source_points=excluded.source_points,
          source_matches=excluded.source_matches, source_ppg=excluded.source_ppg,
          source_goal_difference=excluded.source_goal_difference,
          source_goal_difference_per_match=excluded.source_goal_difference_per_match,
          transition_mode=excluded.transition_mode, coverage_status=excluded.coverage_status,
          source_quality=excluded.source_quality, source_provider=excluded.source_provider,
          source_reference=excluded.source_reference, notes=excluded.notes,
          transition_sequence=excluded.transition_sequence,
          source_identity_status=excluded.source_identity_status, updated_at=datetime('now')`,
        args: [transition.transitionId, transition.teamId, transition.sourceCompetitionId,
          transition.sourceSeason, transition.destinationCompetitionId, transition.destinationSeason,
          transition.transitionType, transition.sourceRank, transition.sourcePoints,
          transition.sourceMatches, transition.sourcePpg, transition.sourceGoalDifference,
          transition.sourceGoalDifferencePerMatch, transition.transitionMode, transition.coverageStatus,
          transition.sourceQuality, transition.sourceProvider, transition.sourceReference,
          transition.notes, transition.transitionSequence ?? null, transition.sourceIdentityStatus ?? 'unknown'],
      });
    }

    // Ogni blocco e una transazione libSQL. Il marker di completezza viene
    // aggiornato solo dopo che tutti i blocchi di dettaglio sono riusciti: un
    // errore intermedio non puo far saltare il retry della nightly successiva.
    const chunkSize = 100;
    for (let index = 0; index < statements.length; index += chunkSize) {
      await this.db.batch(statements.slice(index, index + chunkSize), 'write');
    }
    const reference = payload.reference;
    await this.db.batch([{
      sql: `INSERT INTO source_season_reference (
        source_competition_id, source_season, teams_count, mean_ppg, stdev_ppg,
        mean_goal_difference_per_match, stdev_goal_difference_per_match,
        matches_per_team, matches_observed, matches_expected, coverage_percent,
        identity_coverage_percent, coverage_status, source_provider, source_reference, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
      ON CONFLICT(source_competition_id, source_season) DO UPDATE SET
        teams_count=excluded.teams_count, mean_ppg=excluded.mean_ppg,
        stdev_ppg=excluded.stdev_ppg,
        mean_goal_difference_per_match=excluded.mean_goal_difference_per_match,
        stdev_goal_difference_per_match=excluded.stdev_goal_difference_per_match,
        matches_per_team=excluded.matches_per_team, matches_observed=excluded.matches_observed,
        matches_expected=excluded.matches_expected, coverage_percent=excluded.coverage_percent,
        identity_coverage_percent=excluded.identity_coverage_percent,
        coverage_status=excluded.coverage_status, source_provider=excluded.source_provider,
        source_reference=excluded.source_reference, updated_at=datetime('now')`,
      args: [reference.sourceCompetitionId, reference.sourceSeason, reference.teamsCount,
        reference.meanPpg, reference.stdevPpg, reference.meanGoalDifferencePerMatch,
        reference.stdevGoalDifferencePerMatch, reference.matchesPerTeam,
        reference.matchesObserved, reference.matchesExpected, reference.coveragePercent,
        reference.identityCoveragePercent, reference.coverageStatus,
        reference.sourceProvider, reference.sourceReference],
    }], 'write');
  }

  async getTransitionTeams(): Promise<Array<{ team_id: string; name: string }>> {
    return this.all('SELECT team_id, name FROM teams');
  }

  async upsertLowerDivisionTeamSeason(season: {
    teamId: string; sourceCompetitionId: string; sourceSeason: string; finalRank: number;
    matchesPlayed: number; points: number; ppg: number; goalDifference: number;
    goalDifferencePerMatch: number; sourceProvider: string; sourceReference: string;
    coverageStatus: 'complete' | 'partial';
  }): Promise<void> {
    await this.execute(`
      INSERT INTO lower_division_team_seasons
        (team_id, source_competition_id, source_season, final_rank, matches_played,
         points, ppg, goal_difference, goal_difference_per_match, source_provider,
         source_reference, coverage_status, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
      ON CONFLICT(team_id, source_competition_id, source_season) DO UPDATE SET
        final_rank=excluded.final_rank, matches_played=excluded.matches_played,
        points=excluded.points, ppg=excluded.ppg, goal_difference=excluded.goal_difference,
        goal_difference_per_match=excluded.goal_difference_per_match,
        source_provider=excluded.source_provider, source_reference=excluded.source_reference,
        coverage_status=excluded.coverage_status, updated_at=datetime('now')
    `, [season.teamId, season.sourceCompetitionId, season.sourceSeason, season.finalRank,
      season.matchesPlayed, season.points, season.ppg, season.goalDifference,
      season.goalDifferencePerMatch, season.sourceProvider, season.sourceReference, season.coverageStatus]);
  }

  async upsertLowerDivisionTeamMatch(match: {
    historyId: string; teamId: string; sourceCompetitionId: string; sourceSeason: string;
    playedAt: string; venue: 'home' | 'away'; opponentName: string;
    goalsFor: number | null; goalsAgainst: number | null; shotsFor: number | null; shotsAgainst: number | null;
    shotsOnTargetFor: number | null; shotsOnTargetAgainst: number | null;
    foulsFor: number | null; foulsAgainst: number | null; cornersFor: number | null; cornersAgainst: number | null;
    yellowCardsFor: number | null; yellowCardsAgainst: number | null; redCardsFor: number | null; redCardsAgainst: number | null;
    referee: string | null; sourceProvider: string; sourceReference: string; rawJson: string;
  }): Promise<void> {
    await this.execute(`
      INSERT INTO lower_division_team_matches
        (history_id, team_id, source_competition_id, source_season, played_at, venue,
         opponent_name, goals_for, goals_against, shots_for, shots_against,
         shots_on_target_for, shots_on_target_against, fouls_for, fouls_against,
         corners_for, corners_against, yellow_cards_for, yellow_cards_against,
         red_cards_for, red_cards_against, referee, source_provider, source_reference,
         raw_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
      ON CONFLICT DO UPDATE SET
        goals_for=excluded.goals_for, goals_against=excluded.goals_against,
        shots_for=excluded.shots_for, shots_against=excluded.shots_against,
        shots_on_target_for=excluded.shots_on_target_for,
        shots_on_target_against=excluded.shots_on_target_against,
        fouls_for=excluded.fouls_for, fouls_against=excluded.fouls_against,
        corners_for=excluded.corners_for, corners_against=excluded.corners_against,
        yellow_cards_for=excluded.yellow_cards_for, yellow_cards_against=excluded.yellow_cards_against,
        red_cards_for=excluded.red_cards_for, red_cards_against=excluded.red_cards_against,
        referee=excluded.referee, source_reference=excluded.source_reference,
        raw_json=excluded.raw_json, updated_at=datetime('now')
    `, [match.historyId, match.teamId, match.sourceCompetitionId, match.sourceSeason,
      match.playedAt, match.venue, match.opponentName, match.goalsFor, match.goalsAgainst,
      match.shotsFor, match.shotsAgainst, match.shotsOnTargetFor, match.shotsOnTargetAgainst,
      match.foulsFor, match.foulsAgainst, match.cornersFor, match.cornersAgainst,
      match.yellowCardsFor, match.yellowCardsAgainst, match.redCardsFor, match.redCardsAgainst,
      match.referee, match.sourceProvider, match.sourceReference, match.rawJson]);
  }

  async upsertTeamCompetitionTransition(transition: {
    transitionId: string;
    teamId: string;
    sourceCompetitionId: string;
    sourceSeason: string;
    destinationCompetitionId: string;
    destinationSeason: string;
    transitionType: 'promoted' | 'relegated';
    sourceRank: number;
    sourcePoints: number;
    sourceMatches: number;
    sourcePpg: number;
    sourceGoalDifference: number;
    sourceGoalDifferencePerMatch: number;
    transitionMode: 'direct_1' | 'direct_2';
    coverageStatus: 'complete' | 'partial';
    sourceQuality: 'estimated';
    sourceProvider: string;
    sourceReference: string;
    notes: string;
    transitionSequence?: number | null;
    sourceIdentityStatus?: 'matched' | 'unresolved' | 'unknown';
  }): Promise<void> {
    await this.execute(`
      INSERT INTO team_competition_transitions (
        transition_id, team_id, source_competition_id, source_season,
        destination_competition_id, destination_season, transition_type,
        source_rank, source_points, source_matches, source_ppg,
        source_goal_difference, source_goal_difference_per_match,
        transition_mode, coverage_status, source_quality, source_provider,
        source_reference, notes, transition_sequence, source_identity_status, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
      ON CONFLICT(transition_id) DO UPDATE SET
        source_rank = excluded.source_rank,
        source_points = excluded.source_points,
        source_matches = excluded.source_matches,
        source_ppg = excluded.source_ppg,
        source_goal_difference = excluded.source_goal_difference,
        source_goal_difference_per_match = excluded.source_goal_difference_per_match,
        coverage_status = excluded.coverage_status,
        source_quality = excluded.source_quality,
        source_provider = excluded.source_provider,
        source_reference = excluded.source_reference,
        notes = excluded.notes,
        transition_sequence = excluded.transition_sequence,
        source_identity_status = excluded.source_identity_status,
        updated_at = datetime('now')
    `, [
      transition.transitionId, transition.teamId, transition.sourceCompetitionId, transition.sourceSeason,
      transition.destinationCompetitionId, transition.destinationSeason, transition.transitionType,
      transition.sourceRank, transition.sourcePoints, transition.sourceMatches, transition.sourcePpg,
      transition.sourceGoalDifference, transition.sourceGoalDifferencePerMatch, transition.transitionMode,
      transition.coverageStatus, transition.sourceQuality, transition.sourceProvider,
      transition.sourceReference, transition.notes, transition.transitionSequence ?? null,
      transition.sourceIdentityStatus ?? 'unknown',
    ]);
    this.teamHistoricalCoverageCache?.clear();
  }

  async getSourceSeasonReferences(): Promise<any[]> {
    return this.all(`
      SELECT r.*, c.name AS competition_name, c.country, c.tier, c.cluster_key
      FROM source_season_reference r
      JOIN secondary_competitions c ON c.competition_id = r.source_competition_id
      ORDER BY r.source_season DESC, c.country, c.name
    `);
  }

  async getTeamCompetitionTransitions(): Promise<any[]> {
    return this.all(`
      SELECT t.*, p.name AS source_competition_name, p.country AS source_country,
             p.tier AS source_tier, p.cluster_key,
             teams.name AS team_name,
             r.coverage_status AS reference_coverage_status
      FROM team_competition_transitions t
      LEFT JOIN secondary_competitions p ON p.competition_id = t.source_competition_id
      LEFT JOIN teams ON teams.team_id = t.team_id
      LEFT JOIN source_season_reference r
        ON r.source_competition_id = t.source_competition_id
       AND r.source_season = t.source_season
      ORDER BY t.destination_season DESC, t.destination_competition_id, teams.name
    `);
  }

  async getLatestRelevantTeamTransition(teamId: string, destinationCompetitionId: string, destinationSeason: string): Promise<any | null> {
    const targetStart = Number(String(destinationSeason).slice(0, 4));
    if (!Number.isFinite(targetStart)) return null;
    return this.get(`
      SELECT * FROM team_competition_transitions
      WHERE team_id = ? AND destination_competition_id = ?
        AND CAST(substr(destination_season, 1, 4) AS INTEGER) <= ?
      ORDER BY CAST(substr(destination_season, 1, 4) AS INTEGER) DESC
      LIMIT 1
    `, [teamId, destinationCompetitionId, targetStart]);
  }

  /**
   * Returns the factual, team-level lower-division history immediately before
   * a top-flight season. It works for direct and playoff promotions alike:
   * the latter are identified from the team's completed prior lower season,
   * rather than guessed from a final-table rank. These rows are never copied
   * into `matches` or labelled as Understat xG.
   */
  async getPromotedTeamHistory(
    teamId: string,
    sourceCompetitionId: string,
    destinationCompetitionId: string,
    destinationSeason: string,
    targetCompetition: string,
    referenceDate?: string,
  ): Promise<any[]> {
    const histories = await this.getPromotedTeamHistoryBatch(
      [teamId],
      sourceCompetitionId,
      destinationCompetitionId,
      destinationSeason,
      targetCompetition,
      referenceDate,
    );
    return histories[teamId] ?? [];
  }

  async getPromotedTeamHistoryBatch(
    teamIds: string[],
    sourceCompetitionId: string,
    destinationCompetitionId: string,
    destinationSeason: string,
    targetCompetition: string,
    referenceDate?: string,
  ): Promise<Record<string, any[]>> {
    const ids = [...new Set((teamIds ?? []).map((id) => String(id).trim()).filter(Boolean))];
    if (ids.length === 0) return {};
    const cutoff = String(referenceDate ?? '').trim();
    const completedBefore = cutoff
      ? `AND datetime(m.date) < datetime(?)`
      : `AND datetime(m.date) < datetime('now')`;
    const placeholders = ids.map(() => '?').join(', ');
    const topFlightArgs = (): any[] => [
      ...ids,
      targetCompetition,
      destinationSeason,
      ...(cutoff ? [cutoff] : []),
    ];
    const [topFlightHistory, rows] = await Promise.all([
      this.all(`
        WITH team_matches AS (
          SELECT m.home_team_id AS team_id
          FROM matches m
          WHERE m.home_team_id IN (${placeholders})
            AND m.competition = ? AND m.season = ?
            AND m.home_goals IS NOT NULL AND m.away_goals IS NOT NULL
            ${completedBefore}
          UNION ALL
          SELECT m.away_team_id AS team_id
          FROM matches m
          WHERE m.away_team_id IN (${placeholders})
            AND m.competition = ? AND m.season = ?
            AND m.home_goals IS NOT NULL AND m.away_goals IS NOT NULL
            ${completedBefore}
        )
        SELECT team_id, COUNT(*) AS completed_top_flight_matches
        FROM team_matches
        GROUP BY team_id
      `, [...topFlightArgs(), ...topFlightArgs()]),
      this.all(`
      SELECT
        l.team_id, l.source_competition_id, l.source_season,
        r.coverage_status,
        t.transition_mode,
        COUNT(l.history_id) AS lower_matches,
        AVG(l.goals_for) AS goals_for_per_match,
        AVG(l.goals_against) AS goals_against_per_match,
        AVG(l.shots_for) AS shots_for_per_match,
        AVG(l.shots_against) AS shots_against_per_match,
        AVG(l.shots_on_target_for) AS shots_on_target_for_per_match,
        AVG(l.shots_on_target_against) AS shots_on_target_against_per_match,
        AVG(l.fouls_for) AS fouls_for_per_match,
        AVG(l.fouls_against) AS fouls_against_per_match,
        AVG(l.corners_for) AS corners_for_per_match,
        AVG(l.corners_against) AS corners_against_per_match,
        AVG(l.yellow_cards_for) AS yellow_cards_for_per_match,
        AVG(l.yellow_cards_against) AS yellow_cards_against_per_match
      FROM lower_division_team_matches l
      JOIN source_season_reference r
        ON r.source_competition_id = l.source_competition_id
       AND r.source_season = l.source_season
      LEFT JOIN team_competition_transitions t
        ON t.team_id = l.team_id
       AND t.source_competition_id = l.source_competition_id
       AND t.source_season = l.source_season
       AND t.destination_competition_id = ?
       AND t.destination_season = ?
       AND t.transition_type = 'promoted'
      WHERE l.team_id IN (${placeholders})
        AND l.source_competition_id = ?
        AND CAST(substr(l.source_season, 1, 4) AS INTEGER) < CAST(substr(?, 1, 4) AS INTEGER)
      GROUP BY l.team_id, l.source_competition_id, l.source_season, r.coverage_status, t.transition_mode
      ORDER BY l.team_id, l.source_season DESC
    `, [destinationCompetitionId, destinationSeason, ...ids, sourceCompetitionId, destinationSeason]),
    ]);
    const counts = new Map(topFlightHistory.map((row: any) => [
      String(row.team_id),
      Number(row.completed_top_flight_matches ?? 0),
    ]));
    return Object.fromEntries(ids.map((teamId) => [
      teamId,
      rows
        .filter((row: any) => String(row.team_id) === teamId)
        .map((row: any) => ({
          ...row,
          completed_top_flight_matches: counts.get(teamId) ?? 0,
        })),
    ]));
  }

  /**
   * Coverage is deliberately team-scoped. A missing team from the league
   * catalogue must not lower the coverage of an unrelated fixture.
   *
   * The denominator is the five most recent completed seasons available for
   * the target competition. When the target season is unknown, the five most
   * recent seasons in the team's own history are used as the reference window.
   * Transition rows are returned as provenance only: an aggregate source
   * season is not silently counted as full match-level history.
   */
  async getTeamHistoricalCoverage(teamId: string, targetSeason?: string, windowSize = 5): Promise<{
    teamId: string;
    seasonsExpected: number;
    seasonsAvailable: number;
    coveragePercent: number;
    seasons: string[];
    transitionHistory: any[];
    activeTransition: any | null;
  }> {
    const result = await this.getTeamHistoricalCoverageBatch([teamId], targetSeason, windowSize);
    return result[teamId];
  }

  async getTeamHistoricalCoverageBatch(teamIds: string[], targetSeason?: string, windowSize = 5) {
    const ids = [...new Set((teamIds ?? []).map((id) => String(id).trim()).filter(Boolean))].sort();
    if (ids.length === 0) return {};
    // Team order must not duplicate the shared read; callers receive isolated objects.
    this.teamHistoricalCoverageCache ??= new ShortReadCache();
    const value = await this.teamHistoricalCoverageCache.get(
      JSON.stringify([ids, targetSeason ?? null, windowSize]),
      () => this.loadTeamHistoricalCoverageBatch(ids, targetSeason, windowSize),
    );
    return structuredClone(value);
  }

  private async loadTeamHistoricalCoverageBatch(teamIds: string[], targetSeason?: string, windowSize = 5): Promise<Record<string, {
    teamId: string;
    seasonsExpected: number;
    seasonsAvailable: number;
    coveragePercent: number;
    seasons: string[];
    transitionHistory: any[];
    activeTransition: any | null;
  }>> {
    const ids = [...new Set((teamIds ?? []).map((id) => String(id).trim()).filter(Boolean))];
    if (ids.length === 0) return {};
    const placeholders = ids.map(() => '?').join(', ');
    const [matches, transitions] = await Promise.all([
      this.all(`
        SELECT home_team_id AS team_id, season
        FROM matches
        WHERE home_team_id IN (${placeholders})
          AND home_goals IS NOT NULL AND away_goals IS NOT NULL
          AND season IS NOT NULL AND TRIM(season) <> ''
        UNION
        SELECT away_team_id AS team_id, season
        FROM matches
        WHERE away_team_id IN (${placeholders})
          AND home_goals IS NOT NULL AND away_goals IS NOT NULL
          AND season IS NOT NULL AND TRIM(season) <> ''
      `, [...ids, ...ids]),
      this.all(`
        SELECT t.*, r.coverage_status AS source_reference_coverage_status,
               r.coverage_percent AS source_reference_coverage_percent
        FROM team_competition_transitions t
        LEFT JOIN source_season_reference r
          ON r.source_competition_id = t.source_competition_id
         AND r.source_season = t.source_season
        WHERE t.team_id IN (${placeholders})
        ORDER BY CAST(substr(t.destination_season, 1, 4) AS INTEGER) DESC,
                 COALESCE(t.transition_sequence, 0) DESC
      `, ids),
    ]);

    const normalizeSeason = (value: unknown): string => String(value ?? '').trim();
    const seasonStart = (value: string): number => {
      const match = value.match(/^(\d{4})/);
      return match ? Number(match[1]) : -Infinity;
    };
    const targetStart = targetSeason ? seasonStart(normalizeSeason(targetSeason)) : Infinity;
    return Object.fromEntries(ids.map((teamId) => {
      const teamTransitions = transitions.filter((row: any) => String(row.team_id) === teamId);
      const eligibleSeasons = [...new Set(matches
        .filter((row: any) => String(row.team_id) === teamId)
        .map((row: any) => normalizeSeason(row.season))
        .filter((season) => season && seasonStart(season) <= targetStart))]
        .sort((a, b) => seasonStart(b) - seasonStart(a))
        .slice(0, Math.max(1, windowSize));
      const expected = Math.max(1, windowSize);
      const available = eligibleSeasons.length;
      const activeTransition = teamTransitions.find((row: any) => {
        const destinationStart = seasonStart(normalizeSeason(row.destination_season));
        return destinationStart <= targetStart;
      }) ?? null;
      return [teamId, {
        teamId,
        seasonsExpected: expected,
        seasonsAvailable: available,
        coveragePercent: Number(((available / expected) * 100).toFixed(2)),
        seasons: eligibleSeasons,
        transitionHistory: teamTransitions,
        activeTransition,
      }];
    }));
  }

  async getLeagueSummaries(leagues: string[]): Promise<Array<{
    competition: string;
    matches: number;
    completedMatches: number;
    upcomingMatches: number;
    avgGoals: number;
    avgTotalShots: number | null;
    avgTotalCards: number | null;
    avgTotalFouls: number;
    xgCoveragePct: number;
    lastMatchDate: string | null;
  }>> {
    if (!Array.isArray(leagues) || leagues.length === 0) return [];
    const placeholders = leagues.map(() => '?').join(', ');

    const rows = await this.all(
      `
      SELECT
        competition,
        COUNT(*) AS matches,
        SUM(CASE WHEN home_goals IS NOT NULL AND away_goals IS NOT NULL THEN 1 ELSE 0 END) AS completed_matches,
        SUM(CASE WHEN datetime(date) >= datetime('now') THEN 1 ELSE 0 END) AS upcoming_matches,
        AVG(CASE WHEN home_goals IS NOT NULL AND away_goals IS NOT NULL THEN (home_goals + away_goals) END) AS avg_goals,
        AVG(CASE WHEN (typeof(home_shots) IN ('integer', 'real') AND home_shots >= 0 AND home_shots = CAST(home_shots AS INTEGER)) AND (typeof(away_shots) IN ('integer', 'real') AND away_shots >= 0 AND away_shots = CAST(away_shots AS INTEGER)) THEN (home_shots + away_shots) END) AS avg_total_shots,
        AVG(CASE WHEN (typeof(home_yellow_cards) IN ('integer', 'real') AND home_yellow_cards >= 0 AND home_yellow_cards = CAST(home_yellow_cards AS INTEGER)) AND (typeof(away_yellow_cards) IN ('integer', 'real') AND away_yellow_cards >= 0 AND away_yellow_cards = CAST(away_yellow_cards AS INTEGER)) AND (typeof(home_red_cards) IN ('integer', 'real') AND home_red_cards >= 0 AND home_red_cards = CAST(home_red_cards AS INTEGER)) AND (typeof(away_red_cards) IN ('integer', 'real') AND away_red_cards >= 0 AND away_red_cards = CAST(away_red_cards AS INTEGER)) THEN (home_yellow_cards + away_yellow_cards + 2 * (home_red_cards + away_red_cards)) END) AS avg_total_cards,
        AVG(CASE WHEN home_fouls IS NOT NULL AND away_fouls IS NOT NULL THEN (home_fouls + away_fouls) END) AS avg_total_fouls,
        SUM(CASE WHEN home_xg IS NOT NULL AND away_xg IS NOT NULL THEN 1 ELSE 0 END) AS with_xg,
        MAX(date) AS last_match_date
      FROM matches
      WHERE competition IN (${placeholders})
      GROUP BY competition
    `,
      leagues
    );

    const byCompetition = new Map<string, any>();
    rows.forEach((r: any) => byCompetition.set(String(r.competition), r));

    return leagues.map((league) => {
      const r = byCompetition.get(league);
      if (!r) {
        return {
          competition: league,
          matches: 0,
          completedMatches: 0,
          upcomingMatches: 0,
          avgGoals: 0,
          avgTotalShots: null,
          avgTotalCards: null,
          avgTotalFouls: 0,
          xgCoveragePct: 0,
          lastMatchDate: null,
        };
      }

      const matches = Number(r.matches ?? 0);
      const withXg = Number(r.with_xg ?? 0);
      return {
        competition: league,
        matches,
        completedMatches: Number(r.completed_matches ?? 0),
        upcomingMatches: Number(r.upcoming_matches ?? 0),
        avgGoals: Number(Number(r.avg_goals ?? 0).toFixed(2)),
        avgTotalShots: r.avg_total_shots == null ? null : Number(Number(r.avg_total_shots).toFixed(2)),
        avgTotalCards: r.avg_total_cards == null ? null : Number(Number(r.avg_total_cards).toFixed(2)),
        avgTotalFouls: Number(Number(r.avg_total_fouls ?? 0).toFixed(2)),
        xgCoveragePct: matches > 0 ? Number(((withXg / matches) * 100).toFixed(2)) : 0,
        lastMatchDate: r.last_match_date ? String(r.last_match_date) : null,
      };
    });
  }

  async getPlayerCoverageByLeague(leagues: string[]): Promise<Record<string, {
    players: number;
    teamsWithPlayers: number;
    avgGamesPlayed: number;
  }>> {
    const out: Record<string, { players: number; teamsWithPlayers: number; avgGamesPlayed: number }> = {};
    leagues.forEach((league) => {
      out[league] = { players: 0, teamsWithPlayers: 0, avgGamesPlayed: 0 };
    });
    if (!isPlayerDataEnabled() || !Array.isArray(leagues) || leagues.length === 0) return out;

    const placeholders = leagues.map(() => '?').join(', ');
    const rows = await this.all(
      `
      SELECT
        t.competition AS competition,
        COUNT(DISTINCT p.player_id) AS players,
        COUNT(DISTINCT p.team_id) AS teams_with_players,
        AVG(p.games_played) AS avg_games_played
      FROM players p
      INNER JOIN teams t ON t.team_id = p.team_id
      WHERE t.competition IN (${placeholders})
        AND p.is_available = 1
      GROUP BY t.competition
    `,
      leagues
    );

    for (const row of rows) {
      const comp = String(row.competition ?? '');
      if (!out[comp]) continue;
      out[comp] = {
        players: Number(row.players ?? 0),
        teamsWithPlayers: Number(row.teams_with_players ?? 0),
        avgGamesPlayed: Number(Number(row.avg_games_played ?? 0).toFixed(2)),
      };
    }

    return out;
  }

  async getMatchById(matchId: string): Promise<any | null> {
    return this.get('SELECT * FROM matches WHERE match_id = ?', [matchId]);
  }

  /** Results-only refresh never changes kickoff, team identities or existing final scores. */
  async getRecentUnfinishedMatches(filters: { from: string; to: string; competitions: string[]; limit: number }): Promise<any[]> {
    const allowed = ['Serie A', 'Premier League', 'La Liga', 'Bundesliga', 'Ligue 1'];
    const competitions = [...new Set(filters.competitions)].filter((value) => allowed.includes(value));
    if (!competitions.length || !Number.isFinite(Date.parse(filters.from)) || !Number.isFinite(Date.parse(filters.to))) return [];
    const limit = Math.max(1, Math.min(200, Math.trunc(filters.limit) || 200));
    return this.all(`SELECT match_id,home_team_id,away_team_id,date,competition,season,source,source_match_id,home_goals,away_goals
      FROM matches WHERE source='understat' AND home_goals IS NULL AND away_goals IS NULL
      AND julianday(date)>=julianday(?) AND julianday(date)<=julianday(?)
      AND competition IN (${competitions.map(() => '?').join(',')})
      ORDER BY julianday(date),match_id LIMIT ?`, [filters.from, filters.to, ...competitions, limit]);
  }

  async applySupplementalFinalResult(input: {matchId:string;sourceRow:FootballDataRow;sourceUrl:string;observedAt:string;expectedKickoffAt:string}): Promise<{updated:boolean;reason?:string}> {
    const row = await this.getMatchById(input.matchId);
    const data = input.sourceRow;
    const codes: Record<string,string> = {'Serie A':'I1','Premier League':'E0','La Liga':'SP1','Bundesliga':'D1','Ligue 1':'F1'};
    const year = Number(String(row?.season || '').slice(0,4));
    const expectedUrl = `https://www.football-data.co.uk/mmz4281/${String(year).slice(-2)}${String(year+1).slice(-2)}/${codes[row?.competition]}.csv`;
    if (!row || !codes[row.competition] || !Number.isInteger(year) || row.date !== input.expectedKickoffAt || input.sourceUrl !== expectedUrl
      || !Number.isFinite(Date.parse(input.observedAt)) || Date.parse(input.observedAt) > Date.now()
      || Date.parse(row.date) >= Date.parse(input.observedAt) || data.date !== row.date.slice(0,10)
      || canonicalTeamName(data.homeTeam) !== canonicalTeamName(row.home_team_name)
      || canonicalTeamName(data.awayTeam) !== canonicalTeamName(row.away_team_name)
      || ![data.homeGoals,data.awayGoals].every(value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 30)) return {updated:false,reason:'supplemental_identity_or_score_invalid'};
    if (row.home_goals != null || row.away_goals != null) return {updated:false,reason:'result_already_present'};
    let raw: Record<string,unknown>; try { raw=JSON.parse(row.raw_json || '{}'); if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {updated:false,reason:'stored_source_unreadable'}; } catch { return {updated:false,reason:'stored_source_unreadable'}; }
    const evidence={...raw,resultObservation:{source:'football_data_csv',sourceUrl:input.sourceUrl,observedAt:input.observedAt,sourceRow:data}};
    const result=await this.execute('UPDATE matches SET home_goals=?,away_goals=?,raw_json=? WHERE match_id=? AND date=? AND home_team_id=? AND away_team_id=? AND competition=? AND season=? AND source IS ? AND source_match_id IS ? AND home_goals IS NULL AND away_goals IS NULL',
      [data.homeGoals,data.awayGoals,JSON.stringify(evidence),row.match_id,row.date,row.home_team_id,row.away_team_id,row.competition,row.season,row.source,row.source_match_id]);
    return {updated:Number(result.rowsAffected)>0};
  }

  async applyVerifiedFinalResult(input: VerifiedFinalMatchResult): Promise<{ updated: boolean; reason?: string }> {
    const observed = Date.parse(input.observedAt);
    const kickoff = Date.parse(input.expectedKickoffAt);
    const validXg = (value: number | undefined) => value === undefined || (Number.isFinite(value) && value >= 0);
    const sourceGoals = input.rawSource?.goals as { h?: unknown; a?: unknown } | undefined;
    const sourceScore = (value: unknown) => /^(0|[1-9]\d*)$/.test(String(value ?? '')) ? Number(value) : Number.NaN;
    if (input.source !== 'understat' || !Number.isSafeInteger(input.sourceMatchId) || input.sourceMatchId <= 0
      || !/(?:z|[+-]\d{2}:\d{2})$/i.test(input.observedAt) || !Number.isFinite(observed) || observed > Date.now()
      || !/(?:z|[+-]\d{2}:\d{2})$/i.test(input.expectedKickoffAt) || !Number.isFinite(kickoff) || kickoff > observed
      || ![input.homeGoals, input.awayGoals].every((value) => Number.isSafeInteger(value) && value >= 0)
      || !validXg(input.homeXg) || !validXg(input.awayXg)
      || input.rawSource?.isResult !== true || Number(input.rawSource.id) !== input.sourceMatchId
      || sourceScore(sourceGoals?.h) !== input.homeGoals || sourceScore(sourceGoals?.a) !== input.awayGoals) {
      return { updated: false, reason: 'invalid_verified_result' };
    }
    const row = await this.getMatchById(input.matchId);
    if (!row) return { updated: false, reason: 'match_not_found' };
    const sourceId = row.source_match_id ?? /^understat_([1-9]\d*)$/.exec(String(row.match_id))?.[1];
    if (row.source !== 'understat' || Number(sourceId) !== input.sourceMatchId
      || row.home_team_id !== input.expectedHomeTeamId || row.away_team_id !== input.expectedAwayTeamId
      || row.competition !== input.expectedCompetition || row.season !== input.expectedSeason
      || row.date !== input.expectedKickoffAt) return { updated: false, reason: 'fixture_changed' };
    if (row.home_goals != null || row.away_goals != null) return { updated: false, reason: 'result_already_present' };
    let previous: Record<string, unknown> = {};
    try {
      const decoded = JSON.parse(String(row.raw_json ?? '{}'));
      if (decoded && typeof decoded === 'object' && !Array.isArray(decoded)) previous = decoded;
    } catch { return { updated: false, reason: 'stored_source_unreadable' }; }
    if ('match' in previous && (!previous.match || typeof previous.match !== 'object' || Array.isArray(previous.match))) {
      return { updated: false, reason: 'stored_source_unreadable' };
    }
    const observation = { source: 'understat', observedAt: input.observedAt };
    const raw = previous.match && typeof previous.match === 'object'
      ? { ...previous, match: { ...previous.match, ...input.rawSource }, resultObservation: observation }
      : { ...previous, ...input.rawSource, resultObservation: observation };
    const result = await this.execute(`UPDATE matches SET home_goals=?,away_goals=?,
      home_xg=COALESCE(?,home_xg),away_xg=COALESCE(?,away_xg),raw_json=?
      WHERE match_id=? AND source='understat' AND home_team_id=? AND away_team_id=?
      AND competition=? AND season=? AND date=? AND home_goals IS NULL AND away_goals IS NULL
      AND COALESCE(raw_json,'')=COALESCE(?,'') AND COALESCE(CAST(source_match_id AS TEXT),'')=?`,
    [input.homeGoals, input.awayGoals, input.homeXg ?? null, input.awayXg ?? null, JSON.stringify(raw),
      input.matchId, input.expectedHomeTeamId, input.expectedAwayTeamId, input.expectedCompetition,
      input.expectedSeason, input.expectedKickoffAt, row.raw_json ?? null, String(row.source_match_id ?? '')]);
    return Number(result.rowsAffected) === 1 ? { updated: true } : { updated: false, reason: 'fixture_changed' };
  }

  async getMatchesByIds(matchIds: string[], chunkSize = GENERIC_WRITE_CHUNK_SIZE): Promise<any[]> {
    const ids = [...new Set((matchIds ?? []).map((id) => String(id).trim()).filter(Boolean))];
    if (ids.length === 0) return [];
    const safeChunkSize = Math.max(1, Math.min(Math.trunc(chunkSize) || GENERIC_WRITE_CHUNK_SIZE, GENERIC_WRITE_CHUNK_SIZE));
    const rows: any[] = [];
    for (let index = 0; index < ids.length; index += safeChunkSize) {
      const chunk = ids.slice(index, index + safeChunkSize);
      rows.push(...await this.all(
        `SELECT * FROM matches WHERE match_id IN (${chunk.map(() => '?').join(', ')})`,
        chunk,
      ));
    }
    return rows;
  }

  async getTeamScheduleInsights(
    teamId: string,
    referenceDate?: string
  ): Promise<{ lastPlayedAt: string | null; restDays: number | null; matchesInLast14Days: number; matchesInLast7Days: number }> {
    const refIso = String(referenceDate ?? '').trim();
    const targetIso = refIso || new Date().toISOString();
    const schedule = await this.get(
      `
      SELECT
        MAX(date) AS last_played_at,
        SUM(CASE WHEN datetime(date) >= datetime(?, '-14 days') THEN 1 ELSE 0 END) AS matches_14d,
        SUM(CASE WHEN datetime(date) >= datetime(?, '-7 days') THEN 1 ELSE 0 END) AS matches_7d
      FROM matches
      WHERE (home_team_id = ? OR away_team_id = ?)
        AND home_goals IS NOT NULL
        AND away_goals IS NOT NULL
        AND datetime(date) < datetime(?)
      `,
      [
        targetIso,
        targetIso,
        teamId,
        teamId,
        targetIso,
      ]
    );

    let restDays: number | null = null;
    const lastPlayedAt = String(schedule?.last_played_at ?? '').trim() || null;
    const targetDate = refIso ? new Date(refIso) : new Date();
    if (lastPlayedAt) {
      const prev = new Date(lastPlayedAt);
      if (!Number.isNaN(prev.getTime()) && !Number.isNaN(targetDate.getTime())) {
        restDays = Math.max(0, Math.round((targetDate.getTime() - prev.getTime()) / (1000 * 60 * 60 * 24)));
      }
    }

    return {
      lastPlayedAt,
      restDays,
      matchesInLast14Days: Number(schedule?.matches_14d ?? 0),
      matchesInLast7Days: Number(schedule?.matches_7d ?? 0),
    };
  }

  async getTeamScheduleInsightsBatch(
    teamIds: string[],
    referenceDate?: string,
  ): Promise<Record<string, { lastPlayedAt: string | null; restDays: number | null; matchesInLast14Days: number; matchesInLast7Days: number }>> {
    const ids = [...new Set((teamIds ?? []).map((id) => String(id).trim()).filter(Boolean))];
    if (ids.length === 0) return {};
    const refIso = String(referenceDate ?? '').trim();
    const targetIso = refIso || new Date().toISOString();
    const placeholders = ids.map(() => '?').join(', ');
    const rows = await this.all(
      `WITH team_matches AS (
         SELECT home_team_id AS team_id, date
         FROM matches
         WHERE home_team_id IN (${placeholders})
           AND home_goals IS NOT NULL AND away_goals IS NOT NULL
           AND datetime(date) < datetime(?)
         UNION ALL
         SELECT away_team_id AS team_id, date
         FROM matches
         WHERE away_team_id IN (${placeholders})
           AND home_goals IS NOT NULL AND away_goals IS NOT NULL
           AND datetime(date) < datetime(?)
       )
       SELECT team_id,
              MAX(date) AS last_played_at,
              SUM(CASE WHEN datetime(date) >= datetime(?, '-14 days') THEN 1 ELSE 0 END) AS matches_14d,
              SUM(CASE WHEN datetime(date) >= datetime(?, '-7 days') THEN 1 ELSE 0 END) AS matches_7d
       FROM team_matches
       GROUP BY team_id`,
      [...ids, targetIso, ...ids, targetIso, targetIso, targetIso],
    );
    const targetDate = refIso ? new Date(refIso) : new Date();
    const rowsByTeam = new Map(rows.map((row: any) => [String(row.team_id), row]));
    const out: Record<string, { lastPlayedAt: string | null; restDays: number | null; matchesInLast14Days: number; matchesInLast7Days: number }> = {};
    for (const teamId of ids) {
      const row: any = rowsByTeam.get(teamId);
      const lastPlayedAt = String(row?.last_played_at ?? '').trim() || null;
      let restDays: number | null = null;
      if (lastPlayedAt) {
        const previous = new Date(lastPlayedAt);
        if (!Number.isNaN(previous.getTime()) && !Number.isNaN(targetDate.getTime())) {
          restDays = Math.max(0, Math.round((targetDate.getTime() - previous.getTime()) / 86_400_000));
        }
      }
      out[teamId] = {
        lastPlayedAt,
        restDays,
        matchesInLast14Days: Number(row?.matches_14d ?? 0),
        matchesInLast7Days: Number(row?.matches_7d ?? 0),
      };
    }
    return out;
  }

  async findMatchByTeams(
    homeTeamName: string,
    awayTeamName: string,
    competition?: string,
    matchDate?: string
  ): Promise<any | null> {
    const home = String(homeTeamName ?? '').trim().toLowerCase();
    const away = String(awayTeamName ?? '').trim().toLowerCase();
    if (!home || !away) return null;

    let q = `
      SELECT *
      FROM matches
      WHERE lower(trim(home_team_name)) = ?
        AND lower(trim(away_team_name)) = ?
    `;
    const params: any[] = [home, away];

    if (competition && String(competition).trim()) {
      q += ' AND competition = ?';
      params.push(String(competition).trim());
    }

    if (matchDate) {
      q += ' AND ABS(julianday(date) - julianday(?)) <= 3';
      params.push(matchDate);
      q += ' ORDER BY ABS(julianday(date) - julianday(?)) ASC, datetime(date) DESC LIMIT 1';
      params.push(matchDate);
    } else {
      q += ' ORDER BY datetime(date) DESC LIMIT 1';
    }

    return this.get(q, params);
  }

  async findPlayedMatchByTeams(
    homeTeamName: string,
    awayTeamName: string,
    competition?: string,
    matchDate?: string
  ): Promise<any | null> {
    const home = String(homeTeamName ?? '').trim().toLowerCase();
    const away = String(awayTeamName ?? '').trim().toLowerCase();
    if (!home || !away) return null;

    let q = `
      SELECT *
      FROM matches
      WHERE lower(trim(home_team_name)) = ?
        AND lower(trim(away_team_name)) = ?
        AND home_goals IS NOT NULL
        AND away_goals IS NOT NULL
    `;
    const params: any[] = [home, away];

    if (competition && String(competition).trim()) {
      q += ' AND competition = ?';
      params.push(String(competition).trim());
    }

    if (matchDate) {
      q += ' AND ABS(julianday(date) - julianday(?)) <= 3';
      params.push(matchDate);
      q += ' ORDER BY ABS(julianday(date) - julianday(?)) ASC, datetime(date) DESC LIMIT 1';
      params.push(matchDate);
    } else {
      q += ' ORDER BY datetime(date) DESC LIMIT 1';
    }

    return this.get(q, params);
  }

  private parseOddsSnapshotRow(row: any): any | null {
    if (!row) return null;
    const parseJson = (value: unknown): any => {
      if (typeof value !== 'string' || value.trim() === '') return {};
      try {
        return JSON.parse(value);
      } catch {
        return {};
      }
    };

    const version = typeof row.market_mapping_version === 'string' ? row.market_mapping_version : LEGACY_ODDS_MAPPING;
    const fields = ['selected_odds_json', 'live_selected_odds_json', 'eurobet_odds_json',
      'estimated_odds_json', 'fallback_odds_json', 'all_bookmaker_odds_json'] as const;
    const cleaned: Record<string, any> = {};
    const quarantinedSelections: string[] = [];
    const safeRow = { ...row };
    for (const field of fields) {
      const result = quarantineLegacyShotTotals(parseJson(row[field]), version);
      cleaned[field] = result.value;
      quarantinedSelections.push(...result.selections.map((selection) => `${field}/${selection}`));
      if (typeof row[field] === 'string') safeRow[field] = JSON.stringify(result.value);
    }
    // Never present another bookmaker's prices as Eurobet; keep the stored row untouched.
    const misattributed = isMisattributedEurobetSource(row.source);
    if (misattributed) {
      cleaned.eurobet_odds_json = {};
      if (typeof row.eurobet_odds_json === 'string') safeRow.eurobet_odds_json = '{}';
      safeRow.source = UNATTRIBUTED_BULK_SOURCE;
    }
    return {
      ...safeRow,
      attributionQuarantine: misattributed
        ? { reason: 'eurobet_label_holds_other_bookmaker_prices', originalSource: row.source } : null,
      selectedOdds: cleaned.selected_odds_json,
      liveSelectedOdds: cleaned.live_selected_odds_json,
      eurobetOdds: cleaned.eurobet_odds_json,
      estimatedOdds: cleaned.estimated_odds_json,
      fallbackOdds: cleaned.fallback_odds_json,
      allBookmakerOdds: cleaned.all_bookmaker_odds_json,
      marketMappingVersion: version,
      oddsQuarantine: quarantinedSelections.length ? { reason: 'legacy_shots_total_unverified', selections: quarantinedSelections } : null,
      selectedBookmakerKey: typeof row.selected_bookmaker_key === 'string' ? row.selected_bookmaker_key : null,
      selectedBookmakerName: typeof row.selected_bookmaker_name === 'string' ? row.selected_bookmaker_name : null,
      marketsRequested: Array.isArray(parseJson(row.markets_requested_json)) ? parseJson(row.markets_requested_json) : [],
      usedFallbackBookmaker: Boolean(Number(row.used_fallback_bookmaker ?? 0)),
      usedSyntheticOdds: Boolean(Number(row.used_synthetic_odds ?? 0)),
      confidenceScore: row.confidence_score === null || row.confidence_score === undefined ? null : Number(row.confidence_score),
    };
  }

  private classifyHistoricalOddsSource(row: any): HistoricalOddsDetail['oddsSource'] {
    const source = String(row?.source ?? '').trim().toLowerCase();
    if (Boolean(row?.usedSyntheticOdds) || source.includes('model_estimated') || source.includes('synthetic')) {
      return 'synthetic';
    }
    if (source === 'odds_api' && !row?.usedFallbackBookmaker && this.hasSelectedBookmakerProvenance(row)) {
      return 'odds_api';
    }
    if (Boolean(row?.usedFallbackBookmaker) || source.includes('fallback')) {
      return 'fallback';
    }
    if (source.includes('odds_api')) return this.hasSelectedBookmakerProvenance(row) ? 'odds_api' : 'unknown';
    if (source.includes('eurobet')) return 'eurobet_scraper';
    return 'unknown';
  }

  private hasSelectedBookmakerProvenance(row: any): boolean {
    return Boolean(String(row?.selectedBookmakerName ?? row?.selected_bookmaker_name ?? '').trim());
  }

  private isHistoricalOddsSnapshotUsable(row: any): boolean {
    const source = String(row?.source ?? '').trim().toLowerCase();
    const classified = this.classifyHistoricalOddsSource(row);
    if (row?.usedFallbackBookmaker || row?.usedSyntheticOdds || source.includes('completion')) return false;
    if (classified !== 'odds_api' && classified !== 'eurobet_scraper') return false;
    if (source.includes('odds_api')) return this.hasSelectedBookmakerProvenance(row);
    // Legacy Eurobet scrapes identify the bookmaker through their source. If
    // explicit provenance is present, it must agree with that source.
    return [row?.selectedBookmakerKey, row?.selectedBookmakerName]
      .every((value) => !String(value ?? '').trim() || /^eurobet/i.test(String(value).trim()));
  }

  private historicalOddsTimestamp(value: unknown): number | null {
    const text = String(value ?? '').trim();
    const parts = text.match(/^(\d{4})-(\d{2})-(\d{2})[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?$/i);
    if (!parts) return null;
    const day = new Date(Date.UTC(Number(parts[1]), Number(parts[2]) - 1, Number(parts[3])));
    if (day.getUTCFullYear() !== Number(parts[1]) || day.getUTCMonth() + 1 !== Number(parts[2]) || day.getUTCDate() !== Number(parts[3])) return null;
    // SQLite datetime values without an offset are UTC, like the query's
    // datetime(captured_at) ordering; do not reinterpret them in local time.
    const iso = text.replace(' ', 'T');
    const parsed = Date.parse(/(?:Z|[+-]\d{2}:?\d{2})$/i.test(iso) ? iso : `${iso}Z`);
    return Number.isFinite(parsed) ? parsed : null;
  }

  private historicalOddsBookmaker(row: any): { key: string; name: string } {
    const legacyEurobet = String(row?.source ?? '').toLowerCase().includes('eurobet');
    const normalize = (value: unknown): string => String(value ?? '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
    return {
      key: normalize(row?.selectedBookmakerKey) || (legacyEurobet ? 'eurobet' : ''),
      name: normalize(row?.selectedBookmakerName) || (legacyEurobet ? 'eurobet' : ''),
    };
  }

  private historicalOddsSameBookmaker(left: any, right: any): boolean {
    const a = this.historicalOddsBookmaker(left);
    const b = this.historicalOddsBookmaker(right);
    const eurobetAlias = (value: string): boolean => /^eurobet(?:it)?$/.test(value);
    const same = (x: string, y: string): boolean => x === y || (eurobetAlias(x) && eurobetAlias(y));
    if (a.key && b.key && !same(a.key, b.key)) return false;
    return Boolean(a.name && b.name && same(a.name, b.name));
  }

  async saveOddsSnapshot(snapshot: {
    snapshotId: string;
    matchId?: string | null;
    oddsProviderMatchId?: string | null;
    competition?: string | null;
    homeTeamName: string;
    awayTeamName: string;
    commenceTime?: string | null;
    source: string;
    selectedOdds?: Record<string, number>;
    liveSelectedOdds?: Record<string, number>;
    eurobetOdds?: Record<string, number>;
    estimatedOdds?: Record<string, number>;
    fallbackOdds?: Record<string, number>;
    allBookmakerOdds?: Record<string, Record<string, number>>;
    selectedBookmakerKey?: string | null;
    selectedBookmakerName?: string | null;
    marketsRequested?: string[];
    usedFallbackBookmaker?: boolean;
    usedSyntheticOdds?: boolean;
    confidenceScore?: number | null;
    capturedAt?: string | Date;
  }): Promise<void> {
    await this.run(
      `INSERT INTO odds_snapshots (
        snapshot_id, match_id, odds_provider_match_id, competition, home_team_name, away_team_name,
        commence_time, source, selected_odds_json, live_selected_odds_json, eurobet_odds_json,
        estimated_odds_json, fallback_odds_json, all_bookmaker_odds_json, selected_bookmaker_key,
        selected_bookmaker_name, markets_requested_json,
        used_fallback_bookmaker, used_synthetic_odds, confidence_score, captured_at, market_mapping_version
      ) VALUES (
        :snapshotId, :matchId, :oddsProviderMatchId, :competition, :homeTeamName, :awayTeamName,
        :commenceTime, :source, :selectedOddsJson, :liveSelectedOddsJson, :eurobetOddsJson,
        :estimatedOddsJson, :fallbackOddsJson, :allBookmakerOddsJson, :selectedBookmakerKey,
        :selectedBookmakerName, :marketsRequestedJson,
        :usedFallbackBookmaker, :usedSyntheticOdds, :confidenceScore, :capturedAt, :marketMappingVersion
      )`,
      {
        snapshotId: snapshot.snapshotId,
        matchId: snapshot.matchId ?? null,
        oddsProviderMatchId: snapshot.oddsProviderMatchId ?? null,
        competition: snapshot.competition ?? null,
        homeTeamName: snapshot.homeTeamName,
        awayTeamName: snapshot.awayTeamName,
        commenceTime: snapshot.commenceTime ?? null,
        source: snapshot.source ?? 'unknown',
        selectedOddsJson: JSON.stringify(snapshot.selectedOdds ?? {}),
        liveSelectedOddsJson: JSON.stringify(snapshot.liveSelectedOdds ?? {}),
        eurobetOddsJson: JSON.stringify(snapshot.eurobetOdds ?? {}),
        estimatedOddsJson: JSON.stringify(snapshot.estimatedOdds ?? {}),
        fallbackOddsJson: JSON.stringify(snapshot.fallbackOdds ?? {}),
        allBookmakerOddsJson: JSON.stringify(snapshot.allBookmakerOdds ?? {}),
        selectedBookmakerKey: String(snapshot.selectedBookmakerKey ?? '').trim() || null,
        selectedBookmakerName: String(snapshot.selectedBookmakerName ?? '').trim() || null,
        marketsRequestedJson: JSON.stringify(snapshot.marketsRequested ?? []),
        usedFallbackBookmaker: snapshot.usedFallbackBookmaker ? 1 : 0,
        usedSyntheticOdds: snapshot.usedSyntheticOdds ? 1 : 0,
        marketMappingVersion: CURRENT_ODDS_MAPPING,
        confidenceScore: Number.isFinite(Number(snapshot.confidenceScore)) ? Number(snapshot.confidenceScore) : null,
        capturedAt: snapshot.capturedAt
          ? (snapshot.capturedAt instanceof Date ? snapshot.capturedAt.toISOString() : snapshot.capturedAt)
          : new Date().toISOString(),
      }
    );
  }

  async getLatestOddsSnapshotForMatch(matchId: string): Promise<any | null> {
    const row = await this.get(
      'SELECT * FROM odds_snapshots WHERE match_id = ? ORDER BY datetime(captured_at) DESC LIMIT 1',
      [matchId]
    );
    return this.parseOddsSnapshotRow(row);
  }

  async getLatestOddsSnapshotsForMatches(matchIds: string[]): Promise<Record<string, any>> {
    const ids = [...new Set((matchIds ?? []).map((id) => String(id).trim()).filter(Boolean))];
    if (ids.length === 0) return {};
    const rows = await this.all(
      `WITH requested(match_id) AS (VALUES ${ids.map(() => '(?)').join(', ')})
       SELECT snapshots.*
       FROM requested
       JOIN odds_snapshots snapshots ON snapshots.snapshot_id = (
         SELECT candidate.snapshot_id FROM odds_snapshots candidate
         WHERE candidate.match_id = requested.match_id
         ORDER BY datetime(candidate.captured_at) DESC, candidate.snapshot_id DESC
         LIMIT 1
       )`,
      ids,
    );
    return Object.fromEntries(rows.map((row) => [
      String(row.match_id),
      this.parseOddsSnapshotRow(row),
    ]));
  }

  async getLatestRealOddsSnapshotForMatch(matchId: string): Promise<any | null> {
    const row = await this.get(
      `SELECT * FROM odds_snapshots
       WHERE match_id = ?
         AND source = 'odds_api'
         AND COALESCE(used_fallback_bookmaker, 0) = 0
         AND COALESCE(used_synthetic_odds, 0) = 0
         AND trim(COALESCE(selected_bookmaker_name, '')) <> ''
       ORDER BY datetime(captured_at) DESC
       LIMIT 1`,
      [matchId]
    );
    return this.parseOddsSnapshotRow(row);
  }

  async findLatestOddsSnapshotByTeams(
    homeTeamName: string,
    awayTeamName: string,
    competition?: string,
    commenceTime?: string
  ): Promise<any | null> {
    const home = String(homeTeamName ?? '').trim().toLowerCase();
    const away = String(awayTeamName ?? '').trim().toLowerCase();
    if (!home || !away) return null;

    let q = `
      SELECT *
      FROM odds_snapshots
      WHERE lower(trim(home_team_name)) = ?
        AND lower(trim(away_team_name)) = ?
    `;
    const params: any[] = [home, away];

    if (competition && String(competition).trim()) {
      q += ' AND competition = ?';
      params.push(String(competition).trim());
    }

    if (commenceTime) {
      q += ' AND ABS(julianday(commence_time) - julianday(?)) <= 3';
      params.push(commenceTime);
      q += ' ORDER BY ABS(julianday(commence_time) - julianday(?)) ASC, datetime(captured_at) DESC LIMIT 1';
      params.push(commenceTime);
    } else {
      q += ' ORDER BY datetime(captured_at) DESC LIMIT 1';
    }

    const row = await this.get(q, params);
    return this.parseOddsSnapshotRow(row);
  }

  async getOddsSnapshots(filters?: { competition?: string; matchId?: string; limit?: number }): Promise<any[]> {
    let q = 'SELECT * FROM odds_snapshots WHERE 1=1';
    const params: any[] = [];
    if (filters?.competition) {
      q += ' AND competition = ?';
      params.push(filters.competition);
    }
    if (filters?.matchId) {
      q += ' AND match_id = ?';
      params.push(filters.matchId);
    }
    q += ' ORDER BY datetime(captured_at) ASC';
    if (Number.isFinite(Number(filters?.limit))) {
      q += ' LIMIT ?';
      params.push(Math.max(1, Math.min(Math.trunc(Number(filters?.limit)), 5000)));
    }
    const rows = await this.all(q, params);
    return rows.map((row) => this.parseOddsSnapshotRow(row)).filter(Boolean);
  }

  async getHistoricalOddsMap(filters?: { competition?: string; season?: string }): Promise<Record<string, Record<string, number>>> {
    const detailMap = await this.getHistoricalOddsDetailMap(filters);
    return Object.entries(detailMap).reduce((acc, [matchId, detail]) => {
      if (Object.keys(detail.odds).length > 0) acc[matchId] = detail.odds;
      return acc;
    }, {} as Record<string, Record<string, number>>);
  }

  async getHistoricalOddsDetailMap(filters?: { competition?: string; season?: string }): Promise<Record<string, HistoricalOddsDetail>> {
    // Calibration consumes the selected price sheet and provenance, not every
    // bookmaker payload, synthetic completion or requested-market diagnostic.
    let q = `
      SELECT os.match_id, os.source, os.selected_odds_json, os.live_selected_odds_json,
        os.eurobet_odds_json, os.selected_bookmaker_key, os.selected_bookmaker_name,
        os.used_fallback_bookmaker, os.used_synthetic_odds, os.captured_at, os.market_mapping_version,
        m.date AS match_date
      FROM odds_snapshots os
      INNER JOIN matches m ON m.match_id = os.match_id
      WHERE m.home_goals IS NOT NULL
        AND m.away_goals IS NOT NULL
    `;
    const params: any[] = [];
    if (filters?.competition) {
      q += ' AND m.competition = ?';
      params.push(filters.competition);
    }
    if (filters?.season) {
      const rawSeason = filters.season.trim();
      if (rawSeason.length > 0) {
        const seasonVariants = Array.from(new Set([
          rawSeason,
          rawSeason.includes('/') ? rawSeason.replace('/', '-') : rawSeason,
          rawSeason.includes('-') ? rawSeason.replace('-', '/') : rawSeason,
        ]));
        if (seasonVariants.length === 1) {
          q += ' AND m.season = ?';
          params.push(seasonVariants[0]);
        } else {
          q += ` AND m.season IN (${seasonVariants.map(() => '?').join(', ')})`;
          params.push(...seasonVariants);
        }
      }
    }
    q += ' ORDER BY datetime(os.captured_at) DESC';

    const rows = (await this.all(q, params))
      .map((row) => this.parseOddsSnapshotRow(row))
      .filter(Boolean);

    const normalizeOdds = (value: unknown): Record<string, number> => {
      const normalized: Record<string, number> = {};
      if (!value || typeof value !== 'object') return normalized;
      for (const [selection, odd] of Object.entries(value as Record<string, unknown>)) {
        const n = Number(odd);
        if (Number.isFinite(n) && n > 1) normalized[selection] = Number(n.toFixed(2));
      }
      return normalized;
    };

    const rowsByMatch = new Map<string, any[]>();
    for (const row of rows) {
      const matchId = String(row.match_id ?? '').trim();
      if (!matchId) continue;
      const bucket = rowsByMatch.get(matchId) ?? [];
      bucket.push(row);
      rowsByMatch.set(matchId, bucket);
    }

    const out: Record<string, HistoricalOddsDetail> = {};
    for (const [matchId, matchRows] of rowsByMatch) {
      const kickoffMs = this.historicalOddsTimestamp(matchRows[0]?.match_date);
      if (kickoffMs === null) continue;
      const realOdds = (row: any): Record<string, number> => {
        const live = normalizeOdds(row.liveSelectedOdds);
        if (Object.keys(live).length > 0) return live;
        const eurobet = String(row.source ?? '').toLowerCase().includes('eurobet')
          ? normalizeOdds(row.eurobetOdds) : {};
        return Object.keys(eurobet).length > 0 ? eurobet : normalizeOdds(row.selectedOdds);
      };
      const candidates = matchRows.filter((row) => !row.attributionQuarantine && this.isHistoricalOddsSnapshotUsable(row)
        && this.historicalOddsTimestamp(row.captured_at) !== null
        && Object.keys(realOdds(row)).length > 0)
        .sort((a, b) => this.historicalOddsTimestamp(b.captured_at)! - this.historicalOddsTimestamp(a.captured_at)!);
      // No decision timestamp is recorded: use the latest real quote known
      // strictly before kickoff, never a later snapshot or a merged legacy map.
      const selectedRow = candidates.find((row) => this.historicalOddsTimestamp(row.captured_at)! < kickoffMs);
      if (!selectedRow) continue;
      const normalized = realOdds(selectedRow);
      const entryMs = this.historicalOddsTimestamp(selectedRow.captured_at)!;
      const closingRow = candidates.find((row) => this.historicalOddsSameBookmaker(selectedRow, row)
        && this.historicalOddsTimestamp(row.captured_at)! >= entryMs
        && this.historicalOddsTimestamp(row.captured_at)! <= kickoffMs);
      const closingOdds = closingRow ? realOdds(closingRow) : {};

      out[matchId] = {
        odds: normalized,
        oddsSource: this.classifyHistoricalOddsSource(selectedRow),
        snapshotSource: String(selectedRow.source ?? '').trim() || null,
        selectedBookmakerKey: String(selectedRow.selectedBookmakerKey ?? '').trim() || null,
        selectedBookmakerName: String(selectedRow.selectedBookmakerName ?? '').trim() || null,
        capturedAt: String(selectedRow.captured_at ?? '').trim() || null,
        closingOdds,
        closingCapturedAt: closingRow ? String(closingRow.captured_at ?? '').trim() || null : null,
        closingSource: closingRow ? String(closingRow.source ?? '').trim() || null : null,
        closingBookmakerKey: closingRow ? String(closingRow.selectedBookmakerKey ?? '').trim() || null : null,
        closingBookmakerName: closingRow ? String(closingRow.selectedBookmakerName ?? '').trim() || null : null,
        closingRejectedReason: closingRow ? null : 'missing_closing_odds',
        usedFallbackBookmaker: Boolean(selectedRow.usedFallbackBookmaker),
        usedSyntheticOdds: Boolean(selectedRow.usedSyntheticOdds),
      };
    }
    return out;
  }

  /**
   * Quote di mercato football-data (apertura+chiusura) da matches.fd_odds_json,
   * nel formato HistoricalOddsDetail per il backtest. Apertura = quota "giocata"
   * (`odds`), chiusura = `closingOdds` (source `football_data`). Copre 1X2 + O/U
   * 2.5. Usato come fallback dove non c'e' uno snapshot Eurobet reale.
   */
  async getFootballDataHistoricalOddsMap(filters?: { competition?: string; season?: string }): Promise<Record<string, HistoricalOddsDetail>> {
    let q = `SELECT match_id, fd_odds_json FROM matches
      WHERE fd_odds_json IS NOT NULL AND home_goals IS NOT NULL AND away_goals IS NOT NULL`;
    const params: any[] = [];
    if (filters?.competition) { q += ' AND competition = ?'; params.push(filters.competition); }
    if (filters?.season) {
      const s = filters.season.trim();
      if (s) {
        const variants = Array.from(new Set([s, s.replace('/', '-'), s.replace('-', '/')]));
        q += ` AND season IN (${variants.map(() => '?').join(', ')})`;
        params.push(...variants);
      }
    }
    const norm = (v: unknown): Record<string, number> => {
      const out: Record<string, number> = {};
      if (v && typeof v === 'object') {
        for (const [k, o] of Object.entries(v as Record<string, unknown>)) {
          const n = Number(o);
          if (Number.isFinite(n) && n > 1) out[k] = Number(n.toFixed(2));
        }
      }
      return out;
    };
    const out: Record<string, HistoricalOddsDetail> = {};
    for (const row of await this.all(q, params)) {
      const matchId = String(row.match_id ?? '').trim();
      if (!matchId) continue;
      let parsed: any;
      try { parsed = JSON.parse(String(row.fd_odds_json)); } catch { continue; }
      const opening = norm(parsed?.opening);
      const closing = norm(parsed?.closing);
      if (Object.keys(opening).length === 0) continue;
      out[matchId] = {
        odds: opening,
        oddsSource: 'unknown',
        snapshotSource: 'football_data',
        capturedAt: null,
        closingOdds: closing,
        closingCapturedAt: null,
        closingSource: Object.keys(closing).length > 0 ? 'football_data' : null,
        closingRejectedReason: Object.keys(closing).length > 0 ? null : 'missing_closing_odds',
        usedFallbackBookmaker: false,
        usedSyntheticOdds: false,
      };
    }
    return out;
  }

  async getOddsArchiveStats(filters?: { competition?: string }): Promise<any> {
    const rows = await this.getOddsSnapshots({ competition: filters?.competition });
    const totalSnapshots = rows.length;
    const byMatch = new Map<string, any[]>();
    const byCompetition = new Map<string, { snapshots: number; matches: Set<string> }>();
    const sourceBreakdown: Record<string, number> = {};
    let withRealOdds = 0;
    let withSyntheticCompletion = 0;
    let withEurobetPure = 0;

    for (const row of rows) {
      const matchId = String(row.match_id ?? '').trim() || `unlinked_${row.snapshot_id}`;
      const competition = String(row.competition ?? 'unknown');
      const matchBucket = byMatch.get(matchId) ?? [];
      matchBucket.push(row);
      byMatch.set(matchId, matchBucket);

      const comp = byCompetition.get(competition) ?? { snapshots: 0, matches: new Set<string>() };
      comp.snapshots++;
      comp.matches.add(matchId);
      byCompetition.set(competition, comp);

      const source = String(row.source ?? 'unknown');
      sourceBreakdown[source] = (sourceBreakdown[source] ?? 0) + 1;

      if (Object.keys(row.liveSelectedOdds ?? {}).length > 0 || Object.keys(row.eurobetOdds ?? {}).length > 0) withRealOdds++;
      if (row.usedSyntheticOdds) withSyntheticCompletion++;
      if (!row.usedFallbackBookmaker && !row.usedSyntheticOdds && Object.keys(row.eurobetOdds ?? {}).length > 0) withEurobetPure++;
    }

    const earliest = rows[0]?.captured_at ?? null;
    const latest = rows[rows.length - 1]?.captured_at ?? null;
    const matchesWithMultipleSnapshots = Array.from(byMatch.values()).filter((items) => items.length >= 2).length;

    return {
      totalSnapshots,
      matchesCovered: byMatch.size,
      matchesWithMultipleSnapshots,
      realOddsSnapshots: withRealOdds,
      syntheticCompletionSnapshots: withSyntheticCompletion,
      eurobetPureSnapshots: withEurobetPure,
      earliestCapturedAt: earliest,
      latestCapturedAt: latest,
      sourceBreakdown,
      byCompetition: Array.from(byCompetition.entries()).map(([competition, data]) => ({
        competition,
        snapshots: data.snapshots,
        matchesCovered: data.matches.size,
      })),
    };
  }

  async getUserBetClvReport(userId: string): Promise<any> {
    const bets = (await this.getBets(userId)).filter(
      (bet: any) => String(bet.data_quality ?? 'pre_fix').trim().toLowerCase() === 'post_fix'
    );
    const relevantBets = bets.filter((bet: any) => String(bet.match_id ?? '').trim());
    if (relevantBets.length === 0) {
      return {
        trackedBets: 0,
        betsWithClosingLine: 0,
        avgClvPct: 0,
        positiveClvRate: 0,
        recent: [],
      };
    }

    const matchIds = Array.from(new Set(relevantBets.map((bet: any) => String(bet.match_id))));
    const placeholders = matchIds.map(() => '?').join(', ');
    const rows = (await this.all(
      `SELECT * FROM odds_snapshots WHERE match_id IN (${placeholders}) ORDER BY datetime(captured_at) ASC`,
      matchIds
    )).map((row) => this.parseOddsSnapshotRow(row)).filter(Boolean);

    const byMatch = new Map<string, any[]>();
    for (const row of rows) {
      const matchId = String(row.match_id ?? '').trim();
      if (!matchId) continue;
      const bucket = byMatch.get(matchId) ?? [];
      bucket.push(row);
      byMatch.set(matchId, bucket);
    }

    const recent = relevantBets.map((bet: any) => {
      const matchId = String(bet.match_id ?? '').trim();
      const selection = String(bet.selection ?? '').trim();
      const placedOdds = Number(bet.odds ?? 0);
      const snapshots = byMatch.get(matchId) ?? [];
      const extractReal = (snapshot: any): number | null => {
        const candidate = Number(snapshot?.liveSelectedOdds?.[selection] ?? snapshot?.eurobetOdds?.[selection]);
        return Number.isFinite(candidate) && candidate > 1 ? Number(candidate.toFixed(2)) : null;
      };
      const openingOdds = snapshots.length > 0 ? extractReal(snapshots[0]) : null;
      const closingOdds = snapshots.length > 0 ? extractReal(snapshots[snapshots.length - 1]) : null;
      const clvPct =
        Number.isFinite(placedOdds) && placedOdds > 1 && Number.isFinite(Number(closingOdds)) && Number(closingOdds) > 1
          ? Number((((placedOdds / Number(closingOdds)) - 1) * 100).toFixed(2))
          : null;
      return {
        betId: String(bet.bet_id ?? ''),
        matchId,
        selection,
        marketName: String(bet.market_name ?? ''),
        status: String(bet.status ?? ''),
        placedOdds: Number.isFinite(placedOdds) ? Number(placedOdds.toFixed(2)) : null,
        openingOdds,
        closingOdds,
        clvPct,
        dataQuality: String(bet.data_quality ?? 'pre_fix'),
        source: String(bet.source ?? 'unknown'),
      };
    });

    const withClv = recent.filter((row) => Number.isFinite(Number(row.clvPct)));
    const avgClvPct = withClv.length > 0
      ? Number((withClv.reduce((sum, row) => sum + Number(row.clvPct ?? 0), 0) / withClv.length).toFixed(2))
      : 0;
    const positiveClvRate = withClv.length > 0
      ? Number(((withClv.filter((row) => Number(row.clvPct ?? 0) > 0).length / withClv.length) * 100).toFixed(2))
      : 0;

    return {
      trackedBets: recent.length,
      betsWithClosingLine: withClv.length,
      avgClvPct,
      positiveClvRate,
      recent: recent.slice(0, 20),
    };
  }

  async saveLearningReview(matchId: string, competition: string | null | undefined, review: any): Promise<void> {
    const normalizedMatchId = String(matchId ?? '').trim();
    if (!normalizedMatchId) return;

    await this.run(
      `
      INSERT INTO learning_reviews (match_id, competition, review_type, review_json)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(match_id) DO UPDATE SET
        competition = excluded.competition,
        review_type = excluded.review_type,
        review_json = excluded.review_json,
        updated_at = datetime('now')
      `,
      [
        normalizedMatchId,
        competition ? String(competition) : null,
        String(review?.reviewType ?? 'no_actionable_signal'),
        JSON.stringify(review ?? {}),
      ]
    );
  }

  async saveLearningReviews(rows: Array<{
    matchId: string;
    competition?: string | null;
    review: any;
  }>): Promise<void> {
    const normalized = rows.filter((row) => String(row.matchId ?? '').trim());
    if (normalized.length === 0) return;
    await this.initPromise;
    await this.db.batch(normalized.map((row) => ({
      sql: `INSERT INTO learning_reviews (match_id, competition, review_type, review_json)
        VALUES (:matchId, :competition, :reviewType, :reviewJson)
        ON CONFLICT(match_id) DO UPDATE SET
          competition = excluded.competition,
          review_type = excluded.review_type,
          review_json = excluded.review_json,
          updated_at = datetime('now')`,
      args: {
        matchId: String(row.matchId).trim(),
        competition: row.competition ? String(row.competition) : null,
        reviewType: String(row.review?.reviewType ?? 'no_actionable_signal'),
        reviewJson: JSON.stringify(row.review ?? {}),
      },
    })), 'write');
  }

  async getLearningReview(matchId: string): Promise<any | null> {
    const row = await this.get('SELECT * FROM learning_reviews WHERE match_id = ?', [matchId]);
    if (!row) return null;
    let review: any = {};
    try {
      review = JSON.parse(String(row.review_json ?? '{}'));
    } catch {
      review = {};
    }
    return {
      matchId: String(row.match_id ?? ''),
      competition: row.competition ?? null,
      reviewType: String(row.review_type ?? 'no_actionable_signal'),
      savedAt: row.saved_at ?? null,
      updatedAt: row.updated_at ?? null,
      review,
    };
  }

  async getLearningReviewsByMatchIds(matchIds: string[]): Promise<Record<string, any>> {
    const ids = [...new Set((matchIds ?? []).map((id) => String(id).trim()).filter(Boolean))];
    if (ids.length === 0) return {};
    const rows = await this.all(
      `SELECT * FROM learning_reviews WHERE match_id IN (${ids.map(() => '?').join(', ')})`,
      ids,
    );
    return Object.fromEntries(rows.map((row: any) => {
      let review: any = {};
      try { review = JSON.parse(String(row.review_json ?? '{}')); } catch { review = {}; }
      return [String(row.match_id), {
        matchId: String(row.match_id ?? ''),
        competition: row.competition ?? null,
        reviewType: String(row.review_type ?? 'no_actionable_signal'),
        savedAt: row.saved_at ?? null,
        updatedAt: row.updated_at ?? null,
        review,
      }];
    }));
  }

  async getLearningReviews(filters?: { competition?: string; limit?: number }): Promise<any[]> {
    let q = 'SELECT * FROM learning_reviews WHERE 1=1';
    const params: any[] = [];
    if (filters?.competition) {
      q += ' AND competition = ?';
      params.push(filters.competition);
    }
    q += ' ORDER BY datetime(updated_at) DESC';
    if (Number.isFinite(Number(filters?.limit))) {
      q += ' LIMIT ?';
      params.push(Math.max(1, Math.min(Math.trunc(Number(filters?.limit)), 500)));
    }

    const rows = await this.all(q, params);
    return rows.map((row: any) => {
      let review: any = {};
      try {
        review = JSON.parse(String(row.review_json ?? '{}'));
      } catch {
        review = {};
      }
      return {
        matchId: String(row.match_id ?? ''),
        competition: row.competition ?? null,
        reviewType: String(row.review_type ?? 'no_actionable_signal'),
        savedAt: row.saved_at ?? null,
        updatedAt: row.updated_at ?? null,
        review,
      };
    });
  }

  async getLearningReviewStats(filters?: { competition?: string; limit?: number }): Promise<any> {
    const parsed = await this.getLearningReviews({ competition: filters?.competition });

    const byType = parsed.reduce((acc, row) => {
      acc[row.reviewType] = Number(acc[row.reviewType] ?? 0) + 1;
      return acc;
    }, {} as Record<string, number>);

    const totalReviews = parsed.length;
    const actionableReviews = parsed.filter((row) => row.reviewType !== 'no_actionable_signal').length;
    const missedWinningSelections = parsed.filter((row) => row.review?.missedWinningSelection).length;
    const recentLimit = Math.max(1, Math.min(Number(filters?.limit ?? 12), 50));

    return {
      totalReviews,
      actionableReviews,
      missedWinningSelections,
      reviewTypeBreakdown: byType,
      recentReviews: parsed.slice(0, recentLimit).map((row) => ({
        matchId: row.matchId,
        competition: row.competition,
        reviewType: row.reviewType,
        headline: String(row.review?.headline ?? ''),
        humanSummary: String(row.review?.humanSummary ?? ''),
        lessons: Array.isArray(row.review?.lessons) ? row.review.lessons.slice(0, 3) : [],
        updatedAt: row.updatedAt,
      })),
    };
  }

  async getUpcomingMatches(filters?: { competition?: string; season?: string; limit?: number; unbounded?: boolean; nowIso?: string; untilIso?: string; includeStartedWithoutResult?: boolean }): Promise<any[]> {
    const parsedNow = Date.parse(String(filters?.nowIso ?? ''));
    const nowMs = Number.isFinite(parsedNow) ? parsedNow : Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const toleranceMs = 5 * 60 * 1000;
    const earliestMs = filters?.includeStartedWithoutResult ? nowMs - 72 * 60 * 60 * 1000 : nowMs;
    let q = `
      SELECT ${MATCH_LIST_COLUMNS}
      FROM matches
      WHERE date >= ?
        AND home_goals IS NULL
        AND away_goals IS NULL
    `;
    const params: any[] = [filters?.includeStartedWithoutResult ? new Date(earliestMs).toISOString() : nowIso];

    const parsedUntil = Date.parse(String(filters?.untilIso ?? ''));
    if (Number.isFinite(parsedUntil)) {
      q += ' AND date <= ?';
      params.push(new Date(parsedUntil).toISOString());
    }

    if (filters?.competition) {
      q += ' AND competition = ?';
      params.push(filters.competition);
    }

    if (filters?.season) {
      const rawSeason = filters.season.trim();
      if (rawSeason.length > 0) {
        const seasonVariants = Array.from(
          new Set([
            rawSeason,
            rawSeason.includes('/') ? rawSeason.replace('/', '-') : rawSeason,
            rawSeason.includes('-') ? rawSeason.replace('-', '/') : rawSeason,
          ])
        );

        if (seasonVariants.length === 1) {
          q += ' AND season = ?';
          params.push(seasonVariants[0]);
        } else {
          q += ` AND season IN (${seasonVariants.map(() => '?').join(', ')})`;
          params.push(...seasonVariants);
        }
      }
    }

    const requestedLimit = Number(filters?.limit ?? 380);
    const safeLimit = Number.isFinite(requestedLimit)
      ? Math.max(1, Math.min(Math.trunc(requestedLimit), 1000))
      : 380;
    const queryLimit = Math.max(safeLimit, Math.min(safeLimit * 4, 2000));
    q += ' ORDER BY date ASC';
    if (!filters?.unbounded) { q += ' LIMIT ?'; params.push(queryLimit); }

    const rows = await this.all(q, params);
    return rows
      .map((row) => ({ row, timestamp: Date.parse(String(row?.date ?? '')) }))
      .filter(({ row, timestamp }) =>
        Number.isFinite(timestamp)
        && timestamp >= earliestMs - (filters?.includeStartedWithoutResult ? 0 : toleranceMs)
        && row?.home_goals === null
        && row?.away_goals === null
      )
      .sort((left, right) => left.timestamp - right.timestamp)
      .slice(0, filters?.unbounded ? undefined : safeLimit)
      .map(({ row }) => row);
  }

  async updateMatchKickoff(matchId: string, kickoffIso: string): Promise<void> {
    const id = String(matchId ?? '').trim();
    const timestamp = Date.parse(String(kickoffIso ?? ''));
    if (!id || !Number.isFinite(timestamp)) {
      throw new Error('Invalid matchId or kickoffIso for updateMatchKickoff');
    }

    await this.run(
      'UPDATE matches SET date = ? WHERE match_id = ?',
      [new Date(timestamp).toISOString(), id]
    );
    this.markTeamAveragesDirty([...this.teamAverageLoads.keys()]);
  }

  async getRecentCompletedMatches(filters?: { competition?: string; season?: string; limit?: number }): Promise<any[]> {
    let q = `
      SELECT ${MATCH_LIST_COLUMNS}
      FROM matches
      WHERE home_goals IS NOT NULL
        AND away_goals IS NOT NULL
    `;
    const params: any[] = [];

    if (filters?.competition) {
      q += ' AND competition = ?';
      params.push(filters.competition);
    }

    if (filters?.season) {
      const rawSeason = filters.season.trim();
      if (rawSeason.length > 0) {
        const seasonVariants = Array.from(
          new Set([
            rawSeason,
            rawSeason.includes('/') ? rawSeason.replace('/', '-') : rawSeason,
            rawSeason.includes('-') ? rawSeason.replace('-', '/') : rawSeason,
          ])
        );

        if (seasonVariants.length === 1) {
          q += ' AND season = ?';
          params.push(seasonVariants[0]);
        } else {
          q += ` AND season IN (${seasonVariants.map(() => '?').join(', ')})`;
          params.push(...seasonVariants);
        }
      }
    }

    const requestedLimit = Number(filters?.limit ?? 80);
    const safeLimit = Number.isFinite(requestedLimit)
      ? Math.max(1, Math.min(Math.trunc(requestedLimit), 300))
      : 80;

    q += ' ORDER BY date DESC LIMIT ?';
    params.push(safeLimit);

    return this.all(q, params);
  }

  async getRecentCompletedMatchesForTeam(
    teamId: string,
    beforeDate: string,
    limit = 5,
  ): Promise<any[]> {
    return this.all(
      `SELECT ${MATCH_LIST_COLUMNS}, raw_json
       FROM matches
       WHERE (home_team_id = ? OR away_team_id = ?)
         AND home_goals IS NOT NULL AND away_goals IS NOT NULL
         AND datetime(date) < datetime(?)
       ORDER BY datetime(date) DESC
       LIMIT ?`,
      [teamId, teamId, beforeDate, Math.max(1, Math.min(Math.trunc(limit), 20))],
    );
  }

  async fillMatchReferee(matchId: string, referee: string): Promise<boolean> {
    const clean = String(referee ?? '').trim();
    if (!clean) return false;
    const result = await this.execute(
      `UPDATE matches SET referee = COALESCE(NULLIF(TRIM(referee), ''), ?)
       WHERE match_id = ? AND (referee IS NULL OR TRIM(referee) = '')`,
      [clean, matchId],
    );
    return Number(result.rowsAffected ?? 0) > 0;
  }

  async countCompletedMatches(competition: string, season: string): Promise<number> {
    const rawSeason = String(season ?? '').trim();
    const variants = [...new Set([
      rawSeason, rawSeason.replace('/', '-'), rawSeason.replace('-', '/'),
    ])];
    const row = await this.get(
      `SELECT COUNT(*) AS completed_count FROM matches
       WHERE competition = ? AND season IN (${variants.map(() => '?').join(', ')})
         AND home_goals IS NOT NULL AND away_goals IS NOT NULL`,
      [competition, ...variants],
    );
    return Number(row?.completed_count ?? 0);
  }

  async getLastMatchDate(competition: string, season: string): Promise<string | null> {
    const row = await this.get(
      `
      SELECT MAX(date) AS last_date
      FROM matches
      WHERE competition = ?
        AND season = ?
        AND home_goals IS NOT NULL
    `,
      [competition, season]
    );

    if (!row || !row.last_date) return null;
    return String(row.last_date).substring(0, 10);
  }

  async getLastMatchDates(competitions: string[], season: string): Promise<Record<string, string | null>> {
    const normalized = [...new Set((competitions ?? []).map((value) => String(value).trim()).filter(Boolean))];
    const result = Object.fromEntries(normalized.map((competition) => [competition, null])) as Record<string, string | null>;
    if (normalized.length === 0) return result;
    const rows = await this.all(
      `SELECT competition, MAX(date) AS last_date
       FROM matches
       WHERE competition IN (${normalized.map(() => '?').join(', ')})
         AND season = ?
         AND home_goals IS NOT NULL
       GROUP BY competition`,
      [...normalized, season],
    );
    for (const row of rows) {
      const competition = String(row.competition ?? '');
      if (competition in result) {
        result[competition] = row.last_date ? String(row.last_date).substring(0, 10) : null;
      }
    }
    return result;
  }

  // ==================== TEAMS ====================

  async upsertTeam(team: any): Promise<void> {
    const has = (key: string): boolean => Object.prototype.hasOwnProperty.call(team ?? {}, key);
    const existing = team?.teamId ? await this.getTeam(team.teamId) : null;
    const pick = <T>(key: string, currentValue: T | null | undefined, fallback: T): T | null => {
      if (has(key)) return (team[key] ?? null) as T | null;
      if (currentValue !== undefined) return (currentValue ?? null) as T | null;
      return fallback;
    };

    await this.run(
      `
      INSERT INTO teams (
        team_id, name, short_name, country, competition,
        attack_strength, defence_strength,
        avg_home_shots, avg_away_shots, avg_home_shots_ot, avg_away_shots_ot,
        avg_home_xg, avg_away_xg,
        avg_yellow_cards, avg_red_cards, avg_fouls,
        avg_home_corners, avg_away_corners,
        shots_suppression,
        source_team_id, team_stats_json,
        last_updated
      ) VALUES (
        :teamId, :name, :shortName, :country, :competition,
        :attack, :defence,
        :homeShots, :awayShots, :homeShotsOT, :awayShotsOT,
        :homeXG, :awayXG,
        :yellowCards, :redCards, :fouls,
        :homeCorners, :awayCorners,
        :shotsSuppression,
        :sourceTeamId, :teamStatsJson,
        datetime('now')
      )
      ON CONFLICT(team_id) DO UPDATE SET
        name = excluded.name,
        short_name = excluded.short_name,
        country = excluded.country,
        competition = excluded.competition,
        attack_strength = excluded.attack_strength,
        defence_strength = excluded.defence_strength,
        avg_home_shots = excluded.avg_home_shots,
        avg_away_shots = excluded.avg_away_shots,
        avg_home_shots_ot = excluded.avg_home_shots_ot,
        avg_away_shots_ot = excluded.avg_away_shots_ot,
        avg_home_xg = excluded.avg_home_xg,
        avg_away_xg = excluded.avg_away_xg,
        avg_yellow_cards = excluded.avg_yellow_cards,
        avg_red_cards = excluded.avg_red_cards,
        avg_fouls = excluded.avg_fouls,
        avg_home_corners = excluded.avg_home_corners,
        avg_away_corners = excluded.avg_away_corners,
        shots_suppression = excluded.shots_suppression,
        source_team_id = excluded.source_team_id,
        team_stats_json = excluded.team_stats_json,
        last_updated = datetime('now')
    `,
      {
        teamId: team.teamId,
        name: pick('name', existing?.name, String(team.teamId)),
        shortName: pick('shortName', existing?.short_name, null as string | null),
        country: pick('country', existing?.country, null as string | null),
        competition: pick('competition', existing?.competition, null as string | null),
        attack: pick('attackStrength', existing?.attack_strength, 0.0),
        defence: pick('defenceStrength', existing?.defence_strength, 0.0),
        homeShots: pick('avgHomeShots', existing?.avg_home_shots, 12.1),
        awayShots: pick('avgAwayShots', existing?.avg_away_shots, 10.4),
        homeShotsOT: pick('avgHomeShotsOT', existing?.avg_home_shots_ot, 4.8),
        awayShotsOT: pick('avgAwayShotsOT', existing?.avg_away_shots_ot, 3.9),
        homeXG: pick('avgHomeXG', existing?.avg_home_xg, null as number | null),
        awayXG: pick('avgAwayXG', existing?.avg_away_xg, null as number | null),
        yellowCards: pick('avgYellowCards', existing?.avg_yellow_cards, 1.9),
        redCards: pick('avgRedCards', existing?.avg_red_cards, 0.11),
        fouls: pick('avgFouls', existing?.avg_fouls, 11.2),
        homeCorners: pick('avgHomeCorners', existing?.avg_home_corners, 5.5),
        awayCorners: pick('avgAwayCorners', existing?.avg_away_corners, 4.5),
        shotsSuppression: pick('shotsSuppression', existing?.shots_suppression, 1.0),
        sourceTeamId: pick('sourceTeamId', existing?.source_team_id, null as number | null),
        teamStatsJson: pick('teamStatsJson', existing?.team_stats_json, null as string | null),
      }
    );
  }

  async updateTeamModelStrengths(teamId: string, attackStrength: number, defenceStrength: number): Promise<void> {
    await this.run(
      `UPDATE teams
       SET attack_strength = ?, defence_strength = ?, last_updated = datetime('now')
       WHERE team_id = ?`,
      [attackStrength, defenceStrength, teamId],
    );
  }

  async updateTeamModelStrengthsBatch(rows: Array<{
    teamId: string;
    attackStrength: number;
    defenceStrength: number;
  }>): Promise<void> {
    if (rows.length === 0) return;
    await this.db.batch(rows.map((row) => ({
      sql: `UPDATE teams
        SET attack_strength = :attackStrength,
            defence_strength = :defenceStrength,
            last_updated = datetime('now')
        WHERE team_id = :teamId`,
      args: row,
    })), 'write');
  }

  async getTeams(competition?: string): Promise<any[]> {
    if (competition) return this.all('SELECT * FROM teams WHERE competition = ?', [competition]);
    return this.all('SELECT * FROM teams');
  }

  async getTeamsByCompetition(competition: string): Promise<any[]> {
    return this.getTeams(competition);
  }

  async getTeam(teamId: string): Promise<any | null> {
    return this.get('SELECT * FROM teams WHERE team_id = ?', [teamId]);
  }

  async getTeamsByIds(teamIds: string[]): Promise<any[]> {
    const ids = [...new Set((teamIds ?? []).map((id) => String(id).trim()).filter(Boolean))];
    if (ids.length === 0) return [];
    return this.all(
      `SELECT * FROM teams WHERE team_id IN (${ids.map(() => '?').join(', ')})`,
      ids,
    );
  }

  async getTeamStatsJson(teamId: string): Promise<Record<string, any>> {
    const row = await this.get('SELECT team_stats_json FROM teams WHERE team_id = ?', [teamId]);
    return this.parseJsonObject(row?.team_stats_json);
  }

  async recomputeTeamAverages(teamId: string): Promise<void> {
    await this.recomputeTeamAveragesBatch([teamId]);
  }

  // Only running loads need invalidation. No versions or cached team ids are
  // retained after completion, and callers still share unchanged snapshots.
  markTeamAveragesDirty(teamIds: string[]): void {
    this.teamHistoricalCoverageCache?.clear();
    for (const value of teamIds) {
      const id = String(value ?? '').trim();
      if (this.teamAverageLoads.has(id)) this.dirtyTeamAverageLoads.add(id);
    }
  }

  markAllTeamAveragesDirty(): void {
    this.markTeamAveragesDirty([...this.teamAverageLoads.keys()]);
  }

  async recomputeTeamAveragesBatch(teamIds: string[]): Promise<void> {
    const ids = [...new Set(teamIds.map((id) => String(id ?? '').trim()).filter(Boolean))];
    const pending = ids.map((id) => this.teamAverageLoads.get(id)).filter(
      (load): load is Promise<void> => Boolean(load),
    );
    const freshIds = ids.filter((id) => !this.teamAverageLoads.has(id));
    if (freshIds.length === 0) {
      await Promise.all(pending);
      return;
    }
    const load: Promise<void> = (async () => {
      try {
        let nextIds = freshIds;
        do {
          for (const id of nextIds) this.dirtyTeamAverageLoads.delete(id);
          await this.loadTeamAveragesBatch(nextIds);
          // A match import can commit after these aggregates were read but
          // before they were written. Repeat only the affected teams before
          // resolving any joined caller, so an older write cannot win the race.
          nextIds = freshIds.filter((id) => this.dirtyTeamAverageLoads.has(id));
        } while (nextIds.length > 0);
      } finally {
        // Clean up in the same continuation as the final dirty check: a new
        // write must never join a resolved load awaiting a separate finally.
        for (const id of freshIds) {
          if (this.teamAverageLoads.get(id) === load) {
            this.teamAverageLoads.delete(id);
            this.dirtyTeamAverageLoads.delete(id);
          }
        }
      }
    })();
    for (const id of freshIds) this.teamAverageLoads.set(id, load);
    await Promise.all([...pending, load]);
  }

  private async loadTeamAveragesBatch(teamIds: string[]): Promise<void> {
    await this.initPromise;
    const DECAY_PER_DAY = 0.005;
    // Bound IN parameters and write transaction size for large history imports.
    for (let offset = 0; offset < teamIds.length; offset += 100) {
      const ids = teamIds.slice(offset, offset + 100);
      const placeholders = ids.map(() => '?').join(', ');
      const [teams, homes, aways, recent] = await Promise.all([
        this.getTeamsByIds(ids),
        this.all(`SELECT home_team_id AS team_id,
        SUM(CASE WHEN (typeof(home_shots) IN ('integer', 'real') AND home_shots >= 0 AND home_shots = CAST(home_shots AS INTEGER)) THEN home_shots * EXP(-${DECAY_PER_DAY} * (julianday('now') - julianday(date))) END) /
        NULLIF(SUM(CASE WHEN (typeof(home_shots) IN ('integer', 'real') AND home_shots >= 0 AND home_shots = CAST(home_shots AS INTEGER)) THEN EXP(-${DECAY_PER_DAY} * (julianday('now') - julianday(date))) END), 0) AS avg_shots,
        SUM(CASE WHEN (typeof(home_shots_on_target) IN ('integer', 'real') AND home_shots_on_target >= 0 AND home_shots_on_target = CAST(home_shots_on_target AS INTEGER)) THEN home_shots_on_target * EXP(-${DECAY_PER_DAY} * (julianday('now') - julianday(date))) END) /
        NULLIF(SUM(CASE WHEN (typeof(home_shots_on_target) IN ('integer', 'real') AND home_shots_on_target >= 0 AND home_shots_on_target = CAST(home_shots_on_target AS INTEGER)) THEN EXP(-${DECAY_PER_DAY} * (julianday('now') - julianday(date))) END), 0) AS avg_shots_ot,
        SUM(CASE WHEN home_xg IS NOT NULL THEN home_xg * EXP(-${DECAY_PER_DAY} * (julianday('now') - julianday(date))) END) /
        NULLIF(SUM(CASE WHEN home_xg IS NOT NULL THEN EXP(-${DECAY_PER_DAY} * (julianday('now') - julianday(date))) END), 0) AS avg_xg,
        SUM(CASE WHEN (typeof(away_shots) IN ('integer', 'real') AND away_shots >= 0 AND away_shots = CAST(away_shots AS INTEGER)) THEN away_shots * EXP(-${DECAY_PER_DAY} * (julianday('now') - julianday(date))) END) /
        NULLIF(SUM(CASE WHEN (typeof(away_shots) IN ('integer', 'real') AND away_shots >= 0 AND away_shots = CAST(away_shots AS INTEGER)) THEN EXP(-${DECAY_PER_DAY} * (julianday('now') - julianday(date))) END), 0) AS avg_shots_conceded,
        SUM(CASE WHEN (typeof(home_yellow_cards) IN ('integer', 'real') AND home_yellow_cards >= 0 AND home_yellow_cards = CAST(home_yellow_cards AS INTEGER)) THEN home_yellow_cards * EXP(-${DECAY_PER_DAY} * (julianday('now') - julianday(date))) END) /
        NULLIF(SUM(CASE WHEN (typeof(home_yellow_cards) IN ('integer', 'real') AND home_yellow_cards >= 0 AND home_yellow_cards = CAST(home_yellow_cards AS INTEGER)) THEN EXP(-${DECAY_PER_DAY} * (julianday('now') - julianday(date))) END), 0) AS avg_yellow,
        SUM(CASE WHEN (typeof(home_red_cards) IN ('integer', 'real') AND home_red_cards >= 0 AND home_red_cards = CAST(home_red_cards AS INTEGER)) THEN home_red_cards * EXP(-${DECAY_PER_DAY} * (julianday('now') - julianday(date))) END) /
        NULLIF(SUM(CASE WHEN (typeof(home_red_cards) IN ('integer', 'real') AND home_red_cards >= 0 AND home_red_cards = CAST(home_red_cards AS INTEGER)) THEN EXP(-${DECAY_PER_DAY} * (julianday('now') - julianday(date))) END), 0) AS avg_red,
        SUM(CASE WHEN home_fouls IS NOT NULL THEN home_fouls * EXP(-${DECAY_PER_DAY} * (julianday('now') - julianday(date))) END) /
        NULLIF(SUM(CASE WHEN home_fouls IS NOT NULL THEN EXP(-${DECAY_PER_DAY} * (julianday('now') - julianday(date))) END), 0) AS avg_fouls,
        SUM(CASE WHEN home_corners IS NOT NULL THEN home_corners * EXP(-${DECAY_PER_DAY} * (julianday('now') - julianday(date))) END) /
        NULLIF(SUM(CASE WHEN home_corners IS NOT NULL THEN EXP(-${DECAY_PER_DAY} * (julianday('now') - julianday(date))) END), 0) AS avg_corners,
        SUM(CASE WHEN away_corners IS NOT NULL THEN away_corners * EXP(-${DECAY_PER_DAY} * (julianday('now') - julianday(date))) END) /
        NULLIF(SUM(CASE WHEN away_corners IS NOT NULL THEN EXP(-${DECAY_PER_DAY} * (julianday('now') - julianday(date))) END), 0) AS avg_corners_conceded,
        AVG(home_possession * 1.0) AS avg_possession,
        AVG(CASE WHEN (typeof(home_shots) IN ('integer', 'real') AND home_shots >= 0 AND home_shots = CAST(home_shots AS INTEGER)) THEN home_shots * home_shots * 1.0 END) - AVG(CASE WHEN (typeof(home_shots) IN ('integer', 'real') AND home_shots >= 0 AND home_shots = CAST(home_shots AS INTEGER)) THEN home_shots * 1.0 END) * AVG(CASE WHEN (typeof(home_shots) IN ('integer', 'real') AND home_shots >= 0 AND home_shots = CAST(home_shots AS INTEGER)) THEN home_shots * 1.0 END) AS var_shots,
        AVG(CASE WHEN (typeof(home_shots_on_target) IN ('integer', 'real') AND home_shots_on_target >= 0 AND home_shots_on_target = CAST(home_shots_on_target AS INTEGER)) THEN home_shots_on_target * home_shots_on_target * 1.0 END) - AVG(CASE WHEN (typeof(home_shots_on_target) IN ('integer', 'real') AND home_shots_on_target >= 0 AND home_shots_on_target = CAST(home_shots_on_target AS INTEGER)) THEN home_shots_on_target * 1.0 END) * AVG(CASE WHEN (typeof(home_shots_on_target) IN ('integer', 'real') AND home_shots_on_target >= 0 AND home_shots_on_target = CAST(home_shots_on_target AS INTEGER)) THEN home_shots_on_target * 1.0 END) AS var_shots_ot,
        AVG(CASE WHEN (typeof(home_yellow_cards) IN ('integer', 'real') AND home_yellow_cards >= 0 AND home_yellow_cards = CAST(home_yellow_cards AS INTEGER)) THEN home_yellow_cards * home_yellow_cards * 1.0 END) - AVG(CASE WHEN (typeof(home_yellow_cards) IN ('integer', 'real') AND home_yellow_cards >= 0 AND home_yellow_cards = CAST(home_yellow_cards AS INTEGER)) THEN home_yellow_cards * 1.0 END) * AVG(CASE WHEN (typeof(home_yellow_cards) IN ('integer', 'real') AND home_yellow_cards >= 0 AND home_yellow_cards = CAST(home_yellow_cards AS INTEGER)) THEN home_yellow_cards * 1.0 END) AS var_yellow,
        AVG(home_fouls * home_fouls * 1.0) - AVG(home_fouls * 1.0) * AVG(home_fouls * 1.0) AS var_fouls,
        SUM(EXP(-${DECAY_PER_DAY} * (julianday('now') - julianday(date)))) AS total_weight,
        COUNT(*) AS n,
        SUM(CASE WHEN (typeof(home_shots) IN ('integer', 'real') AND home_shots >= 0 AND home_shots = CAST(home_shots AS INTEGER)) THEN 1 ELSE 0 END) AS count_shots,
        SUM(CASE WHEN (typeof(home_shots_on_target) IN ('integer', 'real') AND home_shots_on_target >= 0 AND home_shots_on_target = CAST(home_shots_on_target AS INTEGER)) THEN 1 ELSE 0 END) AS count_shots_ot,
        SUM(CASE WHEN (typeof(home_yellow_cards) IN ('integer', 'real') AND home_yellow_cards >= 0 AND home_yellow_cards = CAST(home_yellow_cards AS INTEGER)) THEN 1 ELSE 0 END) AS count_yellow,
        SUM(CASE WHEN (typeof(home_red_cards) IN ('integer', 'real') AND home_red_cards >= 0 AND home_red_cards = CAST(home_red_cards AS INTEGER)) THEN 1 ELSE 0 END) AS count_red,
        SUM(CASE WHEN (typeof(home_yellow_cards) IN ('integer', 'real') AND home_yellow_cards >= 0 AND home_yellow_cards = CAST(home_yellow_cards AS INTEGER)) THEN EXP(-${DECAY_PER_DAY} * (julianday('now') - julianday(date))) END) AS weight_yellow,
        SUM(CASE WHEN (typeof(home_red_cards) IN ('integer', 'real') AND home_red_cards >= 0 AND home_red_cards = CAST(home_red_cards AS INTEGER)) THEN EXP(-${DECAY_PER_DAY} * (julianday('now') - julianday(date))) END) AS weight_red,
        SUM(CASE WHEN (typeof(away_shots) IN ('integer', 'real') AND away_shots >= 0 AND away_shots = CAST(away_shots AS INTEGER)) THEN EXP(-${DECAY_PER_DAY} * (julianday('now') - julianday(date))) END) AS weight_shots_conceded,
        SUM(CASE WHEN (typeof(home_shots) IN ('integer', 'real') AND home_shots >= 0 AND home_shots = CAST(home_shots AS INTEGER)) AND (typeof(home_shots_on_target) IN ('integer', 'real') AND home_shots_on_target >= 0 AND home_shots_on_target = CAST(home_shots_on_target AS INTEGER)) THEN home_shots END) AS paired_shots,
        SUM(CASE WHEN (typeof(home_shots) IN ('integer', 'real') AND home_shots >= 0 AND home_shots = CAST(home_shots AS INTEGER)) AND (typeof(home_shots_on_target) IN ('integer', 'real') AND home_shots_on_target >= 0 AND home_shots_on_target = CAST(home_shots_on_target AS INTEGER)) THEN home_shots_on_target END) AS paired_shots_ot,
        SUM(CASE WHEN (typeof(home_shots) IN ('integer', 'real') AND home_shots >= 0 AND home_shots = CAST(home_shots AS INTEGER)) THEN home_shots END) AS total_shots,
        SUM(CASE WHEN (typeof(home_shots_on_target) IN ('integer', 'real') AND home_shots_on_target >= 0 AND home_shots_on_target = CAST(home_shots_on_target AS INTEGER)) THEN home_shots_on_target END) AS total_shots_ot,
        SUM(COALESCE(home_xg, 0)) AS total_xg,
        SUM(COALESCE(away_xg, 0)) AS total_xga,
        SUM(COALESCE(home_fouls, 0)) AS total_fouls_committed,
        SUM(COALESCE(away_fouls, 0)) AS total_fouls_drawn,
        COUNT(home_fouls) AS count_fouls_committed,
        COUNT(away_fouls) AS count_fouls_drawn,
        SUM(CASE WHEN (typeof(home_yellow_cards) IN ('integer', 'real') AND home_yellow_cards >= 0 AND home_yellow_cards = CAST(home_yellow_cards AS INTEGER)) THEN home_yellow_cards END) AS total_yellow,
        SUM(CASE WHEN (typeof(home_red_cards) IN ('integer', 'real') AND home_red_cards >= 0 AND home_red_cards = CAST(home_red_cards AS INTEGER)) THEN home_red_cards END) AS total_red,
        SUM(COALESCE(home_corners, 0)) AS total_corners
      FROM matches
      WHERE home_team_id IN (${placeholders}) AND home_goals IS NOT NULL
      GROUP BY home_team_id`, ids),
        this.all(`SELECT away_team_id AS team_id,
        SUM(CASE WHEN (typeof(away_shots) IN ('integer', 'real') AND away_shots >= 0 AND away_shots = CAST(away_shots AS INTEGER)) THEN away_shots * EXP(-${DECAY_PER_DAY} * (julianday('now') - julianday(date))) END) /
        NULLIF(SUM(CASE WHEN (typeof(away_shots) IN ('integer', 'real') AND away_shots >= 0 AND away_shots = CAST(away_shots AS INTEGER)) THEN EXP(-${DECAY_PER_DAY} * (julianday('now') - julianday(date))) END), 0) AS avg_shots,
        SUM(CASE WHEN (typeof(away_shots_on_target) IN ('integer', 'real') AND away_shots_on_target >= 0 AND away_shots_on_target = CAST(away_shots_on_target AS INTEGER)) THEN away_shots_on_target * EXP(-${DECAY_PER_DAY} * (julianday('now') - julianday(date))) END) /
        NULLIF(SUM(CASE WHEN (typeof(away_shots_on_target) IN ('integer', 'real') AND away_shots_on_target >= 0 AND away_shots_on_target = CAST(away_shots_on_target AS INTEGER)) THEN EXP(-${DECAY_PER_DAY} * (julianday('now') - julianday(date))) END), 0) AS avg_shots_ot,
        SUM(CASE WHEN away_xg IS NOT NULL THEN away_xg * EXP(-${DECAY_PER_DAY} * (julianday('now') - julianday(date))) END) /
        NULLIF(SUM(CASE WHEN away_xg IS NOT NULL THEN EXP(-${DECAY_PER_DAY} * (julianday('now') - julianday(date))) END), 0) AS avg_xg,
        SUM(CASE WHEN (typeof(home_shots) IN ('integer', 'real') AND home_shots >= 0 AND home_shots = CAST(home_shots AS INTEGER)) THEN home_shots * EXP(-${DECAY_PER_DAY} * (julianday('now') - julianday(date))) END) /
        NULLIF(SUM(CASE WHEN (typeof(home_shots) IN ('integer', 'real') AND home_shots >= 0 AND home_shots = CAST(home_shots AS INTEGER)) THEN EXP(-${DECAY_PER_DAY} * (julianday('now') - julianday(date))) END), 0) AS avg_shots_conceded,
        SUM(CASE WHEN (typeof(away_yellow_cards) IN ('integer', 'real') AND away_yellow_cards >= 0 AND away_yellow_cards = CAST(away_yellow_cards AS INTEGER)) THEN away_yellow_cards * EXP(-${DECAY_PER_DAY} * (julianday('now') - julianday(date))) END) /
        NULLIF(SUM(CASE WHEN (typeof(away_yellow_cards) IN ('integer', 'real') AND away_yellow_cards >= 0 AND away_yellow_cards = CAST(away_yellow_cards AS INTEGER)) THEN EXP(-${DECAY_PER_DAY} * (julianday('now') - julianday(date))) END), 0) AS avg_yellow,
        SUM(CASE WHEN (typeof(away_red_cards) IN ('integer', 'real') AND away_red_cards >= 0 AND away_red_cards = CAST(away_red_cards AS INTEGER)) THEN away_red_cards * EXP(-${DECAY_PER_DAY} * (julianday('now') - julianday(date))) END) /
        NULLIF(SUM(CASE WHEN (typeof(away_red_cards) IN ('integer', 'real') AND away_red_cards >= 0 AND away_red_cards = CAST(away_red_cards AS INTEGER)) THEN EXP(-${DECAY_PER_DAY} * (julianday('now') - julianday(date))) END), 0) AS avg_red,
        SUM(CASE WHEN away_fouls IS NOT NULL THEN away_fouls * EXP(-${DECAY_PER_DAY} * (julianday('now') - julianday(date))) END) /
        NULLIF(SUM(CASE WHEN away_fouls IS NOT NULL THEN EXP(-${DECAY_PER_DAY} * (julianday('now') - julianday(date))) END), 0) AS avg_fouls,
        SUM(CASE WHEN away_corners IS NOT NULL THEN away_corners * EXP(-${DECAY_PER_DAY} * (julianday('now') - julianday(date))) END) /
        NULLIF(SUM(CASE WHEN away_corners IS NOT NULL THEN EXP(-${DECAY_PER_DAY} * (julianday('now') - julianday(date))) END), 0) AS avg_corners,
        SUM(CASE WHEN home_corners IS NOT NULL THEN home_corners * EXP(-${DECAY_PER_DAY} * (julianday('now') - julianday(date))) END) /
        NULLIF(SUM(CASE WHEN home_corners IS NOT NULL THEN EXP(-${DECAY_PER_DAY} * (julianday('now') - julianday(date))) END), 0) AS avg_corners_conceded,
        AVG(away_possession * 1.0) AS avg_possession,
        AVG(CASE WHEN (typeof(away_shots) IN ('integer', 'real') AND away_shots >= 0 AND away_shots = CAST(away_shots AS INTEGER)) THEN away_shots * away_shots * 1.0 END) - AVG(CASE WHEN (typeof(away_shots) IN ('integer', 'real') AND away_shots >= 0 AND away_shots = CAST(away_shots AS INTEGER)) THEN away_shots * 1.0 END) * AVG(CASE WHEN (typeof(away_shots) IN ('integer', 'real') AND away_shots >= 0 AND away_shots = CAST(away_shots AS INTEGER)) THEN away_shots * 1.0 END) AS var_shots,
        AVG(CASE WHEN (typeof(away_shots_on_target) IN ('integer', 'real') AND away_shots_on_target >= 0 AND away_shots_on_target = CAST(away_shots_on_target AS INTEGER)) THEN away_shots_on_target * away_shots_on_target * 1.0 END) - AVG(CASE WHEN (typeof(away_shots_on_target) IN ('integer', 'real') AND away_shots_on_target >= 0 AND away_shots_on_target = CAST(away_shots_on_target AS INTEGER)) THEN away_shots_on_target * 1.0 END) * AVG(CASE WHEN (typeof(away_shots_on_target) IN ('integer', 'real') AND away_shots_on_target >= 0 AND away_shots_on_target = CAST(away_shots_on_target AS INTEGER)) THEN away_shots_on_target * 1.0 END) AS var_shots_ot,
        AVG(CASE WHEN (typeof(away_yellow_cards) IN ('integer', 'real') AND away_yellow_cards >= 0 AND away_yellow_cards = CAST(away_yellow_cards AS INTEGER)) THEN away_yellow_cards * away_yellow_cards * 1.0 END) - AVG(CASE WHEN (typeof(away_yellow_cards) IN ('integer', 'real') AND away_yellow_cards >= 0 AND away_yellow_cards = CAST(away_yellow_cards AS INTEGER)) THEN away_yellow_cards * 1.0 END) * AVG(CASE WHEN (typeof(away_yellow_cards) IN ('integer', 'real') AND away_yellow_cards >= 0 AND away_yellow_cards = CAST(away_yellow_cards AS INTEGER)) THEN away_yellow_cards * 1.0 END) AS var_yellow,
        AVG(away_fouls * away_fouls * 1.0) - AVG(away_fouls * 1.0) * AVG(away_fouls * 1.0) AS var_fouls,
        SUM(EXP(-${DECAY_PER_DAY} * (julianday('now') - julianday(date)))) AS total_weight,
        COUNT(*) AS n,
        SUM(CASE WHEN (typeof(away_shots) IN ('integer', 'real') AND away_shots >= 0 AND away_shots = CAST(away_shots AS INTEGER)) THEN 1 ELSE 0 END) AS count_shots,
        SUM(CASE WHEN (typeof(away_shots_on_target) IN ('integer', 'real') AND away_shots_on_target >= 0 AND away_shots_on_target = CAST(away_shots_on_target AS INTEGER)) THEN 1 ELSE 0 END) AS count_shots_ot,
        SUM(CASE WHEN (typeof(away_yellow_cards) IN ('integer', 'real') AND away_yellow_cards >= 0 AND away_yellow_cards = CAST(away_yellow_cards AS INTEGER)) THEN 1 ELSE 0 END) AS count_yellow,
        SUM(CASE WHEN (typeof(away_red_cards) IN ('integer', 'real') AND away_red_cards >= 0 AND away_red_cards = CAST(away_red_cards AS INTEGER)) THEN 1 ELSE 0 END) AS count_red,
        SUM(CASE WHEN (typeof(away_yellow_cards) IN ('integer', 'real') AND away_yellow_cards >= 0 AND away_yellow_cards = CAST(away_yellow_cards AS INTEGER)) THEN EXP(-${DECAY_PER_DAY} * (julianday('now') - julianday(date))) END) AS weight_yellow,
        SUM(CASE WHEN (typeof(away_red_cards) IN ('integer', 'real') AND away_red_cards >= 0 AND away_red_cards = CAST(away_red_cards AS INTEGER)) THEN EXP(-${DECAY_PER_DAY} * (julianday('now') - julianday(date))) END) AS weight_red,
        SUM(CASE WHEN (typeof(home_shots) IN ('integer', 'real') AND home_shots >= 0 AND home_shots = CAST(home_shots AS INTEGER)) THEN EXP(-${DECAY_PER_DAY} * (julianday('now') - julianday(date))) END) AS weight_shots_conceded,
        SUM(CASE WHEN (typeof(away_shots) IN ('integer', 'real') AND away_shots >= 0 AND away_shots = CAST(away_shots AS INTEGER)) AND (typeof(away_shots_on_target) IN ('integer', 'real') AND away_shots_on_target >= 0 AND away_shots_on_target = CAST(away_shots_on_target AS INTEGER)) THEN away_shots END) AS paired_shots,
        SUM(CASE WHEN (typeof(away_shots) IN ('integer', 'real') AND away_shots >= 0 AND away_shots = CAST(away_shots AS INTEGER)) AND (typeof(away_shots_on_target) IN ('integer', 'real') AND away_shots_on_target >= 0 AND away_shots_on_target = CAST(away_shots_on_target AS INTEGER)) THEN away_shots_on_target END) AS paired_shots_ot,
        SUM(CASE WHEN (typeof(away_shots) IN ('integer', 'real') AND away_shots >= 0 AND away_shots = CAST(away_shots AS INTEGER)) THEN away_shots END) AS total_shots,
        SUM(CASE WHEN (typeof(away_shots_on_target) IN ('integer', 'real') AND away_shots_on_target >= 0 AND away_shots_on_target = CAST(away_shots_on_target AS INTEGER)) THEN away_shots_on_target END) AS total_shots_ot,
        SUM(COALESCE(away_xg, 0)) AS total_xg,
        SUM(COALESCE(home_xg, 0)) AS total_xga,
        SUM(COALESCE(away_fouls, 0)) AS total_fouls_committed,
        SUM(COALESCE(home_fouls, 0)) AS total_fouls_drawn,
        COUNT(away_fouls) AS count_fouls_committed,
        COUNT(home_fouls) AS count_fouls_drawn,
        SUM(CASE WHEN (typeof(away_yellow_cards) IN ('integer', 'real') AND away_yellow_cards >= 0 AND away_yellow_cards = CAST(away_yellow_cards AS INTEGER)) THEN away_yellow_cards END) AS total_yellow,
        SUM(CASE WHEN (typeof(away_red_cards) IN ('integer', 'real') AND away_red_cards >= 0 AND away_red_cards = CAST(away_red_cards AS INTEGER)) THEN away_red_cards END) AS total_red,
        SUM(COALESCE(away_corners, 0)) AS total_corners
      FROM matches
      WHERE away_team_id IN (${placeholders}) AND home_goals IS NOT NULL
      GROUP BY away_team_id`, ids),
        this.all(`WITH team_matches AS (
        SELECT home_team_id AS team_id, date, CASE WHEN (typeof(home_shots) IN ('integer', 'real') AND home_shots >= 0 AND home_shots = CAST(home_shots AS INTEGER)) THEN home_shots END AS shots,
          CASE WHEN (typeof(home_shots_on_target) IN ('integer', 'real') AND home_shots_on_target >= 0 AND home_shots_on_target = CAST(home_shots_on_target AS INTEGER)) THEN home_shots_on_target END AS shots_ot, home_xg AS xg,
          home_goals AS goals_for, away_goals AS goals_against,
          home_fouls AS fouls, CASE WHEN (typeof(home_yellow_cards) IN ('integer', 'real') AND home_yellow_cards >= 0 AND home_yellow_cards = CAST(home_yellow_cards AS INTEGER)) THEN home_yellow_cards END AS yellow_cards, home_corners AS corners
        FROM matches WHERE home_team_id IN (${placeholders})
          AND home_goals IS NOT NULL AND away_goals IS NOT NULL
        UNION ALL
        SELECT away_team_id AS team_id, date, CASE WHEN (typeof(away_shots) IN ('integer', 'real') AND away_shots >= 0 AND away_shots = CAST(away_shots AS INTEGER)) THEN away_shots END AS shots,
          CASE WHEN (typeof(away_shots_on_target) IN ('integer', 'real') AND away_shots_on_target >= 0 AND away_shots_on_target = CAST(away_shots_on_target AS INTEGER)) THEN away_shots_on_target END AS shots_ot, away_xg AS xg,
          away_goals AS goals_for, home_goals AS goals_against,
          away_fouls AS fouls, CASE WHEN (typeof(away_yellow_cards) IN ('integer', 'real') AND away_yellow_cards >= 0 AND away_yellow_cards = CAST(away_yellow_cards AS INTEGER)) THEN away_yellow_cards END AS yellow_cards, away_corners AS corners
        FROM matches WHERE away_team_id IN (${placeholders})
          AND home_goals IS NOT NULL AND away_goals IS NOT NULL
      ), ranked AS (
        SELECT *, ROW_NUMBER() OVER (PARTITION BY team_id ORDER BY datetime(date) DESC) AS recent_rank
        FROM team_matches
      )
      SELECT * FROM ranked WHERE recent_rank <= 10 ORDER BY team_id, recent_rank`, [...ids, ...ids]),
      ]);
      const teamsById = new Map(teams.map((row: any) => [String(row.team_id), row]));
      const homesById = new Map(homes.map((row: any) => [String(row.team_id), row]));
      const awaysById = new Map(aways.map((row: any) => [String(row.team_id), row]));
      const recentById = new Map<string, any[]>();
      for (const row of recent) {
        const id = String(row.team_id);
        const rows = recentById.get(id) ?? [];
        rows.push(row);
        recentById.set(id, rows);
      }
      const updates = ids.map((id) => this.teamAverageUpdateStatement(
        id, teamsById.get(id), homesById.get(id), awaysById.get(id), recentById.get(id) ?? [],
      )).filter((statement): statement is { sql: string; args: SqlArgs } => statement !== null);
      if (updates.length > 0) await this.db.batch(updates, 'write');
    }
  }

  private teamAverageUpdateStatement(
    teamId: string, existingTeam: any, homeRows: any, awayRows: any, recentRows: any[],
  ): { sql: string; args: SqlArgs } | null {
    const safeAvgOrNull = (v: unknown): number | null => {
      if (v === null || v === undefined || v === '') return null;
      const n = Number(v);
      return Number.isFinite(n) ? n : null;
    };
    const safePreferredNumber = (...values: unknown[]): number | null => {
      for (const value of values) {
        const parsed = safeAvgOrNull(value);
        if (parsed !== null) return parsed;
      }
      return null;
    };
    const safeVarianceOrNull = (v: unknown): number | null => {
      const n = safeAvgOrNull(v);
      if (n === null) return null;
      return Math.max(0, n);
    };
    const parseJson = (value: unknown): Record<string, any> => {
      if (typeof value !== 'string' || value.trim().length === 0) return {};
      try {
        const parsed = JSON.parse(value);
        return parsed && typeof parsed === 'object' ? parsed : {};
      } catch {
        return {};
      }
    };
    const safeRatio = (numerator: number, denominator: number): number | null => {
      if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0) return null;
      return numerator / denominator;
    };
    const averageByRows = (total: number, rows: number): number | null => {
      if (!Number.isFinite(total) || rows <= 0) return null;
      return total / rows;
    };
    const buildRecentWindow = (rows: any[]): Record<string, number | null> => {
      const count = rows.length;
      if (count === 0) {
        return {
          matches: 0,
          avgShots: null,
          avgShotsOT: null,
          avgXg: null,
          avgGoalsFor: null,
          avgGoalsAgainst: null,
          avgFouls: null,
          avgYellowCards: null,
          avgCorners: null,
        };
      }
      const sum = rows.reduce((acc, row) => {
        acc.shots += Number(row.shots ?? 0);
        acc.shotsOT += Number(row.shots_ot ?? 0);
        acc.xg += Number(row.xg ?? 0);
        acc.goalsFor += Number(row.goals_for ?? 0);
        acc.goalsAgainst += Number(row.goals_against ?? 0);
        acc.fouls += Number(row.fouls ?? 0);
        acc.yellow += Number(row.yellow_cards ?? 0);
        acc.corners += Number(row.corners ?? 0);
        return acc;
      }, {
        shots: 0,
        shotsOT: 0,
        xg: 0,
        goalsFor: 0,
        goalsAgainst: 0,
        fouls: 0,
        yellow: 0,
        corners: 0,
      });
      const availableAverage = (field: string): number | null => {
        const values = rows.map((row) => safeAvgOrNull(row[field])).filter((value): value is number => value !== null && value >= 0);
        return values.length > 0 ? values.reduce((total, value) => total + value, 0) / values.length : null;
      };
      return {
        matches: count,
        avgShots: availableAverage('shots'),
        avgShotsOT: availableAverage('shots_ot'),
        avgXg: sum.xg / count,
        avgGoalsFor: sum.goalsFor / count,
        avgGoalsAgainst: sum.goalsAgainst / count,
        avgFouls: sum.fouls / count,
        avgYellowCards: availableAverage('yellow_cards'),
        avgCorners: sum.corners / count,
      };
    };

    const LEAGUE_AVG_SHOTS_CONCEDED = 12.1;
    const homeN = Number(homeRows?.n ?? 0);
    const awayN = Number(awayRows?.n ?? 0);
    const totalN = homeN + awayN;
    if (totalN === 0) return null;

    const homeW = Number(homeRows?.total_weight ?? 0);
    const awayW = Number(awayRows?.total_weight ?? 0);
    const totalW = homeW + awayW;

    const weightedAvailable = (field: string, fallback: number): number => {
      const homeWeight = Number(homeRows?.[`weight_${field}`] ?? 0);
      const awayWeight = Number(awayRows?.[`weight_${field}`] ?? 0);
      const weight = homeWeight + awayWeight;
      return weight > 0
        ? ((Number(homeRows?.[`avg_${field}`] ?? 0) * homeWeight + Number(awayRows?.[`avg_${field}`] ?? 0) * awayWeight) / weight)
        : fallback;
    };
    const avgConcededAll = weightedAvailable('shots_conceded', LEAGUE_AVG_SHOTS_CONCEDED);
    const shotsSuppression = avgConcededAll / LEAGUE_AVG_SHOTS_CONCEDED;
    const avgYellow = weightedAvailable('yellow', 1.9);
    const avgRed = weightedAvailable('red', 0.11);
    const avgFouls = totalW > 0 ? ((Number(homeRows?.avg_fouls ?? 11.2) * homeW + Number(awayRows?.avg_fouls ?? 11.2) * awayW) / totalW) : 11.2;
    const totalShots = Number(homeRows?.total_shots ?? 0) + Number(awayRows?.total_shots ?? 0);
    const totalShotsOnTarget = Number(homeRows?.total_shots_ot ?? 0) + Number(awayRows?.total_shots_ot ?? 0);
    const totalXg = Number(homeRows?.total_xg ?? 0) + Number(awayRows?.total_xg ?? 0);
    const totalXga = Number(homeRows?.total_xga ?? 0) + Number(awayRows?.total_xga ?? 0);
    const totalFoulsCommitted = Number(homeRows?.total_fouls_committed ?? 0) + Number(awayRows?.total_fouls_committed ?? 0);
    const totalFoulsDrawn = Number(homeRows?.total_fouls_drawn ?? 0) + Number(awayRows?.total_fouls_drawn ?? 0);
    const totalYellowCards = Number(homeRows?.total_yellow ?? 0) + Number(awayRows?.total_yellow ?? 0);
    const totalRedCards = Number(homeRows?.total_red ?? 0) + Number(awayRows?.total_red ?? 0);
    const totalCorners = Number(homeRows?.total_corners ?? 0) + Number(awayRows?.total_corners ?? 0);
    const fieldCount = (field: string): number => Number(homeRows?.[`count_${field}`] ?? 0) + Number(awayRows?.[`count_${field}`] ?? 0);
    const pairedShots = Number(homeRows?.paired_shots ?? 0) + Number(awayRows?.paired_shots ?? 0);
    const pairedShotsOT = Number(homeRows?.paired_shots_ot ?? 0) + Number(awayRows?.paired_shots_ot ?? 0);
    const recent5 = buildRecentWindow(recentRows.slice(0, 5));
    const recent10 = buildRecentWindow(recentRows.slice(0, 10));
    const existingStats = parseJson(existingTeam?.team_stats_json);
    const computedStats = {
      ...(existingStats.computed ?? {}),
      overallSampleSize: totalN,
      marketSampleSizes: { shots: fieldCount('shots'), shotsOnTarget: fieldCount('shots_ot'), yellowCards: fieldCount('yellow'), redCards: fieldCount('red') },
      venueMarketSampleSizes: Object.fromEntries([['home', homeRows], ['away', awayRows]].map(([venue, row]: [string, any]) => [venue, {
        shots: Number(row?.count_shots ?? 0), shotsOnTarget: Number(row?.count_shots_ot ?? 0),
        yellowCards: Number(row?.count_yellow ?? 0), redCards: Number(row?.count_red ?? 0),
      }])),
      totals: {
        shots: fieldCount('shots') > 0 ? totalShots : null,
        shotsOnTarget: fieldCount('shots_ot') > 0 ? totalShotsOnTarget : null,
        xg: totalXg,
        xga: totalXga,
        foulsCommitted: totalFoulsCommitted,
        foulsDrawn: totalFoulsDrawn,
        yellowCards: fieldCount('yellow') > 0 ? totalYellowCards : null,
        redCards: fieldCount('red') > 0 ? totalRedCards : null,
        corners: totalCorners,
      },
      rates: {
        shotsPct: safeRatio(pairedShotsOT, pairedShots),
        shotsPerMatch: averageByRows(totalShots, fieldCount('shots')),
        shotsOnTargetPerMatch: averageByRows(totalShotsOnTarget, fieldCount('shots_ot')),
        xgPerMatch: averageByRows(totalXg, totalN),
        xgaPerMatch: averageByRows(totalXga, totalN),
        // A match without foul statistics is missing data, not a match with zero fouls.
        foulsCommittedPerMatch: averageByRows(totalFoulsCommitted, fieldCount('fouls_committed')),
        foulsDrawnPerMatch: averageByRows(totalFoulsDrawn, fieldCount('fouls_drawn')),
        yellowCardsPerMatch: averageByRows(totalYellowCards, fieldCount('yellow')),
        redCardsPerMatch: averageByRows(totalRedCards, fieldCount('red')),
        cornersPerMatch: averageByRows(totalCorners, totalN),
      },
      home: {
        sampleSize: homeN,
        avgPossession: safeAvgOrNull(homeRows?.avg_possession),
        avgCornersConceded: safeAvgOrNull(homeRows?.avg_corners_conceded),
        varShots: safeVarianceOrNull(homeRows?.var_shots),
        varShotsOT: safeVarianceOrNull(homeRows?.var_shots_ot),
        varYellowCards: safeVarianceOrNull(homeRows?.var_yellow),
        varFouls: safeVarianceOrNull(homeRows?.var_fouls),
      },
      away: {
        sampleSize: awayN,
        avgPossession: safeAvgOrNull(awayRows?.avg_possession),
        avgCornersConceded: safeAvgOrNull(awayRows?.avg_corners_conceded),
        varShots: safeVarianceOrNull(awayRows?.var_shots),
        varShotsOT: safeVarianceOrNull(awayRows?.var_shots_ot),
        varYellowCards: safeVarianceOrNull(awayRows?.var_yellow),
        varFouls: safeVarianceOrNull(awayRows?.var_fouls),
      },
      recent: {
        last5: recent5,
        last10: recent10,
      },
      updatedAt: new Date().toISOString(),
    };
    const teamStatsJson = JSON.stringify({
      ...existingStats,
      computed: computedStats,
    });

    const preferredHomeShots = safePreferredNumber(
      homeN > 0 ? homeRows?.avg_shots : null,
      existingTeam?.avg_home_shots,
    );
    const preferredAwayShots = safePreferredNumber(
      awayN > 0 ? awayRows?.avg_shots : null,
      existingTeam?.avg_away_shots,
    );
    const preferredHomeShotsOT = safePreferredNumber(
      homeN > 0 ? homeRows?.avg_shots_ot : null,
      existingTeam?.avg_home_shots_ot,
    );
    const preferredAwayShotsOT = safePreferredNumber(
      awayN > 0 ? awayRows?.avg_shots_ot : null,
      existingTeam?.avg_away_shots_ot,
    );

    return {
      sql: `UPDATE teams SET
        avg_home_shots     = COALESCE(:homeShots,   avg_home_shots),
        avg_home_shots_ot  = COALESCE(:homeShotsOT, avg_home_shots_ot),
        avg_home_xg        = COALESCE(:homeXG,      avg_home_xg),
        avg_away_shots     = COALESCE(:awayShots,   avg_away_shots),
        avg_away_shots_ot  = COALESCE(:awayShotsOT, avg_away_shots_ot),
        avg_away_xg        = COALESCE(:awayXG,      avg_away_xg),
        avg_yellow_cards   = :yellow,
        avg_red_cards      = :red,
        avg_fouls          = :fouls,
        avg_home_corners   = :homeCorners,
        avg_away_corners   = :awayCorners,
        shots_total        = :shotsTotal,
        shots_on_target    = :shotsOnTarget,
        shots_pct          = :shotsPct,
        shots_per90        = :shotsPer90,
        sot_per90          = :sotPer90,
        xg                 = :xgTotal,
        xga                = :xgaTotal,
        fouls_committed    = :foulsCommitted,
        fouls_drawn        = :foulsDrawn,
        yellow_cards       = :yellowCardsTotal,
        red_cards          = :redCardsTotal,
        corners            = :cornersTotal,
        shots_suppression  = :suppression,
        team_stats_json    = :teamStatsJson,
        last_updated       = datetime('now')
      WHERE team_id = :teamId`,
      args: {
        teamId,
        homeShots: preferredHomeShots,
        homeShotsOT: preferredHomeShotsOT,
        homeXG: homeN > 0 ? safeAvgOrNull(homeRows?.avg_xg) : null,
        awayShots: preferredAwayShots,
        awayShotsOT: preferredAwayShotsOT,
        awayXG: awayN > 0 ? safeAvgOrNull(awayRows?.avg_xg) : null,
        yellow: avgYellow,
        red: avgRed,
        fouls: avgFouls,
        homeCorners: safeAvgOrNull(homeRows?.avg_corners) ?? 5.5,
        awayCorners: safeAvgOrNull(awayRows?.avg_corners) ?? 4.5,
        shotsTotal: fieldCount('shots') > 0 ? totalShots : null,
        shotsOnTarget: fieldCount('shots_ot') > 0 ? totalShotsOnTarget : null,
        shotsPct: safeRatio(pairedShotsOT, pairedShots),
        shotsPer90: averageByRows(totalShots, fieldCount('shots')),
        sotPer90: averageByRows(totalShotsOnTarget, fieldCount('shots_ot')),
        xgTotal: totalXg,
        xgaTotal: totalXga,
        foulsCommitted: totalFoulsCommitted,
        foulsDrawn: totalFoulsDrawn,
        yellowCardsTotal: fieldCount('yellow') > 0 ? totalYellowCards : null,
        redCardsTotal: fieldCount('red') > 0 ? totalRedCards : null,
        cornersTotal: totalCorners,
        suppression: shotsSuppression,
        teamStatsJson,
      }
    };
  }

  // ==================== PLAYERS ====================

  private playerUpsertStatement(player: any): { sql: string; args: SqlArgs } {
    return {
      sql: `INSERT OR REPLACE INTO players (
        player_id, name, team_id, position_code,
        avg_shots_per_game, avg_shots_on_target_per_game,
        avg_xg_per_game, avg_xgot_per_game,
        total_goals, total_shots, total_shots_on_target,
        minutes_total, avg_minutes, shots_per90, shots_on_target_per90, xg_per90,
        shot_on_target_pct, goal_conversion, yellow_cards_total, red_cards_total, cards_per90,
        shot_share_of_team, games_played, is_available,
        source_player_id, stats_json, last_updated
      ) VALUES (
        :playerId, :name, :teamId, :positionCode,
        :avgShots, :avgShotsOT,
        :avgXG, :avgXGOT,
        :totalGoals, :totalShots, :totalShotsOnTarget,
        :minutesTotal, :avgMinutes, :shotsPer90, :shotsOnTargetPer90, :xgPer90,
        :shotOnTargetPct, :goalConversion, :yellowCardsTotal, :redCardsTotal, :cardsPer90,
        :shotShare, :games, :available,
        :sourcePlayerId, :statsJson, datetime('now')
      )`,
      args: {
        playerId: player.playerId,
        name: player.name,
        teamId: player.teamId,
        positionCode: player.positionCode ?? 'MF',
        avgShots: player.avgShotsPerGame ?? null,
        avgShotsOT: player.avgShotsOnTargetPerGame ?? null,
        avgXG: player.avgXGPerGame ?? 0,
        avgXGOT: player.avgXGOTPerGame ?? 0,
        totalGoals: player.totalGoals ?? 0,
        totalShots: player.totalShots ?? null,
        totalShotsOnTarget: player.totalShotsOnTarget ?? null,
        minutesTotal: player.minutesTotal ?? 0,
        avgMinutes: player.avgMinutes ?? 0,
        shotsPer90: player.shotsPer90 ?? null,
        shotsOnTargetPer90: player.shotsOnTargetPer90 ?? null,
        xgPer90: player.xgPer90 ?? 0,
        shotOnTargetPct: player.shotOnTargetPct ?? null,
        goalConversion: player.goalConversion ?? null,
        yellowCardsTotal: player.yellowCardsTotal ?? null,
        redCardsTotal: player.redCardsTotal ?? null,
        cardsPer90: player.cardsPer90 ?? null,
        shotShare: player.shotShareOfTeam ?? null,
        games: player.gamesPlayed ?? 0,
        available: player.isAvailable !== false ? 1 : 0,
        sourcePlayerId: player.sourcePlayerId ?? null,
        statsJson: player.statsJson ?? null,
      },
    };
  }

  async upsertPlayer(player: any): Promise<void> {
    const statement = this.playerUpsertStatement(player);
    await this.run(statement.sql, statement.args as SqlArgs);
  }

  async upsertPlayers(players: any[], chunkSize = GENERIC_WRITE_CHUNK_SIZE): Promise<number> {
    if (!Array.isArray(players) || players.length === 0) return 0;
    await this.initPromise;
    const safeChunkSize = Math.max(1, Math.min(Math.trunc(chunkSize) || GENERIC_WRITE_CHUNK_SIZE, GENERIC_WRITE_CHUNK_SIZE));
    let committed = 0;
    for (let index = 0; index < players.length; index += safeChunkSize) {
      const chunk = players.slice(index, index + safeChunkSize);
      await this.db.batch(chunk.map((player) => this.playerUpsertStatement(player)), 'write');
      committed += chunk.length;
    }
    return committed;
  }

  async getPlayersByTeam(teamId: string): Promise<any[]> {
    return this.all(
      'SELECT * FROM players WHERE team_id = ? AND is_available = 1 ORDER BY avg_shots_per_game DESC',
      [teamId]
    );
  }

  async getAllPlayersByTeam(teamId: string): Promise<any[]> {
    return this.all(
      'SELECT * FROM players WHERE team_id = ? ORDER BY avg_shots_per_game DESC',
      [teamId]
    );
  }

  async getPlayersByTeams(teamIds: string[]): Promise<any[]> {
    const ids = [...new Set((teamIds ?? []).map((id) => String(id).trim()).filter(Boolean))];
    if (ids.length === 0) return [];
    return this.all(
      `SELECT * FROM players
       WHERE team_id IN (${ids.map(() => '?').join(', ')}) AND is_available = 1
       ORDER BY team_id, avg_shots_per_game DESC`,
      ids,
    );
  }

  async getConfirmedLineupTeamsForMatches(matchIds: string[]): Promise<Record<string, string[]>> {
    const ids = [...new Set((matchIds ?? []).map((id) => String(id).trim()).filter(Boolean))];
    if (ids.length === 0) return {};
    const placeholders = ids.map(() => '?').join(', ');
    const rows = await this.all(
      `SELECT DISTINCT match_id, team_id
       FROM player_lineup_status
       WHERE match_id IN (${placeholders})
         AND status IN ('confirmed_starter', 'confirmed_bench')`,
      ids,
    );
    const out: Record<string, string[]> = {};
    for (const row of rows) {
      const matchId = String(row.match_id ?? '');
      const teamId = String(row.team_id ?? '');
      if (!matchId || !teamId) continue;
      const teams = out[matchId] ?? [];
      if (!teams.includes(teamId)) teams.push(teamId);
      out[matchId] = teams;
    }
    return out;
  }

  async getPlayerLineupStatuses(matchId: string, asOf?: string): Promise<Array<{
    player_id: string;
    team_id: string;
    status: string;
    probability: number | null;
    source: string;
    fetched_at: string;
    raw_json: string | null;
  }>> {
    const cutoff = String(asOf ?? '').trim();
    if (cutoff) {
      // Replay/as-of: usa gli snapshot conservati entro il kickoff. La fonte
      // piu autorevole prevale sull'intera finestra (ufficiale > assenza >
      // previsione), non solo quando due acquisizioni hanno lo stesso secondo.
      return this.all(
        `WITH roster_batches AS (
           SELECT snapshot.team_id, snapshot.is_official, snapshot.batch_id,
                  ROW_NUMBER() OVER (
                    PARTITION BY snapshot.team_id, snapshot.is_official
                    ORDER BY batch.batch_order DESC
                  ) AS batch_number
           FROM player_lineup_snapshots snapshot
           INNER JOIN player_lineup_snapshot_batches batch ON batch.batch_id = snapshot.batch_id
           WHERE snapshot.match_id = ? AND julianday(snapshot.captured_at) <= julianday(?)
             AND (snapshot.is_official = 1 OR snapshot.status IN ('predicted_starter', 'predicted_bench'))
           GROUP BY snapshot.team_id, snapshot.is_official, snapshot.batch_id, batch.batch_order
         ), injury_batches AS (
           SELECT refresh.match_id, refresh.team_id, refresh.batch_id,
                  ROW_NUMBER() OVER (
                    PARTITION BY refresh.match_id, refresh.team_id
                    ORDER BY batch.batch_order DESC
                  ) AS batch_number
           FROM player_injury_refresh_batches refresh
           INNER JOIN player_lineup_snapshot_batches batch ON batch.batch_id = refresh.batch_id
           WHERE refresh.match_id = ? AND julianday(refresh.captured_at) <= julianday(?)
         ), candidates AS (
           SELECT snapshot.*, batch.batch_order
           FROM player_lineup_snapshots snapshot
           INNER JOIN player_lineup_snapshot_batches batch ON batch.batch_id = snapshot.batch_id
           WHERE snapshot.match_id = ? AND julianday(snapshot.captured_at) <= julianday(?)
             AND (
               (snapshot.status = 'unavailable' AND EXISTS (
                 SELECT 1 FROM injury_batches injury
                 WHERE injury.match_id = snapshot.match_id
                   AND injury.team_id = snapshot.team_id
                   AND injury.batch_id = snapshot.batch_id
                   AND injury.batch_number = 1
               ))
               OR EXISTS (
                 SELECT 1 FROM roster_batches batch
                 WHERE batch.team_id = snapshot.team_id
                   AND batch.is_official = snapshot.is_official
                   AND batch.batch_id = snapshot.batch_id
                   AND batch.batch_number = 1
               )
             )
         )
         SELECT player_id, team_id, status, probability, source,
                captured_at AS fetched_at, raw_json
         FROM (
           SELECT player_id, team_id, status, probability, source, captured_at, raw_json,
                  ROW_NUMBER() OVER (
                    PARTITION BY player_id
                    ORDER BY CASE
                        WHEN is_official = 1 THEN 3
                        WHEN status = 'unavailable' THEN 2
                        ELSE 1
                      END DESC,
                      batch_order DESC
                  ) AS row_number
           FROM candidates
         ) ranked
         WHERE row_number = 1
         ORDER BY julianday(fetched_at) DESC`,
        [matchId, cutoff, matchId, cutoff, matchId, cutoff],
      );
    }
    return this.all(
      `SELECT player_id, team_id, status, probability, source, fetched_at, raw_json
       FROM player_lineup_status WHERE match_id = ? ORDER BY fetched_at DESC`,
      [matchId],
    );
  }

  async savePlayerLineupStatuses(rows: Array<{
    matchId: string;
    playerId: string;
    teamId: string;
    status: string;
    probability?: number | null;
    source: string;
    providerFixtureId?: string | null;
    kickoffAt?: string | null;
    rawJson?: string | null;
    formation?: string | null;
    positionCode?: string | null;
    historyMatchesUsed?: number | null;
  }>, options: { replaceTeamOperational?: boolean } = {}): Promise<void> {
    if (rows.length === 0) return;
    await this.initPromise;
    const statements: InStatement[] = [];
    const snapshotBatchId = randomUUID();
    const snapshotCapturedAt = new Date().toISOString();
    statements.push({
      sql: `INSERT INTO player_lineup_snapshot_batches (batch_id, captured_at)
            VALUES (?, ?)`,
      args: [snapshotBatchId, snapshotCapturedAt],
    });
    if (options.replaceTeamOperational) {
      const teamKeys = new Set(rows.map((row) => `${row.matchId}\u0000${row.teamId}`));
      for (const key of teamKeys) {
        const [matchId, teamId] = key.split('\u0000');
        statements.push({
          sql: 'DELETE FROM player_lineup_status WHERE match_id = ? AND team_id = ?',
          args: [matchId, teamId],
        });
      }
    }
    for (const row of rows) {
      statements.push({
        sql: `INSERT OR REPLACE INTO player_lineup_status
          (match_id, player_id, team_id, status, probability, source,
           provider_fixture_id, kickoff_at, raw_json, fetched_at)
         VALUES (:matchId, :playerId, :teamId, :status, :probability, :source,
           :providerFixtureId, :kickoffAt, :rawJson, :capturedAt)`,
        args: {
          matchId: row.matchId,
          playerId: row.playerId,
          teamId: row.teamId,
          status: row.status,
          probability: row.probability ?? null,
          source: row.source,
          providerFixtureId: row.providerFixtureId ?? null,
          kickoffAt: row.kickoffAt ?? null,
          rawJson: row.rawJson ?? null,
          capturedAt: snapshotCapturedAt,
        },
      });
      const isOfficial = row.status === 'confirmed_starter' || row.status === 'confirmed_bench';
      const snapshotKind = isOfficial ? 'official' : row.status === 'unavailable' ? 'unavailable' : 'predicted';
      statements.push({
        sql: `INSERT OR REPLACE INTO player_lineup_snapshots
          (snapshot_id, match_id, player_id, team_id, status, probability, source, batch_id,
           is_official, formation, position_code, history_matches_used,
           provider_fixture_id, kickoff_at, raw_json, captured_at)
         VALUES (:snapshotId, :matchId, :playerId, :teamId, :status, :probability, :source, :batchId,
           :isOfficial, :formation, :positionCode, :historyMatchesUsed,
            :providerFixtureId, :kickoffAt, :rawJson, :capturedAt)`,
        args: {
          snapshotId: `${snapshotKind}:${row.matchId}:${row.playerId}:${randomUUID()}`,
          matchId: row.matchId,
          playerId: row.playerId,
          teamId: row.teamId,
          status: row.status,
          probability: row.probability ?? null,
          source: row.source,
          batchId: snapshotBatchId,
          isOfficial: isOfficial ? 1 : 0,
          formation: row.formation ?? null,
          positionCode: row.positionCode ?? null,
          historyMatchesUsed: row.historyMatchesUsed ?? null,
          providerFixtureId: row.providerFixtureId ?? null,
          kickoffAt: row.kickoffAt ?? null,
          rawJson: row.rawJson ?? null,
          capturedAt: snapshotCapturedAt,
        },
      });
    }
    await this.db.batch(statements, 'write');
  }

  async replacePlayerInjuryStatuses(params: {
    matchId: string;
    teamIds: string[];
    rows: Array<{
      matchId: string;
      playerId: string;
      teamId: string;
      status: 'unavailable';
      probability?: number | null;
      source: string;
      providerFixtureId?: string | null;
      kickoffAt?: string | null;
      rawJson?: string | null;
    }>;
    providerFixtureId?: string | null;
    kickoffAt?: string | null;
  }): Promise<void> {
    await this.initPromise;
    const teamIds = [...new Set(params.teamIds.map((teamId) => String(teamId).trim()).filter(Boolean))];
    if (!params.matchId || teamIds.length === 0) return;
    const allowedTeams = new Set(teamIds);
    const rows = params.rows.filter((row) => row.matchId === params.matchId && allowedTeams.has(row.teamId));
    const batchId = randomUUID();
    const capturedAt = new Date().toISOString();
    const statements: InStatement[] = [{
      sql: `INSERT INTO player_lineup_snapshot_batches (batch_id, captured_at) VALUES (?, ?)`,
      args: [batchId, capturedAt],
    }];
    for (const teamId of teamIds) {
      statements.push({
        sql: `INSERT INTO player_injury_refresh_batches
          (batch_id, match_id, team_id, provider_fixture_id, captured_at)
          VALUES (?, ?, ?, ?, ?)`,
        args: [batchId, params.matchId, teamId, params.providerFixtureId ?? null, capturedAt],
      });
      statements.push({
        sql: `DELETE FROM player_lineup_status
              WHERE match_id = ? AND team_id = ? AND source = 'api_football_injury'`,
        args: [params.matchId, teamId],
      });
    }
    for (const row of rows) {
      statements.push({
        sql: `INSERT OR REPLACE INTO player_lineup_status
          (match_id, player_id, team_id, status, probability, source,
           provider_fixture_id, kickoff_at, raw_json, fetched_at)
         VALUES (?, ?, ?, 'unavailable', ?, ?, ?, ?, ?, ?)`,
        args: [row.matchId, row.playerId, row.teamId, row.probability ?? 0, row.source,
          row.providerFixtureId ?? params.providerFixtureId ?? null,
          row.kickoffAt ?? params.kickoffAt ?? null, row.rawJson ?? null, capturedAt],
      });
      statements.push({
        sql: `INSERT INTO player_lineup_snapshots
          (snapshot_id, match_id, player_id, team_id, status, probability, source, batch_id,
           is_official, provider_fixture_id, kickoff_at, raw_json, captured_at)
         VALUES (?, ?, ?, ?, 'unavailable', ?, ?, ?, 0, ?, ?, ?, ?)`,
        args: [`unavailable:${row.matchId}:${row.playerId}:${randomUUID()}`,
          row.matchId, row.playerId, row.teamId, row.probability ?? 0, row.source, batchId,
          row.providerFixtureId ?? params.providerFixtureId ?? null,
          row.kickoffAt ?? params.kickoffAt ?? null, row.rawJson ?? null, capturedAt],
      });
    }
    await this.db.batch(statements, 'write');
  }

  async getAllPlayers(): Promise<any[]> {
    return this.all('SELECT * FROM players ORDER BY name, player_id');
  }

  async getPlayersByIds(playerIds: string[]): Promise<any[]> {
    const ids = [...new Set((playerIds ?? []).map((id) => String(id).trim()).filter(Boolean))];
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => '?').join(', ');
    return this.all(
      `SELECT * FROM players WHERE player_id IN (${placeholders})`,
      ids,
    );
  }

  async markPlayersUnavailable(competition?: string): Promise<number> {
    const normalizedCompetition = String(competition ?? '').trim();
    if (!normalizedCompetition) {
      const result = await this.execute('UPDATE players SET is_available = 0');
      return Number(result?.rowsAffected ?? 0);
    }
    const result = await this.execute(
      `UPDATE players SET is_available = 0 WHERE team_id IN (SELECT team_id FROM teams WHERE competition = ?)`,
      [normalizedCompetition]
    );
    return Number(result?.rowsAffected ?? 0);
  }

  async applyProviderSquadReconciliation(teamId: string, players: Array<{
    playerId: string;
    name: string;
    positionCode?: string | null;
    isNew: boolean;
    providerId?: number | null;
  }>): Promise<number> {
    const uniquePlayers = [...new Map(players
      .map((player) => [String(player.playerId).trim(), player] as const)
      .filter(([playerId]) => Boolean(playerId))).values()];
    if (uniquePlayers.length === 0) throw new Error('Refusing destructive squad reconciliation without active players');
    const statements: InStatement[] = [];
    for (const player of uniquePlayers) {
      const position = String(player.positionCode ?? '').trim();
      if (player.isNew) {
        statements.push({
          sql: `INSERT INTO players
            (player_id, name, team_id, position_code, games_played, is_available, source_player_id, stats_json, last_updated)
            VALUES (?, ?, ?, ?, 0, 1, NULL, ?, datetime('now'))
            ON CONFLICT(player_id) DO UPDATE SET
              name = excluded.name, team_id = excluded.team_id,
              position_code = excluded.position_code, is_available = 1,
              last_updated = datetime('now')`,
          args: [player.playerId, player.name, teamId, position || 'MF', JSON.stringify({
            identityOnly: true, source: 'api_football_squad', providerPlayerId: player.providerId ?? null,
          })],
        });
      } else {
        statements.push({
          sql: `UPDATE players
                SET team_id = ?, position_code = CASE WHEN ? <> '' THEN ? ELSE position_code END,
                    is_available = 1, last_updated = datetime('now')
                WHERE player_id = ?`,
          args: [teamId, position, position, player.playerId],
        });
      }
    }
    const ids = uniquePlayers.map((player) => player.playerId);
    const placeholders = ids.map(() => '?').join(', ');
    statements.push({
      sql:
      `UPDATE players SET is_available = CASE WHEN player_id IN (${placeholders}) THEN 1 ELSE 0 END
       WHERE team_id = ?`,
      args: [...ids, teamId],
    });
    const results = await this.db.batch(statements, 'write');
    return results.reduce((total, result) => total + Number(result?.rowsAffected ?? 0), 0);
  }

  // ==================== REFEREES ====================

  private refereeUpsertStatement(ref: any): { sql: string; args: SqlArgs } {
    return {
      sql: `INSERT OR REPLACE INTO referees (
        referee_id, name, avg_fouls_per_game, avg_yellow_cards_per_game,
        avg_red_cards_per_game, total_games, dispersion_yellow, last_updated
      )
      VALUES (:refId, :name, :fouls, :yellow, :red, :games, :dispersionYellow, datetime('now'))`,
      args: {
        refId: ref.refId ?? String(ref.name ?? '').toLowerCase().replace(/\s/g, '_'),
        name: ref.name,
        fouls: ref.avgFouls ?? 22.4,
        yellow: ref.avgYellow ?? 3.8,
        red: ref.avgRed ?? 0.22,
        games: ref.games ?? 0,
        dispersionYellow: ref.dispersionYellow ?? 12.4,
      },
    };
  }

  async upsertReferee(ref: any): Promise<void> {
    const statement = this.refereeUpsertStatement(ref);
    await this.run(statement.sql, statement.args as SqlArgs);
  }

  async upsertReferees(referees: any[], chunkSize = GENERIC_WRITE_CHUNK_SIZE): Promise<number> {
    if (!Array.isArray(referees) || referees.length === 0) return 0;
    await this.initPromise;
    const safeChunkSize = Math.max(1, Math.min(Math.trunc(chunkSize) || GENERIC_WRITE_CHUNK_SIZE, GENERIC_WRITE_CHUNK_SIZE));
    let committed = 0;
    for (let index = 0; index < referees.length; index += safeChunkSize) {
      const chunk = referees.slice(index, index + safeChunkSize);
      await this.db.batch(chunk.map((referee) => this.refereeUpsertStatement(referee)), 'write');
      committed += chunk.length;
    }
    return committed;
  }

  async getRefereeObservedStats(name: string, options: { competition?: string; asOf?: Date | string } = {}): Promise<{
    name: string; total_games: number; yellow_games: number; red_games: number; fouls_games: number;
    avg_yellow_cards_per_game: number | null; avg_red_cards_per_game: number | null; avg_fouls_per_game: number | null;
  }> {
    const asOf = options.asOf === undefined ? new Date() : new Date(options.asOf);
    if (!Number.isFinite(asOf.getTime())) throw new Error('Invalid referee observation cutoff');
    const competition = String(options.competition ?? '').trim();
    const valid = (column: string): string =>
      `(typeof(${column}) IN ('integer', 'real') AND ${column} >= 0 AND ${column} = CAST(${column} AS INTEGER))`;
    const pair = (field: string): string => `${valid(`home_${field}`)} AND ${valid(`away_${field}`)}`;
    const row = await this.get(`SELECT COUNT(*) AS total_games,
      COUNT(CASE WHEN ${pair('yellow_cards')} THEN 1 END) AS yellow_games,
      COUNT(CASE WHEN ${pair('red_cards')} THEN 1 END) AS red_games,
      COUNT(CASE WHEN ${pair('fouls')} THEN 1 END) AS fouls_games,
      AVG(CASE WHEN ${pair('yellow_cards')} THEN home_yellow_cards + away_yellow_cards END) AS avg_yellow_cards_per_game,
      AVG(CASE WHEN ${pair('red_cards')} THEN home_red_cards + away_red_cards END) AS avg_red_cards_per_game,
      AVG(CASE WHEN ${pair('fouls')} THEN home_fouls + away_fouls END) AS avg_fouls_per_game
      FROM matches WHERE home_goals IS NOT NULL AND away_goals IS NOT NULL
        AND lower(trim(referee)) = lower(trim(?)) AND julianday(date) < julianday(?)
        ${competition ? 'AND competition = ?' : ''}`,
    competition ? [name, asOf.toISOString(), competition] : [name, asOf.toISOString()]);
    const average = (field: string): number | null => row?.[field] == null ? null : Number(row[field]);
    return {
      name, total_games: Number(row?.total_games ?? 0), yellow_games: Number(row?.yellow_games ?? 0),
      red_games: Number(row?.red_games ?? 0), fouls_games: Number(row?.fouls_games ?? 0),
      avg_yellow_cards_per_game: average('avg_yellow_cards_per_game'),
      avg_red_cards_per_game: average('avg_red_cards_per_game'), avg_fouls_per_game: average('avg_fouls_per_game'),
    };
  }

  async getRefereeByName(name: string): Promise<any | null> {
    return this.get('SELECT * FROM referees WHERE name LIKE ?', [`%${name}%`]);
  }

  // ==================== MODEL PARAMS ====================

  async getCalibrationProfileCache(cacheKey: string): Promise<{ payloadJson: string; payloadSha256: string } | null> {
    // A reused HTTP socket can close while the calibration inputs are processed.
    // Retry only this idempotent read and only explicit transport failures: a
    // lost socket must not turn an already prepared profile into expensive fits.
    for (let attempt = 0; ; attempt++) {
      try {
        const row = await this.get(
          'SELECT payload_json, payload_sha256 FROM runtime_calibration_profiles WHERE cache_key = ?', [cacheKey],
        );
        return row ? { payloadJson: String(row.payload_json), payloadSha256: String(row.payload_sha256) } : null;
      } catch (error) {
        const failure = error as { code?: string; cause?: { code?: string } };
        const code = failure?.cause?.code ?? failure?.code;
        if (attempt >= 2 || !code || !['UND_ERR_SOCKET', 'ECONNRESET', 'EPIPE'].includes(code)) throw error;
        console.warn(`[calibration-cache] Retrying interrupted read (${code}, retry ${attempt + 1}/2).`);
        await new Promise<void>((resolve) => setTimeout(resolve, 100 * (attempt + 1)));
      }
    }
  }

  async saveCalibrationProfileCache(cacheKey: string, competition: string, payloadJson: string, payloadSha256: string): Promise<void> {
    await this.run(
      `INSERT INTO runtime_calibration_profiles (cache_key, competition, payload_json, payload_sha256)
       VALUES (?, ?, ?, ?) ON CONFLICT(cache_key) DO UPDATE SET
       payload_json = excluded.payload_json, payload_sha256 = excluded.payload_sha256,
       created_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
      [cacheKey, competition, payloadJson, payloadSha256],
    );
    // Bound only this disposable cache, never the underlying history or archives.
    await this.run(`DELETE FROM runtime_calibration_profiles WHERE cache_key IN (
      SELECT cache_key FROM runtime_calibration_profiles
      ORDER BY created_at DESC, cache_key DESC LIMIT -1 OFFSET 128
    )`);
  }

  async saveModelParams(competition: string, season: string, params: object, trainingMatches: number, logLikelihood?: number): Promise<void> {
    await this.run(
      'INSERT INTO model_params (competition, season, params_json, training_matches, log_likelihood) VALUES (?, ?, ?, ?, ?)',
      [competition, season, JSON.stringify(params), trainingMatches, logLikelihood ?? null]
    );
  }

  async getLatestModelParams(competition: string): Promise<any | null> {
    const row = await this.get('SELECT * FROM model_params WHERE competition = ? ORDER BY fitted_at DESC LIMIT 1', [competition]);
    if (!row) return null;
    let parsedParams: any = {};
    try { parsedParams = JSON.parse(String(row.params_json ?? '{}')); } catch { parsedParams = {}; }
    return { ...row, params: parsedParams };
  }

  // ==================== BUDGET & BETS ====================

  async createAdminSession(sessionHash: string, expiresAt: string): Promise<void> {
    await this.run(
      `INSERT INTO admin_sessions (session_hash, expires_at, created_at)
       VALUES (?, ?, datetime('now'))`,
      [sessionHash, expiresAt],
    );
  }

  async getAdminSession(sessionHash: string): Promise<{ expiresAt: string } | null> {
    const row = await this.get(
      'SELECT expires_at FROM admin_sessions WHERE session_hash = ?',
      [sessionHash],
    );
    return row ? { expiresAt: String(row.expires_at) } : null;
  }

  async deleteAdminSession(sessionHash: string): Promise<void> {
    await this.run('DELETE FROM admin_sessions WHERE session_hash = ?', [sessionHash]);
  }

  async purgeExpiredAdminSessions(nowIso: string): Promise<void> {
    await this.run('DELETE FROM admin_sessions WHERE expires_at <= ?', [nowIso]);
  }

  async getBudget(userId: string): Promise<any | null> {
    return this.get(`
      SELECT b.*, s.session_id, s.initial_budget AS session_initial_budget,
             s.status AS session_status, s.started_at AS session_started_at, s.ended_at AS session_ended_at
      FROM budgets b
      LEFT JOIN budget_sessions s ON s.session_id = b.active_session_id
      WHERE b.user_id = ?
    `, [userId]);
  }

  async createOrResetBudget(userId: string, amount: number): Promise<void> {
    const current = await this.get('SELECT active_session_id FROM budgets WHERE user_id = ?', [userId]);
    const sessionId = `budget-${randomUUID()}`;
    if (current?.active_session_id) {
      await this.run(
        `UPDATE budget_sessions SET status = 'closed', ended_at = datetime('now')
         WHERE session_id = ? AND status = 'active'`,
        [current.active_session_id]
      );
    }
    await this.run(
      `INSERT INTO budget_sessions (session_id, user_id, initial_budget, status, started_at)
       VALUES (?, ?, ?, 'active', datetime('now'))`,
      [sessionId, userId, amount]
    );
    await this.run(
      `INSERT INTO budgets (user_id, total_budget, available_budget, total_bets, total_staked, total_won, total_lost, roi, win_rate, active_session_id, updated_at)
       VALUES (?, ?, ?, 0, 0, 0, 0, 0, 0, ?, datetime('now'))
       ON CONFLICT(user_id) DO UPDATE SET
         total_budget = excluded.total_budget, available_budget = excluded.available_budget,
         total_bets = 0, total_staked = 0, total_won = 0, total_lost = 0,
         roi = 0, win_rate = 0, active_session_id = excluded.active_session_id,
         updated_at = excluded.updated_at`,
      [userId, amount, amount, sessionId]
    );
  }

  async deleteMatchesByCompetitionAndSeasons(competition: string, seasons: string[]): Promise<number> {
    const normalizedCompetition = String(competition ?? '').trim();
    if (!normalizedCompetition) return 0;
    const seasonVariants = Array.from(new Set((seasons ?? []).map((s) => String(s ?? '').trim()).filter(Boolean).flatMap((rawSeason) => [
      rawSeason,
      rawSeason.includes('/') ? rawSeason.replace('/', '-') : rawSeason,
      rawSeason.includes('-') ? rawSeason.replace('-', '/') : rawSeason,
    ])));
    const params: any[] = [normalizedCompetition];
    let sql = 'DELETE FROM matches WHERE competition = ?';
    if (seasonVariants.length > 0) {
      sql += ` AND season IN (${seasonVariants.map(() => '?').join(', ')})`;
      params.push(...seasonVariants);
    }
    const result = await this.execute(sql, params);
    if (Number(result?.rowsAffected ?? 0) > 0) {
      this.markTeamAveragesDirty([...this.teamAverageLoads.keys()]);
    }
    return Number(result?.rowsAffected ?? 0);
  }

  async deleteBetsByUser(userId: string): Promise<void> {
    // Kept for compatibility with callers: resets now archive by session.
    const budget = await this.get('SELECT active_session_id FROM budgets WHERE user_id = ?', [userId]);
    if (!budget?.active_session_id) return;
    await this.run(
      `UPDATE bets SET budget_session_id = ?
       WHERE user_id = ? AND (budget_session_id IS NULL OR budget_session_id = ?)`,
      [budget.active_session_id, userId, budget.active_session_id]
    );
  }

  async updateBudget(budget: any): Promise<void> {
    await this.run(
      `UPDATE budgets SET
        total_budget = :totalBudget, available_budget = :availableBudget,
        total_bets = :totalBets, total_staked = :totalStaked,
        total_won = :totalWon, total_lost = :totalLost,
        roi = :roi, win_rate = :winRate, updated_at = datetime('now')
      WHERE user_id = :userId`,
      budget
    );
  }

  private budgetRecomputeStatement(userId: string) {
    return {
      sql: `WITH summary AS (
        SELECT
          COUNT(*) AS total_bets,
          COALESCE(SUM(stake), 0) AS total_staked,
          COALESCE(SUM(CASE WHEN status = 'WON' THEN COALESCE(return_amount, 0) ELSE 0 END), 0) AS total_won,
          COALESCE(SUM(CASE WHEN status = 'LOST' THEN stake ELSE 0 END), 0) AS total_lost,
          COALESCE(SUM(CASE WHEN status IN ('WON', 'VOID') THEN COALESCE(return_amount, 0) ELSE 0 END), 0) AS total_returned,
          COALESCE(SUM(CASE WHEN status IN ('WON', 'LOST', 'VOID') THEN COALESCE(profit, 0) ELSE 0 END), 0) AS total_profit,
          COALESCE(SUM(CASE WHEN status IN ('WON', 'LOST', 'VOID') THEN stake ELSE 0 END), 0) AS settled_staked,
          COALESCE(SUM(CASE WHEN status IN ('WON', 'LOST') THEN 1 ELSE 0 END), 0) AS settled_count,
          COALESCE(SUM(CASE WHEN status = 'WON' THEN 1 ELSE 0 END), 0) AS won_count
        FROM bets
        WHERE user_id = :userId
          AND budget_session_id = (SELECT active_session_id FROM budgets WHERE user_id = :userId)
      )
      UPDATE budgets
      SET available_budget = ROUND(total_budget - (SELECT total_staked FROM summary) + (SELECT total_returned FROM summary), 2),
          total_bets = (SELECT total_bets FROM summary),
          total_staked = ROUND((SELECT total_staked FROM summary), 2),
          total_won = ROUND((SELECT total_won FROM summary), 2),
          total_lost = ROUND((SELECT total_lost FROM summary), 2),
          roi = CASE
            WHEN (SELECT settled_staked FROM summary) > 0
              THEN ROUND(((SELECT total_profit FROM summary) / (SELECT settled_staked FROM summary)) * 100, 2)
            ELSE 0
          END,
          win_rate = CASE
            WHEN (SELECT settled_count FROM summary) > 0
              THEN ROUND((CAST((SELECT won_count FROM summary) AS REAL) / (SELECT settled_count FROM summary)) * 100, 2)
            ELSE 0
          END,
          updated_at = datetime('now')
      WHERE user_id = :userId`,
      args: { userId },
    };
  }

  async settlePendingBetAtomically(settlement: {
    betId: string;
    userId: string;
    status: 'WON' | 'LOST' | 'VOID';
    returnAmount: number;
    profit: number;
    settledAt: string;
    notes: string | null;
  }): Promise<{ settled: boolean; bet: any | null; budget: any | null }> {
    const results = await this.db.batch([
      {
        sql: `UPDATE bets
          SET status = :status,
              return_amount = :returnAmount,
              profit = :profit,
              settled_at = :settledAt,
              notes = :notes
          WHERE bet_id = :betId
            AND user_id = :userId
            AND status = 'PENDING'`,
        args: settlement,
      },
      this.budgetRecomputeStatement(settlement.userId),
    ], 'write');

    return {
      settled: Number(results[0]?.rowsAffected ?? 0) > 0,
      bet: await this.getBet(settlement.betId),
      budget: await this.getBudget(settlement.userId),
    };
  }

  async settlePendingBetsAtomically(settlements: Array<{
    betId: string;
    userId: string;
    status: 'WON' | 'LOST' | 'VOID';
    returnAmount: number;
    profit: number;
    settledAt: string;
    notes: string | null;
  }>): Promise<{ settled: number; budget: any | null }> {
    if (settlements.length === 0) return { settled: 0, budget: null };
    const userIds = [...new Set(settlements.map((item) => String(item.userId)))];
    if (userIds.length !== 1) throw new Error('Il settlement batch richiede un singolo utente');
    const updateStatements = settlements.map((settlement) => ({
      sql: `UPDATE bets
        SET status = :status,
            return_amount = :returnAmount,
            profit = :profit,
            settled_at = :settledAt,
            notes = :notes
        WHERE bet_id = :betId
          AND user_id = :userId
          AND status = 'PENDING'`,
      args: settlement,
    }));
    const results = await this.db.batch([
      ...updateStatements,
      this.budgetRecomputeStatement(userIds[0]),
    ], 'write');
    const settled = results
      .slice(0, updateStatements.length)
      .reduce((sum, result) => sum + Number(result?.rowsAffected ?? 0), 0);
    return { settled, budget: await this.getBudget(userIds[0]) };
  }

  async saveBet(bet: any): Promise<void> {
    const activeBudget = await this.get('SELECT active_session_id FROM budgets WHERE user_id = ?', [bet.userId]);
    await this.run(
      `INSERT OR REPLACE INTO bets (
        bet_id, user_id, match_id, home_team_name, away_team_name, competition, match_date, market_name, selection,
        odds, stake, our_probability, expected_value, budget_session_id,
        status, return_amount, profit, placed_at, settled_at, notes, data_quality, source, prediction_id
      ) VALUES (
        :betId, :userId, :matchId, :homeTeamName, :awayTeamName, :competition, :matchDate, :marketName, :selection,
        :odds, :stake, :ourProbability, :expectedValue, :budgetSessionId,
        :status, :returnAmount, :profit, :placedAt, :settledAt, :notes, :dataQuality, :source, :predictionId
      )`,
      {
        betId: bet.betId,
        userId: bet.userId,
        matchId: bet.matchId,
        homeTeamName: bet.homeTeamName ?? null,
        awayTeamName: bet.awayTeamName ?? null,
        competition: bet.competition ?? null,
        matchDate: bet.matchDate ? (bet.matchDate instanceof Date ? bet.matchDate.toISOString() : bet.matchDate) : null,
        marketName: bet.marketName,
        selection: bet.selection,
        odds: bet.odds,
        stake: bet.stake,
        ourProbability: bet.ourProbability,
        expectedValue: bet.expectedValue,
        budgetSessionId: bet.budgetSessionId ?? activeBudget?.active_session_id ?? null,
        status: bet.status,
        returnAmount: bet.returnAmount ?? null,
        profit: bet.profit ?? null,
        placedAt: bet.placedAt instanceof Date ? bet.placedAt.toISOString() : bet.placedAt,
        settledAt: bet.settledAt ? (bet.settledAt instanceof Date ? bet.settledAt.toISOString() : bet.settledAt) : null,
        notes: bet.notes ?? null,
        dataQuality: bet.dataQuality ?? 'pre_fix',
        source: bet.source ?? 'unknown',
        predictionId: bet.predictionId ?? null,
      }
    );
  }

  async placeBetAtomically(
    bet: any,
  ): Promise<{ placed: true } | { placed: false; reason: 'budget' | 'duplicate'; availableBudget: number | null }> {
    const values = {
      betId: bet.betId,
      userId: bet.userId,
      matchId: bet.matchId,
      homeTeamName: bet.homeTeamName ?? null,
      awayTeamName: bet.awayTeamName ?? null,
      competition: bet.competition ?? null,
      matchDate: bet.matchDate ? (bet.matchDate instanceof Date ? bet.matchDate.toISOString() : bet.matchDate) : null,
      marketName: bet.marketName,
      selection: bet.selection,
      odds: bet.odds,
      stake: bet.stake,
      ourProbability: bet.ourProbability,
      expectedValue: bet.expectedValue,
      status: bet.status,
      returnAmount: bet.returnAmount ?? null,
      profit: bet.profit ?? null,
      placedAt: bet.placedAt instanceof Date ? bet.placedAt.toISOString() : bet.placedAt,
      settledAt: bet.settledAt ? (bet.settledAt instanceof Date ? bet.settledAt.toISOString() : bet.settledAt) : null,
      notes: bet.notes ?? null,
      dataQuality: bet.dataQuality ?? 'pre_fix',
      source: bet.source ?? 'unknown',
      predictionId: bet.predictionId ?? null,
    };

    const results = await this.db.batch([
      {
        sql: `INSERT INTO bets (
          bet_id, user_id, match_id, home_team_name, away_team_name, competition, match_date, market_name, selection,
          odds, stake, our_probability, expected_value, budget_session_id,
          status, return_amount, profit, placed_at, settled_at, notes, data_quality, source, prediction_id
        )
        SELECT
          :betId, :userId, :matchId, :homeTeamName, :awayTeamName, :competition, :matchDate, :marketName, :selection,
          :odds, :stake, :ourProbability, :expectedValue, budget.active_session_id,
          :status, :returnAmount, :profit, :placedAt, :settledAt, :notes, :dataQuality, :source, :predictionId
        FROM budgets AS budget
        WHERE budget.user_id = :userId
          AND budget.active_session_id IS NOT NULL
          AND budget.available_budget >= :stake
          AND NOT EXISTS (
            SELECT 1
            FROM bets AS existing
            WHERE existing.user_id = :userId
              AND existing.budget_session_id = budget.active_session_id
              AND lower(trim(existing.match_id)) = lower(trim(:matchId))
              AND lower(trim(existing.market_name)) = lower(trim(:marketName))
              AND lower(trim(existing.selection)) = lower(trim(:selection))
          )`,
        args: values,
      },
      {
        sql: `UPDATE budgets
          SET available_budget = available_budget - :stake,
              total_bets = total_bets + 1,
              total_staked = total_staked + :stake,
              updated_at = datetime('now')
          WHERE user_id = :userId
            AND active_session_id = (
              SELECT budget_session_id FROM bets WHERE bet_id = :betId
            )`,
        args: { betId: values.betId, userId: values.userId, stake: values.stake },
      },
    ], 'write');

    if (Number(results[0]?.rowsAffected ?? 0) > 0) return { placed: true };

    const budget = await this.getBudget(String(values.userId));
    const duplicate = budget?.active_session_id
      ? await this.get(
        `SELECT bet_id FROM bets
         WHERE user_id = ? AND budget_session_id = ?
           AND lower(trim(match_id)) = lower(trim(?))
           AND lower(trim(market_name)) = lower(trim(?))
           AND lower(trim(selection)) = lower(trim(?))
         LIMIT 1`,
        [values.userId, budget.active_session_id, values.matchId, values.marketName, values.selection],
      )
      : null;

    return {
      placed: false,
      reason: duplicate ? 'duplicate' : 'budget',
      availableBudget: budget ? Number(budget.available_budget ?? 0) : null,
    };
  }

  /** Read the complete recorded history without changing the active budget session. */
  async getBetHistory(userId: string, options: { activeOnly?: boolean; status?: string } = {}): Promise<any[]> {
    return this.all(`WITH recorded_quality AS (
      SELECT bet_id, CASE WHEN exclusion_reason = 'speculative_saved_only' THEN 'SPECULATIVE'
        ELSE upper(trim(confidence)) END AS classification,
        ROW_NUMBER() OVER (PARTITION BY bet_id ORDER BY created_at DESC, decision_id DESC) AS quality_rank
      FROM automated_bet_decisions WHERE user_id = ? AND decision_status = 'placed' AND bet_id IS NOT NULL
    )
      SELECT b.*, q.classification FROM bets b
      LEFT JOIN recorded_quality q ON q.bet_id = b.bet_id AND q.quality_rank = 1
      WHERE b.user_id = ?
      ${options.activeOnly ? 'AND b.budget_session_id = (SELECT active_session_id FROM budgets WHERE user_id = ?)' : ''}
      ${options.status ? 'AND b.status = ?' : ''}
      ORDER BY b.placed_at DESC, b.bet_id`, [userId, userId, ...(options.activeOnly ? [userId] : []), ...(options.status ? [options.status] : [])]);
  }

  async getBets(userId: string, status?: string): Promise<any[]> {
    return this.getBetHistory(userId, { activeOnly: true, status });
  }

  async findPredictionForBet(matchId: string, marketName: string, selection: string): Promise<string | null> {
    const rows = await this.all(`
      SELECT prediction_id, market, selection
      FROM predictions
      WHERE match_id = ? AND result = 'pending'
        AND created_at >= datetime('now', '-2 days')
      ORDER BY created_at DESC
    `, [matchId]);
    const norm = (value: unknown) => String(value ?? '').trim().toLowerCase();
    const candidates = rows.filter((row: any) => norm(row.selection) === norm(selection));
    if (candidates.length === 0) return null;
    const exactMarket = candidates.find((row: any) => norm(row.market) === norm(marketName));
    return String((exactMarket ?? candidates[0]).prediction_id);
  }

  async getPredictionArchive(options: { status?: string; matchId?: string; userId?: string; limit?: number } = {}): Promise<any[]> {
    const joinParams: any[] = [];
    const params: any[] = [];
    const where: string[] = [];
    const userId = String(options.userId ?? '').trim();
    if (userId) joinParams.push(userId);
    if (options.matchId) { where.push('p.match_id = ?'); params.push(options.matchId); }
    const status = String(options.status ?? '').trim().toLowerCase();
    if (status === 'played') where.push('b.bet_id IS NOT NULL');
    if (status === 'unplayed') where.push('b.bet_id IS NULL');
    if (['pending', 'win', 'loss', 'void'].includes(status)) { where.push('p.result = ?'); params.push(status); }
    const limit = Math.max(1, Math.min(Number(options.limit ?? 200), 1000));
    params.push(limit);
    return this.all(`
      SELECT p.*,
             m.home_team_name, m.away_team_name, m.competition, m.date AS match_date,
             b.bet_id, b.user_id AS bet_user_id, b.status AS bet_status,
             b.stake AS bet_stake, b.odds AS bet_odds, b.placed_at AS bet_placed_at,
             CASE WHEN b.bet_id IS NULL THEN 0 ELSE 1 END AS was_played
      FROM predictions p
      LEFT JOIN matches m ON m.match_id = p.match_id
       LEFT JOIN bets b ON b.prediction_id = p.prediction_id${userId ? ' AND b.user_id = ?' : ''}
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY p.created_at DESC
      LIMIT ?
    `, [...joinParams, ...params]);
  }

  private betOpportunityArchiveFilters(options: {
    type?: string;
    classification?: string;
    classifications?: string[] | string;
    result?: string;
    matchId?: string;
    userId?: string;
    from?: string;
    to?: string;
  } = {}): { where: string[]; params: any[] } {
    const params: any[] = [];
    const where: string[] = [];
    const type = String(options.type ?? '').trim().toLowerCase();
    const singleClassification = String(options.classification ?? '').trim().toUpperCase();
    const classifications = Array.from(new Set([
      ...String(options.classifications ?? '').split(','),
      singleClassification,
    ].map((value) => value.trim().toUpperCase()).filter((value) =>
      ['HIGH', 'MEDIUM', 'LOW', 'SPECULATIVE'].includes(value)
    )));
    const result = String(options.result ?? '').trim().toLowerCase();
    const userId = String(options.userId ?? '').trim();
    const from = String(options.from ?? '').trim();
    const to = String(options.to ?? '').trim();
    const isCalendarDay = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value);

    if (userId) { where.push('user_id = ?'); params.push(userId); }
    if (options.matchId) { where.push('match_id = ?'); params.push(options.matchId); }
    if (['operative', 'simulated'].includes(type)) { where.push('archive_type = ?'); params.push(type); }
    if (classifications.length > 0) {
      where.push(`classification IN (${classifications.map(() => '?').join(', ')})`);
      params.push(...classifications);
    }
    if (['pending', 'win', 'loss', 'void'].includes(result)) { where.push('result = ?'); params.push(result); }
    // The archive is grouped by the match the opportunity belongs to, not by the
    // timestamp in which the prediction was generated. date() keeps both ends
    // inclusive for the calendar-day values accepted by the UI.
    if (isCalendarDay(from)) { where.push('date(match_date) >= date(?)'); params.push(from); }
    if (isCalendarDay(to)) { where.push('date(match_date) <= date(?)'); params.push(to); }

    return { where, params };
  }

  private betOpportunityArchiveCte(materialized = false): string {
    return `
      WITH archive_candidates AS (
        SELECT
          d.*,
          m.home_team_name,
          m.away_team_name,
          m.competition,
          m.date AS match_date,
          CASE
            WHEN d.exclusion_reason = 'speculative_saved_only' THEN 'SPECULATIVE'
            ELSE upper(trim(d.confidence))
          END AS classification,
          CASE WHEN d.decision_status = 'placed' AND b.bet_id IS NOT NULL
            THEN 'operative' ELSE 'simulated'
          END AS archive_type,
          CASE WHEN d.decision_status = 'placed' AND b.bet_id IS NOT NULL
            THEN b.odds ELSE d.bookmaker_odds
          END AS display_odds,
          CASE
            WHEN d.decision_status = 'placed' AND b.bet_id IS NOT NULL THEN
              CASE upper(COALESCE(b.status, 'PENDING'))
                WHEN 'WON' THEN 'win'
                WHEN 'LOST' THEN 'loss'
                WHEN 'VOID' THEN 'void'
                ELSE 'pending'
              END
            ELSE COALESCE(p.result, 'pending')
          END AS result,
          p.prediction_id,
          p.raw_probability,
          p.calibrated_probability,
          p.ev,
          p.ev_reason,
          p.kelly,
          p.source,
          p.sample_size_at_time,
          CASE WHEN d.decision_status = 'placed' AND b.bet_id IS NOT NULL
            THEN b.stake ELSE NULL
          END AS bet_stake,
          CASE WHEN d.decision_status = 'placed' AND b.bet_id IS NOT NULL
            THEN b.profit ELSE NULL
          END AS bet_profit,
          CASE WHEN d.decision_status = 'placed' AND b.bet_id IS NOT NULL
            THEN b.settled_at ELSE p.settled_at
          END AS settled_at
        FROM automated_bet_decisions d
        LEFT JOIN matches m ON m.match_id = d.match_id
        LEFT JOIN bets b ON b.bet_id = d.bet_id AND b.user_id = d.user_id
        LEFT JOIN predictions p ON p.prediction_id = (
          SELECT candidate.prediction_id
          FROM predictions candidate
          WHERE candidate.match_id = d.match_id
            AND lower(trim(candidate.selection)) = lower(trim(d.selection))
            AND datetime(candidate.created_at) <= datetime(d.created_at)
          ORDER BY datetime(candidate.created_at) DESC, candidate.rowid DESC
          LIMIT 1
        )
        WHERE d.decision_status IN ('placed', 'dry_run', 'saved_only')
          AND (
            d.exclusion_reason = 'speculative_saved_only'
            OR upper(trim(d.confidence)) IN ('HIGH', 'MEDIUM', 'LOW')
          )
      ),
      ranked_archive AS (
        SELECT archive_candidates.*,
          ROW_NUMBER() OVER (
            PARTITION BY user_id, match_id, opportunity_key
            ORDER BY
              CASE WHEN archive_type = 'operative' THEN 0 ELSE 1 END,
              datetime(created_at) DESC,
              decision_id DESC
          ) AS archive_rank
        FROM archive_candidates
      ),
      opportunity_archive AS ${materialized ? 'MATERIALIZED' : ''} (
        SELECT * FROM ranked_archive WHERE archive_rank = 1
      )`;
  }

  private archiveCategory(options: { category?: string }): 'operative' | 'simulated' | 'no_proposal' | null {
    const category = String(options.category ?? '').trim().toLowerCase();
    if (category === 'played') return 'operative';
    if (category === 'unplayed') return 'simulated';
    if (category === 'no_proposal') return 'no_proposal';
    return null;
  }

  private matchesWithoutArchivedOpportunitiesFilters(options: {
    userId?: string;
    from?: string;
    to?: string;
  } = {}): { where: string[]; params: any[] } {
    const where = ['m.home_goals IS NOT NULL', 'm.away_goals IS NOT NULL'];
    const params: any[] = [];
    const userId = String(options.userId ?? '').trim();
    const from = String(options.from ?? '').trim();
    const to = String(options.to ?? '').trim();
    const isCalendarDay = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value);

    // A match belongs to this tab only when it has no decision which would be
    // eligible for the archive. Raw prediction rows alone are deliberately not
    // treated as a proposal: they are internal model evidence, not a user-facing
    // recommendation.
    const userClause = userId ? 'AND d.user_id = ?' : '';
    if (userId) params.push(userId);
    where.push(`NOT EXISTS (
      SELECT 1
      FROM automated_bet_decisions d
      WHERE d.match_id = m.match_id
        ${userClause}
        AND d.decision_status IN ('placed', 'dry_run', 'saved_only')
        AND (
          d.exclusion_reason = 'speculative_saved_only'
          OR upper(trim(d.confidence)) IN ('HIGH', 'MEDIUM', 'LOW')
        )
    )`);
    if (isCalendarDay(from)) { where.push('date(m.date) >= date(?)'); params.push(from); }
    if (isCalendarDay(to)) { where.push('date(m.date) <= date(?)'); params.push(to); }
    return { where, params };
  }

  async getMatchesWithoutArchivedOpportunities(options: {
    userId?: string;
    from?: string;
    to?: string;
    limit?: number;
  } = {}): Promise<any[]> {
    const { where, params } = this.matchesWithoutArchivedOpportunitiesFilters(options);
    const limit = Math.max(1, Math.min(Math.trunc(Number(options.limit ?? 200)), 1000));
    return this.all(`
      SELECT
        m.match_id,
        m.home_team_name,
        m.away_team_name,
        m.competition,
        m.date AS match_date,
        m.home_goals,
        m.away_goals,
        'no_proposal' AS archive_type
      FROM matches m
      WHERE ${where.join(' AND ')}
      ORDER BY datetime(m.date) DESC, m.match_id DESC
      LIMIT ?
    `, [...params, limit]);
  }

  async getBetOpportunityArchive(options: {
    category?: string;
    type?: string;
    classification?: string;
    classifications?: string[] | string;
    result?: string;
    matchId?: string;
    userId?: string;
    from?: string;
    to?: string;
    limit?: number;
  } = {}): Promise<any[]> {
    const category = this.archiveCategory(options);
    if (category === 'no_proposal') return this.getMatchesWithoutArchivedOpportunities(options);
    const { where, params } = this.betOpportunityArchiveFilters({
      ...options,
      type: category ?? options.type,
    });
    const limit = Math.max(1, Math.min(Math.trunc(Number(options.limit ?? 200)), 1000));
    return this.all(`${this.betOpportunityArchiveCte()}
      SELECT *
      FROM opportunity_archive
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY datetime(created_at) DESC, ranking_position ASC
      LIMIT ?
    `, [...params, limit]);
  }

  async getBetOpportunityArchivePage(options: {
    category?: string;
    type?: string;
    classification?: string;
    classifications?: string[] | string;
    result?: string;
    matchId?: string;
    userId?: string;
    from?: string;
    to?: string;
    limit?: number;
  } = {}): Promise<{
    rows: any[];
    summary: {
      settledCount: number; wonCount: number; lostCount: number; voidCount: number;
      wonProfit: number; lostProfit: number; netProfit: number;
    };
    categoryCounts: { played: number; unplayed: number; noProposal: number };
  }> {
    const category = this.archiveCategory(options);
    const scoped = this.betOpportunityArchiveFilters({ ...options, type: category ?? options.type });
    // Tab counts intentionally ignore selected category, outcome and match id,
    // exactly as the independent count API does.
    const counts = this.betOpportunityArchiveFilters({
      classifications: options.classifications, classification: options.classification,
      from: options.from, to: options.to, userId: options.userId,
    });
    const noProposal = this.matchesWithoutArchivedOpportunitiesFilters(options);
    const limit = Math.max(1, Math.min(Math.trunc(Number(options.limit ?? 200)), 1000));
    const scopeClause = scoped.where.length ? `WHERE ${scoped.where.join(' AND ')}` : '';
    const countsClause = counts.where.length ? `WHERE ${counts.where.join(' AND ')}` : '';
    const noProposalList = category === 'no_proposal';
    const listSql = noProposalList
      ? `SELECT m.match_id, m.home_team_name, m.away_team_name, m.competition,
          m.date AS match_date, m.home_goals, m.away_goals, 'no_proposal' AS archive_type
         FROM matches m WHERE ${noProposal.where.join(' AND ')}
         ORDER BY datetime(m.date) DESC, m.match_id DESC LIMIT ?`
      : `SELECT * FROM scoped_archive ORDER BY datetime(created_at) DESC, ranking_position ASC LIMIT ?`;
    const listParams = noProposalList ? [...noProposal.params, limit] : [limit];
    const result = await this.all(`${this.betOpportunityArchiveCte(true)},
      scoped_archive AS MATERIALIZED (SELECT * FROM opportunity_archive ${scopeClause}),
      archive_page AS MATERIALIZED (${listSql}),
      archive_summary AS (
        SELECT COUNT(*) AS settled_count,
          COALESCE(SUM(CASE WHEN result = 'win' THEN 1 ELSE 0 END), 0) AS won_count,
          COALESCE(SUM(CASE WHEN result = 'loss' THEN 1 ELSE 0 END), 0) AS lost_count,
          COALESCE(SUM(CASE WHEN result = 'void' THEN 1 ELSE 0 END), 0) AS void_count,
          COALESCE(SUM(CASE WHEN result = 'win' THEN COALESCE(bet_profit, 0) ELSE 0 END), 0) AS won_profit,
          COALESCE(SUM(CASE WHEN result = 'loss' THEN ABS(COALESCE(bet_profit, 0)) ELSE 0 END), 0) AS lost_profit,
          COALESCE(SUM(COALESCE(bet_profit, 0)), 0) AS net_profit
        FROM scoped_archive
        WHERE archive_type = 'operative' AND bet_id IS NOT NULL AND result IN ('win', 'loss', 'void')
          ${noProposalList ? 'AND 0' : ''}
      ),
      archive_counts AS (
        SELECT COALESCE(SUM(CASE WHEN archive_type = 'operative' THEN 1 ELSE 0 END), 0) AS played_count,
          COALESCE(SUM(CASE WHEN archive_type = 'simulated' THEN 1 ELSE 0 END), 0) AS unplayed_count
        FROM opportunity_archive ${countsClause}
      ),
      no_proposal_count AS (
        SELECT COUNT(*) AS total FROM matches m WHERE ${noProposal.where.join(' AND ')}
      )
      SELECT archive_page.*,
        archive_summary.settled_count AS __archive_settled_count,
        archive_summary.won_count AS __archive_won_count,
        archive_summary.lost_count AS __archive_lost_count,
        archive_summary.void_count AS __archive_void_count,
        archive_summary.won_profit AS __archive_won_profit,
        archive_summary.lost_profit AS __archive_lost_profit,
        archive_summary.net_profit AS __archive_net_profit,
        archive_counts.played_count AS __archive_played_count,
        archive_counts.unplayed_count AS __archive_unplayed_count,
        no_proposal_count.total AS __archive_no_proposal_count
      FROM archive_summary CROSS JOIN archive_counts CROSS JOIN no_proposal_count
      LEFT JOIN archive_page ON 1 = 1
      ORDER BY ${noProposalList ? 'datetime(match_date) DESC, match_id DESC' : 'datetime(created_at) DESC, ranking_position ASC'}
    `, [...scoped.params, ...listParams, ...counts.params, ...noProposal.params]);
    const metadata = result[0];
    const number = (name: string): number => Number(metadata?.[`__archive_${name}`] ?? 0);
    return {
      rows: result.filter((row) => noProposalList ? row.match_id != null : row.decision_id != null)
        .map((row) => Object.fromEntries(Object.entries(row).filter(([key]) => !key.startsWith('__archive_')))),
      summary: {
        settledCount: number('settled_count'), wonCount: number('won_count'),
        lostCount: number('lost_count'), voidCount: number('void_count'),
        wonProfit: number('won_profit'), lostProfit: number('lost_profit'), netProfit: number('net_profit'),
      },
      categoryCounts: {
        played: number('played_count'), unplayed: number('unplayed_count'), noProposal: number('no_proposal_count'),
      },
    };
  }

  async getBetOpportunityArchiveSummary(options: {
    category?: string;
    type?: string;
    classification?: string;
    classifications?: string[] | string;
    result?: string;
    matchId?: string;
    userId?: string;
    from?: string;
    to?: string;
  } = {}): Promise<{
    settledCount: number;
    wonCount: number;
    lostCount: number;
    voidCount: number;
    wonProfit: number;
    lostProfit: number;
    netProfit: number;
  }> {
    const category = this.archiveCategory(options);
    if (category === 'no_proposal') {
      return { settledCount: 0, wonCount: 0, lostCount: 0, voidCount: 0, wonProfit: 0, lostProfit: 0, netProfit: 0 };
    }
    const { where, params } = this.betOpportunityArchiveFilters({
      ...options,
      type: category ?? options.type,
    });
    const scopedWhere = [
      "archive_type = 'operative'",
      'bet_id IS NOT NULL',
      "result IN ('win', 'loss', 'void')",
      ...where,
    ];
    const summary = await this.get(`${this.betOpportunityArchiveCte()}
      SELECT
        COUNT(*) AS settled_count,
        SUM(CASE WHEN result = 'win' THEN 1 ELSE 0 END) AS won_count,
        SUM(CASE WHEN result = 'loss' THEN 1 ELSE 0 END) AS lost_count,
        SUM(CASE WHEN result = 'void' THEN 1 ELSE 0 END) AS void_count,
        COALESCE(SUM(CASE WHEN result = 'win' THEN COALESCE(bet_profit, 0) ELSE 0 END), 0) AS won_profit,
        COALESCE(SUM(CASE WHEN result = 'loss' THEN ABS(COALESCE(bet_profit, 0)) ELSE 0 END), 0) AS lost_profit,
        COALESCE(SUM(COALESCE(bet_profit, 0)), 0) AS net_profit
      FROM opportunity_archive
      WHERE ${scopedWhere.join(' AND ')}
    `, params);
    return {
      settledCount: Number(summary?.settled_count ?? 0),
      wonCount: Number(summary?.won_count ?? 0),
      lostCount: Number(summary?.lost_count ?? 0),
      voidCount: Number(summary?.void_count ?? 0),
      wonProfit: Number(summary?.won_profit ?? 0),
      lostProfit: Number(summary?.lost_profit ?? 0),
      netProfit: Number(summary?.net_profit ?? 0),
    };
  }

  async getBetOpportunityArchiveCategoryCounts(options: {
    classifications?: string[] | string;
    classification?: string;
    from?: string;
    to?: string;
    userId?: string;
  } = {}): Promise<{ played: number; unplayed: number; noProposal: number }> {
    const { where, params } = this.betOpportunityArchiveFilters(options);
    const opportunityCounts = await this.get(`${this.betOpportunityArchiveCte()}
      SELECT
        SUM(CASE WHEN archive_type = 'operative' THEN 1 ELSE 0 END) AS played_count,
        SUM(CASE WHEN archive_type = 'simulated' THEN 1 ELSE 0 END) AS unplayed_count
      FROM opportunity_archive
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    `, params);
    const noProposalFilters = this.matchesWithoutArchivedOpportunitiesFilters(options);
    const noProposalCount = await this.get(`
      SELECT COUNT(*) AS no_proposal_count
      FROM matches m
      WHERE ${noProposalFilters.where.join(' AND ')}
    `, noProposalFilters.params);
    return {
      played: Number(opportunityCounts?.played_count ?? 0),
      unplayed: Number(opportunityCounts?.unplayed_count ?? 0),
      noProposal: Number(noProposalCount?.no_proposal_count ?? 0),
    };
  }

  async appendAutomatedBetDecision(row: Record<string, any>): Promise<void> {
    await this.run(
      `INSERT INTO automated_bet_decisions (
        decision_id, user_id, match_id, market_name, selection, opportunity_key, confidence,
        bookmaker_odds, bookmaker_name, theoretical_stake_percent, theoretical_stake_amount,
        ranking_position, operational_slot, decision_status, exclusion_reason, bet_id, created_at
      ) VALUES (
        :decisionId, :userId, :matchId, :marketName, :selection, :opportunityKey, :confidence,
        :bookmakerOdds, :bookmakerName, :theoreticalStakePercent, :theoreticalStakeAmount,
        :rankingPosition, :operationalSlot, :decisionStatus, :exclusionReason, :betId, :createdAt
      )
      ON CONFLICT(decision_id) DO UPDATE SET
        confidence = excluded.confidence,
        bookmaker_odds = excluded.bookmaker_odds,
        bookmaker_name = excluded.bookmaker_name,
        theoretical_stake_percent = excluded.theoretical_stake_percent,
        theoretical_stake_amount = excluded.theoretical_stake_amount,
        ranking_position = excluded.ranking_position,
        exclusion_reason = excluded.exclusion_reason,
        created_at = excluded.created_at
      WHERE automated_bet_decisions.decision_status = 'saved_only'
        AND excluded.decision_status = 'saved_only'`,
      {
        decisionId: String(row.decisionId ?? randomUUID()),
        userId: String(row.userId),
        matchId: String(row.matchId),
        marketName: String(row.marketName),
        selection: String(row.selection),
        opportunityKey: String(row.opportunityKey ?? automatedBetOpportunityKey(row.marketName, row.selection)),
        confidence: row.confidence == null ? null : String(row.confidence),
        bookmakerOdds: row.bookmakerOdds == null ? null : Number(row.bookmakerOdds),
        bookmakerName: row.bookmakerName == null ? null : String(row.bookmakerName),
        theoreticalStakePercent: row.theoreticalStakePercent == null ? null : Number(row.theoreticalStakePercent),
        theoreticalStakeAmount: row.theoreticalStakeAmount == null ? null : Number(row.theoreticalStakeAmount),
        rankingPosition: Number(row.rankingPosition),
        operationalSlot: row.operationalSlot == null ? null : Number(row.operationalSlot),
        decisionStatus: String(row.decisionStatus),
        exclusionReason: row.exclusionReason == null ? null : String(row.exclusionReason),
        betId: row.betId == null ? null : String(row.betId),
        createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : (row.createdAt ?? new Date().toISOString()),
      },
    );
  }

  async reserveAutomatedBetDecision(
    row: Record<string, any>,
    maxOperationalSlots = 3,
  ): Promise<{ reserved: boolean; decisionId: string; operationalSlot: number | null }> {
    const decisionId = String(row.decisionId ?? randomUUID());
    const safeLimit = Number.isFinite(Number(maxOperationalSlots))
      ? Math.max(1, Math.min(Math.trunc(Number(maxOperationalSlots)), 3))
      : 3;
    const preferredSlot = Number(row.operationalSlot);
    const candidateSlots = [
      ...(Number.isInteger(preferredSlot) && preferredSlot >= 1 && preferredSlot <= safeLimit ? [preferredSlot] : []),
      ...Array.from({ length: safeLimit }, (_unused, index) => index + 1),
    ].filter((slot, index, slots) => slots.indexOf(slot) === index);

    for (const operationalSlot of candidateSlots) {
      const result = await this.execute(
        `INSERT OR IGNORE INTO automated_bet_decisions (
          decision_id, user_id, match_id, market_name, selection, opportunity_key, confidence,
          bookmaker_odds, bookmaker_name, theoretical_stake_percent, theoretical_stake_amount,
          ranking_position, operational_slot, decision_status, exclusion_reason, bet_id, created_at
        ) VALUES (
          :decisionId, :userId, :matchId, :marketName, :selection, :opportunityKey, :confidence,
          :bookmakerOdds, :bookmakerName, :theoreticalStakePercent, :theoreticalStakeAmount,
          :rankingPosition, :operationalSlot, 'reserved', NULL, NULL, :createdAt
        )`,
        {
          decisionId,
          userId: String(row.userId),
          matchId: String(row.matchId),
          marketName: String(row.marketName),
          selection: String(row.selection),
          opportunityKey: String(row.opportunityKey ?? automatedBetOpportunityKey(row.marketName, row.selection)),
          confidence: row.confidence == null ? null : String(row.confidence),
          bookmakerOdds: row.bookmakerOdds == null ? null : Number(row.bookmakerOdds),
          bookmakerName: row.bookmakerName == null ? null : String(row.bookmakerName),
          theoreticalStakePercent: row.theoreticalStakePercent == null ? null : Number(row.theoreticalStakePercent),
          theoreticalStakeAmount: row.theoreticalStakeAmount == null ? null : Number(row.theoreticalStakeAmount),
          rankingPosition: Number(row.rankingPosition),
          operationalSlot,
          createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : (row.createdAt ?? new Date().toISOString()),
        },
      );
      if (Number(result.rowsAffected ?? 0) === 1) {
        return { reserved: true, decisionId, operationalSlot };
      }
    }
    return { reserved: false, decisionId, operationalSlot: null };
  }

  async finalizeAutomatedBetDecision(
    decisionId: string,
    decisionStatus: 'placed' | 'dry_run' | 'saved_only',
    options: { betId?: string | null; exclusionReason?: string | null } = {},
  ): Promise<void> {
    const result = await this.execute(
      `UPDATE automated_bet_decisions
       SET decision_status = ?, exclusion_reason = ?, bet_id = ?,
           operational_slot = CASE WHEN ? = 'placed' THEN operational_slot ELSE NULL END
       WHERE decision_id = ? AND decision_status = 'reserved'`,
      [
        decisionStatus,
        options.exclusionReason ?? null,
        options.betId ?? null,
        decisionStatus,
        decisionId,
      ],
    );
    if (Number(result.rowsAffected ?? 0) !== 1) {
      throw new Error(`Decisione automatica ${decisionId} non finalizzabile.`);
    }
  }

  async markAutomatedBetDecisionPlacementUnknown(decisionId: string, reason: string): Promise<void> {
    const result = await this.execute(
      `UPDATE automated_bet_decisions
       SET exclusion_reason = ?
       WHERE decision_id = ? AND decision_status = 'reserved'`,
      [reason, decisionId],
    );
    if (Number(result.rowsAffected ?? 0) !== 1) {
      throw new Error(`Decisione automatica ${decisionId} non marcabile come esito incerto.`);
    }
  }

  async getAutomatedBetDecisions(options: { userId?: string; matchId?: string; limit?: number } = {}): Promise<any[]> {
    const where: string[] = [];
    const params: any[] = [];
    if (options.userId) { where.push('user_id = ?'); params.push(options.userId); }
    if (options.matchId) { where.push('match_id = ?'); params.push(options.matchId); }
    const limit = Math.max(1, Math.min(Math.trunc(Number(options.limit ?? 200)), 1000));
    params.push(limit);
    return this.all(
      `SELECT * FROM automated_bet_decisions
       ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY datetime(created_at) DESC, ranking_position ASC
       LIMIT ?`,
      params,
    );
  }

  async getBudgetSessions(userId: string): Promise<any[]> {
    return this.all('SELECT * FROM budget_sessions WHERE user_id = ? ORDER BY started_at DESC', [userId]);
  }

  async getBet(betId: string): Promise<any | null> {
    return this.get('SELECT * FROM bets WHERE bet_id = ?', [betId]);
  }

  /** Append-only audit trail. Existing prediction rows are never updated or replaced. */
  async appendPredictions(rows: Array<Record<string, any>>): Promise<void> {
    if (rows.length === 0) return;
    await this.initPromise;

    const sql = `INSERT INTO predictions (
          prediction_id, match_id, market, selection, raw_probability, calibrated_probability,
          model_version, source, odds_at_prediction, implied_probability, novig_probability,
          has_complementary_odds, ev, ev_reason, kelly, confidence_computed, snapshot_type,
          sample_size_at_time, created_at, is_promoted_to_bet, result, settled_at, supersedes_prediction_id,
          has_full_market_logging, has_immutability_enforced, has_generic_void_handling, has_configurable_thresholds
        ) VALUES (
          :predictionId, :matchId, :market, :selection, :rawProbability, :calibratedProbability,
          :modelVersion, :source, :oddsAtPrediction, :impliedProbability, :novigProbability,
          :hasComplementaryOdds, :ev, :evReason, :kelly, :confidenceComputed, :snapshotType,
          :sampleSizeAtTime, :createdAt, :isPromotedToBet, 'pending', NULL, :supersedesPredictionId,
          :hasFullMarketLogging, :hasImmutabilityEnforced, :hasGenericVoidHandling, :hasConfigurableThresholds
        )`;
    const statements: InStatement[] = rows.map((row) => ({
      sql,
      args: {
          predictionId: String(row.predictionId),
          matchId: String(row.matchId),
          market: String(row.market),
          selection: String(row.selection),
          rawProbability: Number(row.rawProbability ?? 0),
          calibratedProbability: row.calibratedProbability == null ? null : Number(row.calibratedProbability),
          modelVersion: row.modelVersion ?? null,
          source: row.source ?? null,
          oddsAtPrediction: row.oddsAtPrediction == null ? null : Number(row.oddsAtPrediction),
          impliedProbability: row.impliedProbability == null ? null : Number(row.impliedProbability),
          novigProbability: row.novigProbability == null ? null : Number(row.novigProbability),
          hasComplementaryOdds: row.hasComplementaryOdds ? 1 : 0,
          ev: row.ev == null ? null : Number(row.ev),
          evReason: row.evReason ?? null,
          kelly: row.kelly == null ? null : Number(row.kelly),
          confidenceComputed: row.confidenceComputed ?? null,
          snapshotType: row.snapshotType ?? 'update',
          sampleSizeAtTime: row.sampleSizeAtTime == null ? null : Number(row.sampleSizeAtTime),
          createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : (row.createdAt ?? new Date().toISOString()),
          isPromotedToBet: row.isPromotedToBet ? 1 : 0,
          supersedesPredictionId: row.supersedesPredictionId ?? null,
          hasFullMarketLogging: row.loggingFlags?.hasFullMarketLogging ? 1 : 0,
          hasImmutabilityEnforced: row.loggingFlags?.hasImmutabilityEnforced ? 1 : 0,
          hasGenericVoidHandling: row.loggingFlags?.hasGenericVoidHandling ? 1 : 0,
          hasConfigurableThresholds: row.loggingFlags?.hasConfigurableThresholds ? 1 : 0,
      },
    }));

    // libSQL batch("write") is one implicit write transaction: an error on any
    // audit row rolls back every row, preserving complete append-only snapshots.
    await this.db.batch(statements, 'write');
  }

  async getPendingPredictions(matchId?: string): Promise<any[]> {
    if (matchId) {
      return this.all(
        `SELECT * FROM predictions WHERE match_id = ? AND result = 'pending' ORDER BY created_at ASC`,
        [matchId],
      );
    }
    return this.all(`SELECT * FROM predictions WHERE result = 'pending' ORDER BY created_at ASC`);
  }

  /** Keep the audit queue compact, ordered by each match's first pending prediction. */
  async getPendingPredictionMatchIdsForCompletedMatches(): Promise<string[]> {
    const rows = await this.all(`
      WITH pending_matches AS (
        SELECT p.match_id, p.created_at, p.prediction_id,
          ROW_NUMBER() OVER (PARTITION BY p.match_id ORDER BY p.created_at, p.prediction_id) AS pending_rank
        FROM predictions p JOIN matches m ON m.match_id = p.match_id
        WHERE p.result = 'pending' AND m.home_goals IS NOT NULL AND m.away_goals IS NOT NULL
      )
      SELECT match_id FROM pending_matches WHERE pending_rank = 1 ORDER BY created_at, prediction_id
    `);
    return rows.map((row) => String(row.match_id ?? '').trim()).filter(Boolean);
  }

  /** Download only the fields used by audit settlement, optionally for one match batch. */
  async getPendingPredictionsForCompletedMatches(matchIds?: string[]): Promise<any[]> {
    const ids = matchIds && [...new Set(matchIds.map((id) => String(id).trim()).filter(Boolean))];
    if (ids && ids.length === 0) return [];
    return this.all(`
      SELECT p.prediction_id, p.match_id, p.selection
      FROM predictions p JOIN matches m ON m.match_id = p.match_id
      WHERE p.result = 'pending' AND m.home_goals IS NOT NULL AND m.away_goals IS NOT NULL
        ${ids ? `AND p.match_id IN (${ids.map(() => '?').join(', ')})` : ''}
      ORDER BY p.created_at, p.prediction_id
    `, ids);
  }

  async getPendingBetOpportunityPredictions(): Promise<any[]> {
    return this.all(`
      SELECT p.*
      FROM predictions p
      WHERE p.result = 'pending'
        AND EXISTS (
          SELECT 1
          FROM automated_bet_decisions d
          WHERE d.match_id = p.match_id
            AND lower(trim(d.selection)) = lower(trim(p.selection))
            AND d.decision_status IN ('placed', 'dry_run', 'saved_only')
            AND (
              d.exclusion_reason = 'speculative_saved_only'
              OR upper(trim(d.confidence)) IN ('HIGH', 'MEDIUM', 'LOW')
            )
        )
      ORDER BY p.created_at ASC
    `);
  }

  /** Official calibration/backtest input. Missing guarantees are excluded by SQL equality. */
  async getEligiblePredictionArchive(): Promise<any[]> {
    return this.all(`
      SELECT * FROM predictions
      WHERE result IN ('win', 'loss', 'void')
        AND has_full_market_logging = 1
        AND has_immutability_enforced = 1
        AND has_generic_void_handling = 1
        AND has_configurable_thresholds = 1
      ORDER BY created_at ASC
    `);
  }

  async settlePrediction(
    predictionId: string,
    result: 'win' | 'loss' | 'void',
    settledAt: string = new Date().toISOString(),
  ): Promise<void> {
    await this.run(
      `UPDATE predictions
       SET result = ?, settled_at = ?
       WHERE prediction_id = ? AND result = 'pending'`,
      [result, settledAt, predictionId],
    );
  }

  async settlePredictionsBatch(rows: Array<{
    predictionId: string;
    result: 'win' | 'loss' | 'void';
    settledAt?: string;
  }>, chunkSize = GENERIC_WRITE_CHUNK_SIZE): Promise<number> {
    if (!Array.isArray(rows) || rows.length === 0) return 0;
    await this.initPromise;
    const safeChunkSize = Math.max(1, Math.min(Math.trunc(chunkSize) || GENERIC_WRITE_CHUNK_SIZE, GENERIC_WRITE_CHUNK_SIZE));
    let settled = 0;
    for (let index = 0; index < rows.length; index += safeChunkSize) {
      const chunk = rows.slice(index, index + safeChunkSize);
      const results = await this.db.batch(chunk.map((row) => ({
        sql: `UPDATE predictions
              SET result = ?, settled_at = ?
              WHERE prediction_id = ? AND result = 'pending'`,
        args: [row.result, row.settledAt ?? new Date().toISOString(), row.predictionId],
      })), 'write');
      settled += results.reduce((total, result) => total + Number(result?.rowsAffected ?? 0), 0);
    }
    return settled;
  }

  async getPredictionCounts(): Promise<any[]> {
    return this.all(`
      SELECT market, snapshot_type, COUNT(*) AS predictions,
        SUM(CASE WHEN result IN ('win','loss','void') THEN 1 ELSE 0 END) AS settled,
        SUM(CASE WHEN result = 'win' THEN 1 ELSE 0 END) AS wins,
        SUM(CASE WHEN result = 'void' THEN 1 ELSE 0 END) AS voids
      FROM predictions GROUP BY market, snapshot_type ORDER BY market, snapshot_type
    `);
  }

  // ==================== BACKTEST ====================

  async saveBacktestResult(competition: string, seasonRange: string, result: object): Promise<number> {
    const insertResult = await this.execute('INSERT INTO backtest_results (competition, season_range, result_json) VALUES (?, ?, ?)', [
      competition,
      seasonRange,
      JSON.stringify(result),
    ]);
    const inserted = Number(insertResult?.lastInsertRowid ?? 0);
    return Number.isFinite(inserted) && inserted > 0 ? inserted : 0;
  }

  async getBacktestResults(competition?: string): Promise<any[]> {
    const rows = competition
      ? await this.all(
        'SELECT id, competition, season_range, run_at, result_json FROM backtest_results WHERE competition = ? ORDER BY run_at DESC',
        [competition]
      )
      : await this.all(
        'SELECT id, competition, season_range, run_at, result_json FROM backtest_results ORDER BY run_at DESC LIMIT 50'
      );

    return rows.map((row: any) => {
      const parsed = this.parseJsonObject(row.result_json);
      const kind = parsed.kind === 'walk_forward' ? 'walk_forward' : 'classic';
      return {
        id: row.id,
        competition: row.competition,
        season_range: row.season_range,
        run_at: row.run_at,
        kind,
      };
    });
  }

  async getBacktestResult(id: number): Promise<any | null> {
    const row = await this.get('SELECT * FROM backtest_results WHERE id = ?', [id]);
    if (!row) return null;
    let parsed: any = {};
    try { parsed = JSON.parse(String(row.result_json ?? '{}')); } catch { parsed = {}; }
    return { ...row, result: parsed };
  }

  async deleteBacktestResult(id: number): Promise<boolean> {
    const result = await this.execute('DELETE FROM backtest_results WHERE id = ?', [id]);
    return Number(result?.rowsAffected ?? 0) > 0;
  }

  async deleteBacktestResults(competition?: string): Promise<number> {
    if (competition && String(competition).trim()) {
      const result = await this.execute('DELETE FROM backtest_results WHERE competition = ?', [String(competition).trim()]);
      return Number(result?.rowsAffected ?? 0);
    }
    const result = await this.execute('DELETE FROM backtest_results');
    return Number(result?.rowsAffected ?? 0);
  }

  async pruneBacktestResults(keepLatest: number, competition?: string): Promise<number> {
    const safeKeep = Math.max(0, Math.floor(Number(keepLatest) || 0));
    if (competition && String(competition).trim()) {
      const result = await this.execute(
        `DELETE FROM backtest_results
         WHERE id IN (
           SELECT id FROM backtest_results
           WHERE competition = ?
           ORDER BY datetime(run_at) DESC
           LIMIT -1 OFFSET ?
         )`,
        [String(competition).trim(), safeKeep]
      );
      return Number(result?.rowsAffected ?? 0);
    }

    const result = await this.execute(
      `DELETE FROM backtest_results
       WHERE id IN (
         SELECT id FROM backtest_results
         ORDER BY datetime(run_at) DESC
         LIMIT -1 OFFSET ?
       )`,
      [safeKeep]
    );
    return Number(result?.rowsAffected ?? 0);
  }

  // ==================== SCHEDULER RUNS ====================

  async saveSchedulerRun(entry: {
    schedulerName: string;
    trigger?: string | null;
    startedAt: string;
    endedAt?: string | null;
    success: boolean;
    durationMs?: number | null;
    summary?: Record<string, any> | null;
    error?: string | null;
  }): Promise<number> {
    const result = await this.execute(
      `INSERT INTO scheduler_runs (
        scheduler_name, trigger, started_at, ended_at, success, duration_ms, summary_json, error
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        entry.schedulerName,
        entry.trigger ?? null,
        entry.startedAt,
        entry.endedAt ?? null,
        entry.success ? 1 : 0,
        entry.durationMs ?? null,
        entry.summary ? JSON.stringify(entry.summary) : null,
        entry.error ?? null,
      ]
    );
    const runId = Number(result?.lastInsertRowid ?? 0);
    if (runId > 0 && runId % 25 === 0) await this.pruneSchedulerRuns();
    return runId;
  }

  async pruneSchedulerRuns(limit = this.schedulerRunRetention): Promise<number> {
    const safeLimit = Math.max(10, Math.min(Number(limit) || this.schedulerRunRetention, 1000));
    const result = await this.execute(
      `DELETE FROM scheduler_runs
       WHERE run_id NOT IN (
         SELECT run_id FROM (
           SELECT run_id, ROW_NUMBER() OVER (
             PARTITION BY scheduler_name ORDER BY datetime(started_at) DESC, run_id DESC
           ) AS position FROM scheduler_runs
         ) WHERE position <= ?
       )`,
      [safeLimit]
    );
    return Number(result?.rowsAffected ?? 0);
  }

  async listRecentSchedulerRunsByName(name: string, limit = 7): Promise<any[]> {
    return this.readSchedulerRuns(limit, name);
  }

  async listRecentSchedulerRuns(limit = 7): Promise<any[]> {
    return this.readSchedulerRuns(limit);
  }

  private async readSchedulerRuns(limit: number, name?: string): Promise<any[]> {
    const safeLimit = Math.max(1, Math.min(Number(limit) || 7, 50));
    const rows = await this.all(
      `SELECT * FROM scheduler_runs ${name ? 'WHERE scheduler_name=?' : ''}
       ORDER BY datetime(started_at) DESC, run_id DESC
       LIMIT ?`,
      name ? [name, safeLimit] : [safeLimit]
    );
    return rows.map((row) => {
      let summary: any = null;
      try { summary = row?.summary_json ? JSON.parse(String(row.summary_json)) : null; } catch { summary = null; }
      return {
        runId: Number(row?.run_id ?? 0),
        schedulerName: String(row?.scheduler_name ?? ''),
        trigger: row?.trigger ? String(row.trigger) : null,
        startedAt: row?.started_at ? String(row.started_at) : null,
        endedAt: row?.ended_at ? String(row.ended_at) : null,
        success: Number(row?.success ?? 0) === 1,
        durationMs: row?.duration_ms === null || row?.duration_ms === undefined ? null : Number(row.duration_ms),
        error: row?.error ? String(row.error) : null,
        summary,
      };
    });
  }

  async saveSystemRun(entry: {
    runType: string;
    component: string;
    requestId?: string | null;
    externalRunId?: string | null;
    provider?: string | null;
    competition?: string | null;
    meetingAlias?: string | null;
    sourceUsed?: string | null;
    matchCount?: number | null;
    marketCount?: number | null;
    fixtureCount?: number | null;
    matchesWithBaseOdds?: number | null;
    matchesWithExtendedGroups?: number | null;
    durationMs?: number | null;
    success: boolean;
    warningCount?: number | null;
    fallbackUsed?: boolean;
    errorCategory?: string | null;
    warnings?: string[] | null;
    metadata?: Record<string, any> | null;
    startedAt: string;
    endedAt?: string | null;
  }): Promise<number> {
    const result = await this.execute(
      `INSERT INTO system_runs (
        run_type, component, request_id, external_run_id, provider, competition,
        meeting_alias, source_used, match_count, market_count, fixture_count,
        matches_with_base_odds, matches_with_extended_groups, duration_ms,
        success, warning_count, fallback_used, error_category, warning_json,
        metadata_json, started_at, ended_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        entry.runType,
        entry.component,
        entry.requestId ?? null,
        entry.externalRunId ?? null,
        entry.provider ?? null,
        entry.competition ?? null,
        entry.meetingAlias ?? null,
        entry.sourceUsed ?? null,
        entry.matchCount ?? null,
        entry.marketCount ?? null,
        entry.fixtureCount ?? null,
        entry.matchesWithBaseOdds ?? null,
        entry.matchesWithExtendedGroups ?? null,
        entry.durationMs ?? null,
        entry.success ? 1 : 0,
        entry.warningCount ?? 0,
        entry.fallbackUsed ? 1 : 0,
        entry.errorCategory ?? null,
        entry.warnings ? JSON.stringify(entry.warnings) : null,
        entry.metadata ? JSON.stringify(entry.metadata) : null,
        entry.startedAt,
        entry.endedAt ?? null,
      ]
    );

    return Number(result?.lastInsertRowid ?? 0);
  }

  async listRecentSystemRuns(
    limit = 25,
    filters?: { runType?: string; component?: string }
  ): Promise<any[]> {
    const safeLimit = Math.max(1, Math.min(Number(limit) || 25, 200));
    const conditions: string[] = [];
    const args: any[] = [];

    if (filters?.runType) {
      conditions.push('run_type = ?');
      args.push(filters.runType);
    }
    if (filters?.component) {
      conditions.push('component = ?');
      args.push(filters.component);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    args.push(safeLimit);

    const rows = await this.all(
      `SELECT * FROM system_runs
       ${where}
       ORDER BY datetime(started_at) DESC, run_id DESC
       LIMIT ?`,
      args
    );

    return rows.map((row) => {
      let warnings: string[] = [];
      let metadata: Record<string, any> | null = null;

      try {
        warnings = row?.warning_json ? JSON.parse(String(row.warning_json)) : [];
      } catch {
        warnings = [];
      }

      try {
        metadata = row?.metadata_json ? JSON.parse(String(row.metadata_json)) : null;
      } catch {
        metadata = null;
      }

      return {
        runId: Number(row?.run_id ?? 0),
        runType: String(row?.run_type ?? ''),
        component: String(row?.component ?? ''),
        requestId: row?.request_id ? String(row.request_id) : null,
        externalRunId: row?.external_run_id ? String(row.external_run_id) : null,
        provider: row?.provider ? String(row.provider) : null,
        competition: row?.competition ? String(row.competition) : null,
        meetingAlias: row?.meeting_alias ? String(row.meeting_alias) : null,
        sourceUsed: row?.source_used ? String(row.source_used) : null,
        matchCount: row?.match_count === null || row?.match_count === undefined ? null : Number(row.match_count),
        marketCount: row?.market_count === null || row?.market_count === undefined ? null : Number(row.market_count),
        fixtureCount: row?.fixture_count === null || row?.fixture_count === undefined ? null : Number(row.fixture_count),
        matchesWithBaseOdds:
          row?.matches_with_base_odds === null || row?.matches_with_base_odds === undefined
            ? null
            : Number(row.matches_with_base_odds),
        matchesWithExtendedGroups:
          row?.matches_with_extended_groups === null || row?.matches_with_extended_groups === undefined
            ? null
            : Number(row.matches_with_extended_groups),
        durationMs: row?.duration_ms === null || row?.duration_ms === undefined ? null : Number(row.duration_ms),
        success: Number(row?.success ?? 0) === 1,
        warningCount: Number(row?.warning_count ?? 0),
        fallbackUsed: Number(row?.fallback_used ?? 0) === 1,
        errorCategory: row?.error_category ? String(row.error_category) : null,
        warnings,
        metadata,
        startedAt: row?.started_at ? String(row.started_at) : null,
        endedAt: row?.ended_at ? String(row.ended_at) : null,
      };
    });
  }

  async close(): Promise<void> {
    await this.initPromise.catch(() => undefined);
    if (typeof (this.db as any).close === 'function') {
      await (this.db as any).close();
    }
  }
}
