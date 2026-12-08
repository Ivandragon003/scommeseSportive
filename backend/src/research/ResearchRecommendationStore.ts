import { SOURCE_FEED_COOLDOWN_MS } from '../services/FootballDataOrgFeed';
import { calendarExpiredDuringRun, calendarRecovered, recoveryCalendarReceipts, staleCalendarPair, type CalendarReceipt } from './CalendarRecoveryEvidence';
import { challengerHistoryCutoff, predatesChallengerReset } from './ChallengerHistoryReset';
import { challengerMarketAllowed, isChallengerStatMarket, isChallengerTeamMarketPolicy, usesCodeMarketEligibility } from './ChallengerMarketCoverage';
import type { Client, Transaction } from '@libsql/client';
import { randomUUID } from 'node:crypto';
import { ResearchStore, researchHash, researchJson, ResearchFamily } from './ResearchStore';
import { settleGoalQuote } from './GoalSettlement';
import { appQuoteSettlementSupported } from './AppRecommendationQuotes';
import { isPaperPolicy, listPaperBetViews, PaperReadOptions, PaperSelection, PAPER_ACCOUNTING_MODE, PAPER_POLICY_VERSION } from './PaperModelBetLedger';
import { bestPaperSelections, paperSelectionKey } from './PaperBetSelections';
import { FUNDED_ACCOUNTING_MODE, FUNDED_POLICY_VERSION, isFundedPolicy, DYNAMIC_FUNDED_POLICY_VERSION,
  DYNAMIC_STAKE_MODE, isDynamicFundedPolicy, validCStatEvidence } from './ResearchRecommendationPolicy';
import { listFundedBetViews } from './FundedModelBetLedger';
import { allocateConfidenceStakes } from './ConfidenceStake';
import { allocateDynamicStakes } from './DynamicModelStake';
import { listDynamicBetViews } from './DynamicModelBetLedger';
import { commitQuoteExpiryPair, commitQuoteRecoveryReady, quoteExpiredAtCommit, recoverableReasonPair,
  recoveryAllowedReasons, recoveryZeroStake } from './ResearchRecommendationRecovery';
export type { PaperSelection } from './PaperModelBetLedger';

export type RecommendationPolicyDescriptor = { version: string; [key: string]: any };
export const NIGHTLY_QUOTE_CHECK_VERSION = 'nightly-preparation-v1';
export const RECOMMENDATION_QUOTE_MAX_AGE_MS = 300000;
export const VIRTUAL_RECOMMENDATION_POLICY: RecommendationPolicyDescriptor = {
  version: 'virtual-recommendation-v2', virtualOnly: true, stakeModeA: 'RECOMMENDED_PERCENT',
  stakeModeC: 'FIXED_ONE_PERCENT', maxExposureFraction: .05, quoteMaxAgeMs: RECOMMENDATION_QUOTE_MAX_AGE_MS,
  independentCalibrationRequired: false, maxBetsPerMatchPerFamily: 1,
};
export type RecommendationClaim = {
  policyHash: string; runId: string; windowStartAt: string; windowEndAt: string;
  fixtures: Array<{ matchId: string; kickoffAt: string }>; leaseMs?: number;
};
export type RecommendationJob = {
  id: string; matchId: string; kickoffAt: string; policyHash: string; runId: string;
  leaseToken: string; leaseExpiresAt: string; windowStartAt: string; windowEndAt: string;
  originInputId: string; originDecisionIds: { A: string; C: string }; [key: string]: any;
};
export type RecommendationDecision = {
  family: ResearchFamily; modelVersion: string; originDecisionId: string;
  action: 'BET' | 'ABSTAIN'; reason?: string; market?: string; selection?: string;
  quote?: Record<string, any>; probability?: number; ev?: number; recommended?: boolean;
  suggestedStakePercent?: number; confidence?: string; validated?: boolean;
  probabilityConfiguration?: Record<string, any>; probabilityConfigurationHash?: string;
  portfolioId?: string; [key: string]: any;
  selections?: PaperSelection[];
};
export type RecommendationCommit = {
  jobId: string; leaseToken: string; originInputId: string;
  inputSnapshot: Record<string, any>; decisions: RecommendationDecision[];
};

const LOW_ARCHIVE_REASON = 'low_confidence_archive_only';
const archiveSelection = ({ market, selection, selectionKey, quote, probability, ev }: PaperSelection) =>
  ({ market, selection, selectionKey, quote, probability, ev, confidence: 'LOW' as const });

// The exact quote was checked against this persisted input before admission.
function automaticQuoteReceipt(inputId: string, quote: Record<string, any>, decidedAt: string) {
  const decidedMs = Date.parse(decidedAt);
  const providerUpdatedAt = quote.timestampEvidence === 'provider_update' ? quote.updatedAt : null;
  return { snapshotTable: 'research_execution_inputs', snapshotId: inputId, quoteSha256: researchHash(quote),
    capturedAt: quote.capturedAt, providerUpdatedAt, decidedAt, captureAgeMs: decidedMs - Date.parse(quote.capturedAt),
    providerUpdateAgeMs: providerUpdatedAt === null ? null : decidedMs - Date.parse(providerUpdatedAt) };
}

type DecisionPlan = {
  item: RecommendationCommit; job: any; inputId: string; decision: RecommendationDecision; policy: any;
  quoteCheckedAt?: number;
};

function freezePacket<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) freezePacket(child);
    Object.freeze(value);
  }
  return value;
}

/** Only a kickoff-capped lease still held by this exact owner is an ordinary expiry. */
class ExecutionMatchStarted extends Error {
  rollbackConfirmed = false;
  constructor(readonly jobId: string, readonly leaseToken: string) { super('Execution match started'); }
}

type Executor = Pick<Client, 'execute'> | Pick<Transaction, 'execute'>;
const iso = (value: string | Date | number): string => {
  if (typeof value === 'string' && !/(?:z|[+-]\d{2}:\d{2})$/i.test(value)) throw new Error('Execution timestamp requires timezone');
  const date = new Date(value); if (!Number.isFinite(date.getTime())) throw new Error('Invalid execution timestamp'); return date.toISOString();
};
const object = (row: any): any => row ? Object.fromEntries(Object.entries(row).flatMap(([key, value]) => {
  const name = key.replace(/_([a-z])/g, (_match, letter) => letter.toUpperCase());
  const result: Array<[string, any]> = [[name, typeof value === 'bigint' ? Number(value) : value]];
  if (key.endsWith('_json') && typeof value === 'string') result.push([name.slice(0, -4), JSON.parse(value)]);
  return result;
})) : null;
async function rows(db: Executor, sql: string, args: any[] = []): Promise<any[]> { return (await db.execute({ sql, args })).rows.map(object); }
async function first(db: Executor, sql: string, args: any[] = []): Promise<any> { return (await rows(db, sql, args))[0] ?? null; }
const RECOVERY_PROTOCOL = 'virtual-recommendation-technical-recovery-v1';
const CHALLENGER_BET_SCHEMA_SQL = `SELECT name FROM sqlite_master WHERE type='table' AND name IN
  ('research_bets','manual_model_bets','paper_model_bets','paper_model_bet_cancellations','funded_model_bets','funded_model_bet_cancellations','dynamic_model_bets')`;
const challengerBetQuery = (tables: string[], matchId: string) => {
  const bets = ['research_bets', 'manual_model_bets', 'paper_model_bets', 'funded_model_bets', 'dynamic_model_bets']
    .filter(table => tables.includes(table));
  return { sql: bets.map(table => {
    const cancellation = table === 'paper_model_bets' ? 'paper_model_bet_cancellations'
      : table === 'funded_model_bets' ? 'funded_model_bet_cancellations' : null;
    return `SELECT id FROM ${table} WHERE family='C' AND match_id=?${cancellation && tables.includes(cancellation)
      ? ` AND NOT EXISTS (SELECT 1 FROM ${cancellation} c WHERE c.bet_id=${table}.id)` : ''}`;
  }).join(' UNION ALL ') + ' LIMIT 1', args: bets.map(() => matchId) };
};

type RecoveryEvidence = {
  original: any; sourceDecisions: any[]; origins: any[]; siblings: any[]; existingBet: boolean;
  originalReceipt: CalendarReceipt | null; currentReceipt: CalendarReceipt | null;
};
type RecoveryLookup = { matchId: string; excludedJobId: string; currentSnapshot?: Record<string, any> };

/** Versioned virtual execution preserves the original immutable research decisions. */
export class ResearchRecommendationStore {
  private readonly clock: () => Date;
  private readonly research: ResearchStore;
  private readonly stagedQuoteChecks = new WeakMap<RecommendationCommit, number>();
  private guards: Promise<void> | undefined;
  private schemaPresent: boolean | undefined;
  private cancellationSchemaPresent: boolean | undefined;
  constructor(private readonly client: Client, private readonly ready: () => Promise<void> = async () => {},
    options: { now?: () => Date; research?: ResearchStore } = {}) {
    this.clock = options.now ?? (() => new Date()); this.research = options.research ?? new ResearchStore(client, ready, { now: this.clock });
  }

  private async ensureGuards(): Promise<void> {
    await this.ready();
    this.guards ??= this.research.runResearchTransaction(async (tx) => {
      if (!await first(tx, "SELECT name FROM sqlite_master WHERE type='table' AND name='research_execution_decisions'")) {
        throw new Error('Recommendation execution migration 023 is required');
      }
      const columns = await rows(tx, 'PRAGMA table_info(research_bets)');
      if (!columns.some((column) => column.name === 'execution_decision_id')) throw new Error('Execution bet identity migration is required');
      for (const table of ['research_execution_policies', 'research_execution_inputs', 'research_execution_decisions']) {
        for (const operation of ['UPDATE', 'DELETE']) await tx.execute(`CREATE TRIGGER IF NOT EXISTS ${table}_immutable_${operation.toLowerCase()}
          BEFORE ${operation} ON ${table} BEGIN SELECT RAISE(ABORT,'execution evidence is immutable'); END;`);
      }
      if (await first(tx, "SELECT name FROM sqlite_master WHERE type='table' AND name='paper_model_bets'")) {
        for (const table of ['paper_model_bets', 'paper_model_settlements']) {
          for (const operation of ['UPDATE', 'DELETE']) await tx.execute(`CREATE TRIGGER IF NOT EXISTS ${table}_immutable_${operation.toLowerCase()}
            BEFORE ${operation} ON ${table} BEGIN SELECT RAISE(ABORT,'paper evidence is immutable'); END;`);
        }
        await tx.execute(`CREATE TRIGGER IF NOT EXISTS paper_model_bet_authorization BEFORE INSERT ON paper_model_bets BEGIN
          SELECT CASE WHEN NOT EXISTS (
            SELECT 1 FROM research_execution_decisions d JOIN research_execution_inputs i ON i.id=d.input_id
            JOIN research_execution_jobs j ON j.id=i.job_id JOIN research_execution_policies p ON p.hash=j.policy_hash,
            json_each(d.snapshot_json,'$.selections') selection
            WHERE d.id=NEW.execution_decision_id AND d.origin_decision_id=NEW.origin_decision_id AND d.input_id=NEW.input_id
              AND d.family=NEW.family AND d.model_version=NEW.model_version AND d.action='BET'
              AND j.match_id=NEW.match_id AND j.policy_hash=NEW.policy_hash AND p.version='paper-fixed-unit-v1'
              AND json_extract(d.snapshot_json,'$.stakeMode')='PAPER_FIXED_UNIT'
              AND json_extract(selection.value,'$.selectionKey')=NEW.selection_key
              AND json_extract(selection.value,'$.market')=NEW.market AND json_extract(selection.value,'$.selection')=NEW.selection
              AND json_extract(selection.value,'$.quote.odds')=NEW.odds
              AND json_extract(selection.value,'$.quote')=json_extract(NEW.snapshot_json,'$.quote')
              AND json_extract(NEW.snapshot_json,'$.stakeMode')='PAPER_FIXED_UNIT'
              AND json_extract(NEW.snapshot_json,'$.stakeCents')=100
              AND json_extract(NEW.snapshot_json,'$.effectiveExecutionDecisionId')=d.id
          ) THEN RAISE(ABORT,'paper bet authorization mismatch') END;
        END;`);
      }
      await tx.execute(`CREATE TRIGGER IF NOT EXISTS research_execution_bet_authorization
        BEFORE INSERT ON research_bets WHEN NEW.execution_decision_id IS NOT NULL BEGIN
          SELECT CASE WHEN NOT EXISTS (
            SELECT 1 FROM research_execution_decisions d JOIN research_execution_inputs i ON i.id=d.input_id
            JOIN research_execution_jobs j ON j.id=i.job_id
            WHERE d.id=NEW.execution_decision_id AND d.origin_decision_id=NEW.decision_id AND d.action='BET'
              AND d.portfolio_id=NEW.portfolio_id AND d.family=NEW.family AND d.model_version=NEW.model_version
              AND j.match_id=NEW.match_id AND d.market=NEW.market AND d.selection=NEW.selection
              AND json_extract(d.snapshot_json,'$.stakeCents')=NEW.stake_cents
              AND json_extract(d.snapshot_json,'$.quote.odds')=NEW.odds
              AND json_extract(NEW.snapshot_json,'$.originDecisionId')=NEW.decision_id
              AND json_extract(NEW.snapshot_json,'$.effectiveExecutionDecisionId')=NEW.execution_decision_id
          ) THEN RAISE(ABORT,'execution bet authorization mismatch') END;
        END;`);
    }).then(async () => { await this.research.refreshExecutionSchema(); }).catch((error) => { this.guards = undefined; throw error; });
    await this.guards;
  }

  async registerPolicy(descriptor: RecommendationPolicyDescriptor = VIRTUAL_RECOMMENDATION_POLICY): Promise<any> {
    if (!descriptor || typeof descriptor !== 'object' || Array.isArray(descriptor) || !descriptor.version?.trim()) throw new Error('Policy descriptor required');
    const paper = isPaperPolicy(descriptor);
    const funded = isFundedPolicy(descriptor);
    const dynamic = isDynamicFundedPolicy(descriptor);
    if (descriptor.version === DYNAMIC_FUNDED_POLICY_VERSION && !dynamic) throw new Error('Unsupported dynamic execution policy');
    if (descriptor.version === FUNDED_POLICY_VERSION && !funded) throw new Error('Unsupported funded execution policy');
    if (descriptor.version === PAPER_POLICY_VERSION && !paper) throw new Error('Unsupported paper execution policy');
    if (paper && (descriptor.maxExposureFraction !== undefined || descriptor.maxBetsPerMatchPerFamily !== undefined
      || descriptor.initialCapital !== undefined || descriptor.recovery !== undefined
      || descriptor.quoteMaxAgeMs !== 300000 || descriptor.independentCalibrationRequired !== false
      || descriptor.familyA?.source !== 'PredictionService' || descriptor.familyA?.stakeMode !== PAPER_ACCOUNTING_MODE
      || descriptor.familyC?.source !== 'ResearchRuntime' || descriptor.familyC?.stakeMode !== PAPER_ACCOUNTING_MODE
      || typeof descriptor.familyC?.modelVersion !== 'string' || !descriptor.familyC.modelVersion.trim())) {
      throw new Error('Unsupported paper execution policy');
    }
    if (!paper && !funded && !dynamic && (descriptor.virtualOnly !== true || descriptor.stakeModeA !== 'RECOMMENDED_PERCENT' || descriptor.stakeModeC !== 'FIXED_ONE_PERCENT'
      || descriptor.maxExposureFraction !== .05 || descriptor.quoteMaxAgeMs !== 300000 || descriptor.independentCalibrationRequired !== false)) {
      throw new Error('Unsupported virtual execution policy');
    }
    if (!paper && !funded && !dynamic && descriptor.maxBetsPerMatchPerFamily !== undefined && descriptor.maxBetsPerMatchPerFamily !== 1) throw new Error('One virtual bet per match and family is required');
    const hash = researchHash(descriptor), serialized = researchJson(descriptor);
    await this.ensureGuards();
    return this.research.runResearchTransaction(async (tx) => {
      if (paper && !await first(tx, "SELECT name FROM sqlite_master WHERE type='table' AND name='paper_model_bets'")) throw new Error('Paper execution migration 028 is required');
      if (funded || dynamic) {
        const schema = await rows(tx, "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('funded_model_bets','funded_model_settlements','paper_model_bet_cancellations')");
        if (schema.length !== 3) throw new Error('Funded execution migration 029 is required');
        if (dynamic && (await rows(tx, "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('dynamic_model_bets','dynamic_model_settlements')")).length !== 2) throw new Error('Dynamic execution migration 030 is required');
      }
      if (dynamic && Object.prototype.hasOwnProperty.call(descriptor, 'recovery')) {
        await this.recoveryContext(tx, { descriptor });
      }
      const previous = await first(tx, 'SELECT * FROM research_execution_policies WHERE hash=?', [hash]);
      if (previous && researchJson(previous.descriptor) !== serialized) throw new Error('Policy descriptor is immutable');
      if (!previous) await tx.execute({ sql: 'INSERT INTO research_execution_policies(hash,version,descriptor_json,created_at) VALUES (?,?,?,?)',
        args: [hash, descriptor.version, serialized, iso(this.clock())] });
      return first(tx, 'SELECT * FROM research_execution_policies WHERE hash=?', [hash]);
    });
  }

  async getPolicy(hash: string): Promise<any> {
    if (!await this.hasSchema()) return null;
    return first(this.client, 'SELECT * FROM research_execution_policies WHERE hash=?', [hash]);
  }

  async listPaperBets(options: PaperReadOptions = {}): Promise<any[]> {
    await this.ready();
    return listPaperBetViews(this.client, options);
  }

  /** Only an entirely unused paper schema can be omitted during legacy maintenance. */
  async isPaperUninitialized(): Promise<boolean> {
    await this.ready();
    const tables = await rows(this.client, "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('paper_model_bets','paper_model_settlements','research_execution_policies')");
    if (tables.some(table => ['paper_model_bets', 'paper_model_settlements'].includes(table.name))) return false;
    if (!tables.some(table => table.name === 'research_execution_policies')) return true;
    return !await first(this.client, "SELECT hash FROM research_execution_policies WHERE version='paper-fixed-unit-v1' LIMIT 1");
  }

  /** Read-only detection never creates guards and rechecks a previously absent schema. */
  async hasSchema(): Promise<boolean> {
    await this.ready();
    if (this.schemaPresent === true) return true;
    const tables = await first(this.client, `SELECT COUNT(*) AS count FROM sqlite_master WHERE type='table'
      AND name IN ('research_execution_policies','research_execution_jobs','research_execution_inputs','research_execution_decisions')`);
    const columns = await rows(this.client, 'PRAGMA table_info(research_bets)');
    this.schemaPresent = Number(tables.count) === 4 && columns.some((column) => column.name === 'execution_decision_id');
    return this.schemaPresent;
  }

  /** Recovery siblings share source identity, even when their policy subsets differ. */
  private async recoveryContext(tx: Executor, policy: any): Promise<any | null> {
    const descriptor = policy.descriptor;
    if (!Object.prototype.hasOwnProperty.call(descriptor, 'recovery')) return null;
    const recovery = descriptor.recovery;
    if (!recovery || recovery.protocol !== RECOVERY_PROTOCOL || recovery.maxDepth !== 1 || recovery.retrospective !== false
      || !/^[a-f0-9]{64}$/.test(recovery.parentPolicyHash ?? '') || !Array.isArray(recovery.sources)
      || recovery.sources.length === 0 || recovery.sources.length > 100 || !Array.isArray(recovery.matchIds)
      || !Array.isArray(recovery.sourceDecisionIds)) throw new Error('Invalid technical recovery policy');
    const parent = await first(tx, 'SELECT * FROM research_execution_policies WHERE hash=?', [recovery.parentPolicyHash]);
    const { recovery: _recovery, ...base } = descriptor;
    if (!parent || researchHash(parent.descriptor) !== parent.hash || researchHash(base) !== parent.hash
      || !(isDynamicFundedPolicy(parent.descriptor) || ['virtual-recommendation-v2', 'virtual-recommendation-v3'].includes(parent.version))
      || Object.prototype.hasOwnProperty.call(parent.descriptor, 'recovery')) throw new Error('Technical recovery parent policy mismatch');
    if (isDynamicFundedPolicy(base) && (recovery.reason !== 'retry_technical_failure'
      || researchHash(recovery.allowedReasons ?? null) !== researchHash(recoveryAllowedReasons(base, recovery.sources))
      || recovery.sources.some((source: any) => !source?.reasons || !recoverableReasonPair(base, source.reasons)))) {
      throw new Error('Invalid dynamic technical recovery policy');
    }
    const matchIds = recovery.sources.map((source: any) => source?.matchId);
    if (matchIds.some((id: any) => typeof id !== 'string' || !id.trim()) || new Set(matchIds).size !== matchIds.length
      || researchHash([...matchIds].sort()) !== researchHash([...recovery.matchIds].sort())
      || researchHash(recovery.sources.flatMap((source: any) => source.sourceDecisionIds ?? []).sort())
        !== researchHash([...recovery.sourceDecisionIds].sort())) throw new Error('Technical recovery allowlist mismatch');
    return { ...recovery, parentPolicy: parent.descriptor };
  }

  /** The claim/commit write transaction owns this view of every parent and sibling. */
  private async recoveryEvidence(tx: Transaction, recovery: any, lookups: RecoveryLookup[]): Promise<Map<string, RecoveryEvidence>> {
    const evidence = new Map<string, RecoveryEvidence>();
    if (!recovery || !lookups.length) return evidence;
    const dynamic = isDynamicFundedPolicy(recovery.parentPolicy);
    let betTables = ['research_bets'];
    if (dynamic) {
      const names = new Set((await rows(tx, CHALLENGER_BET_SCHEMA_SQL)).map(row => row.name));
      betTables = ['research_bets', 'manual_model_bets', 'paper_model_bets', 'funded_model_bets', 'dynamic_model_bets'].filter(table => names.has(table));
      if (!betTables.length) throw new Error('Technical recovery bet history unavailable');
    }
    const betCheck = betTables.map(table => `SELECT id FROM ${table} WHERE match_id=? AND ${dynamic
      ? "family IN ('A','C')" : "portfolio_id IN ('shadow_A','shadow_C')"}`).join(' UNION ALL ') + ' LIMIT 1';
    const byMatch = new Map(lookups.map(lookup => [lookup.matchId, lookup]));
    const sources = recovery.sources.filter((source: any) => byMatch.has(source.matchId));
    for (let offset = 0; offset < sources.length; offset += 20) {
      const group = sources.slice(offset, offset + 20);
      const statements = group.flatMap((source: any) => [
        { sql: `SELECT j.*,i.id AS source_input_id,i.origin_input_id,i.input_hash,i.decisions_hash,i.snapshot_json,
            i.kickoff_at AS source_input_kickoff_at,i.captured_at AS source_input_captured_at FROM research_execution_jobs j
            LEFT JOIN research_execution_inputs i ON i.job_id=j.id AND i.id=? WHERE j.id=?`, args: [source.sourceInputId,source.sourceJobId] },
        { sql: 'SELECT * FROM research_execution_decisions WHERE input_id=? ORDER BY family,id', args: [source.sourceInputId] },
        { sql: `SELECT d.id,d.family,d.portfolio_id,j.match_id FROM research_decisions d
            JOIN research_inputs i ON i.id=d.input_id JOIN research_jobs j ON j.id=i.job_id
            WHERE i.id=? AND d.portfolio_id IN ('shadow_A','shadow_C') ORDER BY d.family`, args: [source.originInputId] },
        { sql: `SELECT j.*,p.hash AS child_policy_hash,p.descriptor_json,i.id AS recorded_input_id
            FROM research_execution_jobs j JOIN research_execution_policies p ON p.hash=j.policy_hash
            LEFT JOIN research_execution_inputs i ON i.job_id=j.id WHERE j.match_id=? AND j.id<>?
            AND json_extract(p.descriptor_json,'$.recovery.parentPolicyHash')=?`,
          args: [source.matchId,byMatch.get(source.matchId)!.excludedJobId,recovery.parentPolicyHash] },
        { sql: betCheck, args: betTables.map(() => source.matchId) },
      ]);
      const result = await tx.batch(statements);
      group.forEach((source: any, i: number) => {
        const [job, decisions, origins, siblings, bets] = result.slice(i * 5, i * 5 + 5);
        evidence.set(source.matchId, { original: object(job.rows[0]), sourceDecisions: decisions.rows.map(object),
          origins: origins.rows.map(object), siblings: siblings.rows.map(object), existingBet: bets.rows.length > 0,
          originalReceipt: null, currentReceipt: null });
      });
      const stale = group.filter((source: any) => staleCalendarPair(source.reasons));
      if (stale.length) {
        const checkedAt = this.clock().toISOString();
        const snapshots = stale.flatMap((source: any) => {
          const current = byMatch.get(source.matchId)!.currentSnapshot;
          const atCommit = current && { match: current.match, metadata: { sourceAdmission: { asOf: checkedAt } } };
          return [evidence.get(source.matchId)!.original?.snapshot, current, atCommit];
        });
        const receipts = await recoveryCalendarReceipts(tx, snapshots);
        stale.forEach((source: any, index: number) => {
          const row = evidence.get(source.matchId)!;
          row.originalReceipt = receipts[3 * index];
          const admissionReceipt = receipts[3 * index + 1], latestReceipt = receipts[3 * index + 2];
          // A failed, pending or superseding acquisition since the gate invalidates it.
          if (admissionReceipt && latestReceipt && researchHash(admissionReceipt) === researchHash(latestReceipt)) {
            row.currentReceipt = latestReceipt;
          }
        });
      }
    }
    return evidence;
  }

  private recoveryAdmissionReason(evidence: RecoveryEvidence | undefined, cutoff: number | null, recovery: any, fixture: {
    matchId: string; kickoffAt: string; windowEndAt: string; originInputId?: string;
    originDecisionIds?: Record<string, string>;
  }, now: number, current?: RecommendationCommit): string | null {
    if (!recovery) return null;
    const source = recovery.sources.find((entry: any) => entry.matchId === fixture.matchId);
    if (source && cutoff !== null && (!evidence?.original || predatesChallengerReset(evidence.original.createdAt, cutoff))) {
      return 'challenger_history_reset';
    }
    if (!source || iso(source.kickoffAt) !== iso(fixture.kickoffAt) || iso(source.windowEndAt) !== iso(fixture.windowEndAt)
      || fixture.originInputId !== undefined && source.originInputId !== fixture.originInputId
      || fixture.originDecisionIds !== undefined && researchHash(source.originDecisionIds) !== researchHash(fixture.originDecisionIds)) {
      throw new Error('Technical recovery fixture allowlist mismatch');
    }
    const original = evidence?.original;
    if (!original || original.sourceInputId !== source.sourceInputId || original.status !== 'COMPLETED' || original.policyHash !== recovery.parentPolicyHash
      || original.matchId !== fixture.matchId || original.runId !== source.sourceRunId
      || iso(original.kickoffAt) !== iso(source.kickoffAt) || iso(original.sourceInputKickoffAt) !== iso(source.kickoffAt)
      || iso(original.windowEndAt) !== iso(source.windowEndAt) || original.originInputId !== source.originInputId
      || original.inputHash !== source.sourceInputHash || researchHash(original.snapshot) !== source.sourceInputHash
      || original.decisionsHash !== source.sourcePreparedDecisionsHash
      || original.snapshot?.metadata?.originInputId !== source.originInputId
      || researchHash(original.snapshot?.metadata?.policy ?? null) !== recovery.parentPolicyHash) {
      throw new Error('Technical recovery source identity mismatch');
    }
    if (staleCalendarPair(source.reasons)) {
      const receipt = evidence?.originalReceipt;
      if (!source.calendarReceipt || researchHash(receipt) !== researchHash(source.calendarReceipt)
        || !calendarExpiredDuringRun(original.snapshot, original.windowStartAt, receipt)) throw new Error('Technical recovery calendar expiry not verified');
    }
    const commitQuoteExpiry = commitQuoteExpiryPair(source.reasons);
    if (commitQuoteExpiry && (source.sourceInputCapturedAt !== original.sourceInputCapturedAt
      || !(Date.parse(original.claimedAt) <= Date.parse(original.snapshot.observedAt))
      || Date.parse(original.sourceInputCapturedAt) > now)) throw new Error('Technical recovery source quote timestamps mismatch');
    if (!evidence) throw new Error('Technical recovery source missing');
    const { sourceDecisions, origins, siblings } = evidence;
    if (sourceDecisions.length !== 2 || sourceDecisions.map((decision) => decision.family).join(',') !== 'A,C'
      || origins.length !== 2 || origins.map((decision) => decision.family).join(',') !== 'A,C'
      || !Array.isArray(source.sourceDecisionIds)
      || researchHash(sourceDecisions.map((decision) => decision.id).sort()) !== researchHash([...source.sourceDecisionIds].sort())
      || researchHash(sourceDecisions.map((decision) => ({ id: decision.id, snapshot: decision.snapshot }))) !== source.sourceDecisionSnapshotsHash) {
      throw new Error('Technical recovery source decisions mismatch');
    }
    for (let index = 0; index < 2; index++) {
      const decision = sourceDecisions[index], origin = origins[index];
      if (origin.matchId !== fixture.matchId || origin.portfolioId !== `shadow_${decision.family}`
        || origin.id !== source.originDecisionIds?.[decision.family] || decision.originDecisionId !== origin.id
        || decision.portfolioId !== origin.portfolioId || decision.action !== 'ABSTAIN'
        || !recoverableReasonPair(recovery.parentPolicy, source.reasons)
        || decision.reason !== source.reasons?.[decision.family] || decision.snapshot?.action !== 'ABSTAIN'
        || !recoveryZeroStake(recovery.parentPolicy, decision.snapshot)
        || !commitQuoteExpiry && (decision.snapshot?.recommended !== false || decision.snapshot?.validated !== false)) {
        throw new Error('Technical recovery source must preserve paired technical abstentions');
      }
      if (commitQuoteExpiry && (decision.snapshot.reason !== decision.reason
        || !quoteExpiredAtCommit(original.snapshot, original.sourceInputCapturedAt, fixture.kickoffAt,
          recovery.parentPolicy, decision.family, decision.snapshot))) {
        throw new Error('Technical recovery commit quote expiry not verified');
      }
    }
    let active = false;
    for (const sibling of siblings) {
      const metadata = sibling.descriptor?.recovery;
      const bindings = metadata?.sources?.filter((entry: any) => entry.matchId === fixture.matchId);
      if (researchHash(sibling.descriptor) !== sibling.childPolicyHash || metadata?.protocol !== RECOVERY_PROTOCOL
        || !Array.isArray(bindings) || bindings.length !== 1 || bindings[0].sourceJobId !== source.sourceJobId
        || bindings[0].sourceInputId !== source.sourceInputId) throw new Error('Technical recovery sibling source identity mismatch');
      if (['COMPLETED', 'SKIPPED'].includes(sibling.status) || sibling.recordedInputId) return 'prior_recovery_preserved';
      if (sibling.status === 'CLAIMED') {
        if (typeof sibling.leaseExpiresAt !== 'string') throw new Error('Technical recovery sibling lease invalid');
        const expiry = Date.parse(iso(sibling.leaseExpiresAt));
        if (expiry > now) active = true;
      }
    }
    if (active) return 'prior_recovery_in_progress';
    if (evidence.existingBet) return 'existing_bet_preserved';
    if (commitQuoteExpiry && current) {
      const snapshot = current.inputSnapshot, binding = snapshot.metadata?.technicalRecovery;
      if (snapshot.match?.matchId !== fixture.matchId || iso(snapshot.match?.kickoffAt) !== iso(fixture.kickoffAt)
        || binding?.protocol !== RECOVERY_PROTOCOL || binding.parentPolicyHash !== recovery.parentPolicyHash
        || researchHash(binding.source ?? null) !== researchHash(source)
        || !commitQuoteRecoveryReady(snapshot, current.decisions, original.sourceInputCapturedAt,
          this.stagedQuoteChecks.get(current) ?? now, recovery.parentPolicy)) {
        throw new Error('Technical recovery requires fresh verified provider quotes');
      }
    }
    return null;
  }

  async claimBatch(input: RecommendationClaim): Promise<{ jobs: RecommendationJob[]; skipped: any[]; busy: boolean }> {
    const start = iso(input.windowStartAt), end = iso(input.windowEndAt), now = iso(this.clock());
    if (!input.runId?.trim() || !/^[a-f0-9]{64}$/.test(input.policyHash) || Date.parse(start) > Date.parse(now)
      || Date.parse(end) <= Date.parse(now) || !Array.isArray(input.fixtures)) throw new Error('Invalid execution claim');
    const identities = input.fixtures.map((fixture) => fixture.matchId);
    if (identities.some((id) => !id?.trim()) || new Set(identities).size !== identities.length) throw new Error('Unique execution fixture identity required');
    await this.ensureGuards();
    return this.research.runResearchTransaction(async (tx) => {
      const policy = await first(tx, 'SELECT * FROM research_execution_policies WHERE hash=?', [input.policyHash]);
      if (!policy || researchHash(policy.descriptor) !== input.policyHash) throw new Error('Registered execution policy required');
      if (!isPaperPolicy(policy.descriptor) && input.fixtures.length > 10000) throw new Error('Invalid execution claim');
      const recovery = await this.recoveryContext(tx, policy);
      const jobs: RecommendationJob[] = [], skipped: any[] = [];
      const cutoff = await challengerHistoryCutoff(tx);
      const legacy = !isPaperPolicy(policy.descriptor) && !isFundedPolicy(policy.descriptor) && !isDynamicFundedPolicy(policy.descriptor);
      // Read every candidate under the same write lock. JSON keeps the number
      // of SQL bind parameters constant even for a large paper cohort.
      const matchIds = JSON.stringify(identities);
      const candidates = await rows(tx, `SELECT requested.value AS match_id,
        e.id AS previous_id,e.status,e.created_at AS previous_created_at,e.lease_expires_at,ei.id AS execution_input,
        i.id AS origin_input,j.created_at AS origin_created_at,
        MAX(CASE WHEN d.family='A' THEN d.id END) AS decision_a,
        MAX(CASE WHEN d.family='C' THEN d.id END) AS decision_c,COUNT(d.id) AS decision_count
        FROM json_each(?) requested
        LEFT JOIN research_execution_jobs e ON e.match_id=requested.value AND e.policy_hash=?
        LEFT JOIN research_execution_inputs ei ON ei.job_id=e.id
        LEFT JOIN research_jobs j ON j.match_id=requested.value
        LEFT JOIN research_inputs i ON i.job_id=j.id
        LEFT JOIN research_decisions d ON d.input_id=i.id AND d.portfolio_id IN ('shadow_A','shadow_C')
        GROUP BY requested.value`, [matchIds,input.policyHash]);
      const byMatch = new Map(candidates.map(row => [row.matchId,row]));
      const fullyBet = new Set(legacy ? (await rows(tx, `SELECT match_id FROM research_bets
        WHERE match_id IN (SELECT value FROM json_each(?)) AND portfolio_id IN ('shadow_A','shadow_C')
        GROUP BY match_id HAVING COUNT(DISTINCT portfolio_id)=2`, [matchIds])).map(row => row.matchId) : []);
      const evidence = await this.recoveryEvidence(tx, recovery, input.fixtures.map(fixture => ({
        matchId: fixture.matchId, excludedJobId: byMatch.get(fixture.matchId).previousId ?? '',
      })));
      const writes: { sql: string; args: any[] }[] = [];
      const origins: Array<Pick<RecommendationJob,'originInputId'|'originDecisionIds'>> = [];
      let active = false;
      for (const fixture of input.fixtures) {
        const kickoff = iso(fixture.kickoffAt), at = iso(this.clock());
        const skip = (reason: string) => { skipped.push({ matchId: fixture.matchId, reason }); };
        if (Date.parse(kickoff) <= Date.parse(at) || Date.parse(kickoff) > Date.parse(end)) { skip('outside_execution_window'); continue; }
        const row = byMatch.get(fixture.matchId);
        if (row.previousId && predatesChallengerReset(row.previousCreatedAt, cutoff)) { skip('challenger_history_reset'); continue; }
        if (['COMPLETED', 'SKIPPED'].includes(row.status) || row.executionInput) { skip('policy_decision_already_recorded'); continue; }
        if (row.status === 'CLAIMED' && Date.parse(row.leaseExpiresAt) > Date.parse(at)) { active = true; skip('execution_lease_active'); continue; }
        const recoveryReason = this.recoveryAdmissionReason(evidence.get(fixture.matchId), cutoff, recovery,
          { ...fixture, windowEndAt: end }, Date.parse(at));
        if (recoveryReason) { if (recoveryReason === 'prior_recovery_in_progress') active = true; skip(recoveryReason); continue; }
        if (!row.originInput) { skip('origin_input_missing'); continue; }
        if (predatesChallengerReset(row.originCreatedAt, cutoff)) { skip('challenger_history_reset'); continue; }
        if (!row.decisionA || !row.decisionC || Number(row.decisionCount) !== 2) { skip('paired_origin_decisions_required'); continue; }
        if (fullyBet.has(fixture.matchId)) { skip('both_portfolios_already_bet'); continue; }
        const id = row.previousId ?? randomUUID(), token = randomUUID();
        const expires = iso(Math.min(Date.parse(at) + Math.max(1000, Math.min(input.leaseMs ?? 180000, 900000)), Date.parse(end), Date.parse(kickoff)));
        if (row.previousId) writes.push({ sql: `UPDATE research_execution_jobs SET run_id=?,kickoff_at=?,window_start_at=?,window_end_at=?,status='CLAIMED',
          lease_token=?,lease_expires_at=?,reason=NULL,claimed_at=?,updated_at=? WHERE id=? RETURNING *`, args: [input.runId, kickoff, start, end, token, expires, at, at, id] });
        else writes.push({ sql: `INSERT INTO research_execution_jobs(id,match_id,policy_hash,run_id,kickoff_at,window_start_at,window_end_at,status,
          lease_token,lease_expires_at,claimed_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,'CLAIMED',?,?,?,?,?) RETURNING *`,
        args: [id, fixture.matchId, input.policyHash, input.runId, kickoff, start, end, token, expires, at, at, at] });
        origins.push({ originInputId: row.originInput, originDecisionIds: { A: row.decisionA, C: row.decisionC } });
      }
      for (let offset = 0; offset < writes.length; offset += 200) {
        const results = await tx.batch(writes.slice(offset,offset + 200));
        results.forEach((result,index) => {
          if (result.rows.length !== 1) throw new Error('Execution job claim lost');
          jobs.push({ ...object(result.rows[0]), ...origins[offset + index] });
        });
      }
      return { jobs, skipped, busy: jobs.length === 0 && active };
    });
  }

  private startedWhileOwned(job: any, token: string, now: number): boolean {
    return !!job && job.status === 'CLAIMED' && job.leaseToken === token
      && now >= Date.parse(job.kickoffAt) && Date.parse(job.leaseExpiresAt) >= Date.parse(job.kickoffAt)
      && Date.parse(job.windowEndAt) >= Date.parse(job.kickoffAt);
  }

  private assertLease(job: any, token: string, now: number): void {
    if (this.startedWhileOwned(job, token, now)) throw new ExecutionMatchStarted(job.id, token);
    if (!job || job.status !== 'CLAIMED' || job.leaseToken !== token || now >= Date.parse(job.leaseExpiresAt)) throw new Error('Execution job lease lost');
    if (now < Date.parse(job.windowStartAt) || now >= Date.parse(job.windowEndAt) || now >= Date.parse(job.kickoffAt)) throw new Error('Execution commit window closed');
  }

  /** Capture the exact packet as it leaves fixture preparation, using the store's clock. */
  stagePreparedFixture(item: RecommendationCommit): RecommendationCommit {
    const staged = freezePacket(JSON.parse(researchJson(item)) as RecommendationCommit);
    this.stagedQuoteChecks.set(staged, this.clock().getTime());
    return staged;
  }

  private quoteReason(quote: any, observed: number, checkedAt: number, kickoff: number, family: ResearchFamily = 'C', marketPolicy?: string): string | null {
    if (!quote || quote.source !== 'odds_api' || quote.usedSyntheticOdds === true || quote.timestampEvidence === 'observed_snapshot'
      || quote.priceType !== 'prematch' || !String(quote.bookmaker ?? '').trim() || !Number.isFinite(quote.odds) || quote.odds <= 1) return 'real_fresh_quote_required';
    if (family === 'A' || isChallengerTeamMarketPolicy(marketPolicy) ? !appQuoteSettlementSupported(quote)
      : settleGoalQuote(quote, 0, 0).status === 'UNRESOLVED') return 'market_settlement_not_supported';
    for (const value of [quote.capturedAt, quote.updatedAt]) {
      const time = typeof value === 'string' && /(?:z|[+-]\d{2}:\d{2})$/i.test(value) ? Date.parse(value) : NaN;
      if (!Number.isFinite(time) || time > observed || time > checkedAt || time >= kickoff
        || checkedAt - time > RECOMMENDATION_QUOTE_MAX_AGE_MS || observed - time > RECOMMENDATION_QUOTE_MAX_AGE_MS) return 'real_fresh_quote_required';
    }
    return null;
  }

  async renewLeases(jobs: Array<{ id: string; leaseToken: string }>, leaseMs = 180000): Promise<boolean> {
    await this.ensureGuards();
    return this.research.runResearchTransaction(async (tx) => {
      let allOwned = true;
      const stored = await rows(tx, 'SELECT * FROM research_execution_jobs WHERE id IN (SELECT value FROM json_each(?))',
        [JSON.stringify(jobs.map(job => job.id))]);
      const byId = new Map(stored.map(row => [row.id,row]));
      const updates: { sql: string; args: any[] }[] = [];
      for (const requested of jobs) {
        const job = byId.get(requested.id), now = this.clock().getTime();
        // The kickoff cap is not a stolen or abandoned lease. Terminal cleanup is
        // performed by finishJob/commitBatch without poisoning future siblings.
        if (this.startedWhileOwned(job, requested.leaseToken, now)) continue;
        try { this.assertLease(job, requested.leaseToken, now); } catch { allOwned = false; continue; }
        const expires = iso(Math.min(now + Math.max(1000, Math.min(leaseMs, 900000)), Date.parse(job.windowEndAt), Date.parse(job.kickoffAt)));
        updates.push({ sql: 'UPDATE research_execution_jobs SET lease_expires_at=?,updated_at=? WHERE id=? AND lease_token=?',
          args: [expires, iso(now), job.id, requested.leaseToken] });
        job.leaseExpiresAt = expires;
      }
      for (let offset = 0; offset < updates.length; offset += 200) {
        const results = await tx.batch(updates.slice(offset,offset + 200));
        if (results.some(result => result.rowsAffected !== 1)) allOwned = false;
      }
      return allOwned;
    }, undefined, { retryBusy: true });
  }

  async finishJob(jobId: string, leaseToken: string, outcome: { status: 'SKIPPED' | 'ERROR'; reason: string }): Promise<any> {
    if (!['SKIPPED', 'ERROR'].includes(outcome.status) || !outcome.reason?.trim()) throw new Error('Execution finish outcome required');
    await this.ensureGuards();
    return this.research.runResearchTransaction(async (tx) => {
      const job = await first(tx, 'SELECT * FROM research_execution_jobs WHERE id=?', [jobId]);
      if (job?.status === 'COMPLETED') return job;
      const at = this.clock().getTime();
      if (this.startedWhileOwned(job, leaseToken, at)) outcome = { status: 'SKIPPED', reason: 'match_started' };
      else this.assertLease(job, leaseToken, at);
      await tx.execute({ sql: 'UPDATE research_execution_jobs SET status=?,reason=?,lease_token=NULL,lease_expires_at=NULL,updated_at=? WHERE id=? AND lease_token=?',
        args: [outcome.status, outcome.reason, iso(this.clock()), jobId, leaseToken] });
      return first(tx, 'SELECT * FROM research_execution_jobs WHERE id=?', [jobId]);
    });
  }

  private async commitPaperDecision(tx: Executor, plan: DecisionPlan, hasSharedQuote: (quote: any) => boolean,
    options: { validateOnly?: boolean; fundedAllocations?: Map<string, any> } = {}): Promise<{ decision: any; bets: any[]; quotes: any[]; candidates?: PaperSelection[] }> {
    const { item, job, inputId, decision, policy, quoteCheckedAt } = plan, portfolioId = `shadow_${decision.family}`;
    const dynamic = isDynamicFundedPolicy(policy.descriptor), funded = isFundedPolicy(policy.descriptor) || dynamic;
    const observed = Date.parse(item.inputSnapshot.observedAt), at = this.clock().getTime();
    let reason: string | null = decision.action === 'ABSTAIN' ? decision.reason ?? 'model_abstained' : decision.reason ?? null;
    const abstain = (code: string) => { reason ??= code; };
    const model = await first(tx, 'SELECT family,version,created_at FROM research_models WHERE family=? AND version=?', [decision.family, decision.modelVersion]);
    if (!model) abstain('model_not_registered');
    else if (!Number.isFinite(Date.parse(model.createdAt)) || Date.parse(model.createdAt) > observed) abstain('model_not_available_at_forecast');
    if (decision.family === 'C' && policy.descriptor.familyC?.modelVersion !== decision.modelVersion) abstain('policy_model_version_mismatch');
    if (decision.recommended !== true || decision.validated !== true || decision.action !== 'BET') abstain('positive_valid_recommendation_required');
    const configuration = decision.probabilityConfiguration;
    if (!configuration || typeof configuration !== 'object' || Array.isArray(configuration) || configuration.family !== decision.family
      || !/^[a-f0-9]{64}$/.test(decision.probabilityConfigurationHash ?? '') || researchHash(configuration) !== decision.probabilityConfigurationHash) {
      abstain('probability_configuration_identity_required');
    }
    const rejected: Array<{ selection: string | null; reason: string }> = [], candidates: PaperSelection[] = [];
    if (!reason && !Array.isArray(decision.selections)) abstain('paper_selections_required');
    // Only the declared C primary can execute, even if a caller supplies secondary candidates.
    const supplied = Array.isArray(decision.selections) ? decision.selections : [];
    const requested = decision.family === 'C' ? supplied.filter(child => child
      && child.market === decision.market && child.selection === decision.selection && child.quote && decision.quote
      && researchHash(child.quote) === researchHash(decision.quote)).slice(0, 1) : supplied;
    if (!reason && decision.family === 'C' && !requested.length) abstain('challenger_primary_selection_required');
    const archiveOnly = (candidate: { confidence?: string }) => quoteCheckedAt !== undefined && candidate.confidence === 'LOW';
    if (!reason && decision.family === 'C' && !archiveOnly(requested[0])
      && await this.hasChallengerMatchBet(tx, job.matchId)) abstain('challenger_match_already_recorded');
    if (!reason) for (const child of requested) {
      let invalid: string | null = null;
      const reject = (code: string) => { invalid ??= code; };
      if (!child || typeof child !== 'object' || !child.quote) {
        rejected.push({ selection: child?.selection ?? null, reason: 'selection_quote_mismatch' }); continue;
      }
      const quote = child.quote, quoteReason = this.quoteReason(quote, observed, quoteCheckedAt ?? at,
        Date.parse(job.kickoffAt), decision.family, policy.descriptor.familyC?.marketPolicyVersion);
      if (quoteReason) reject(quoteReason);
      if (!Number.isSafeInteger(Math.round(100 * quote.odds))) reject('invalid_paper_return');
      if (child.modelVersion !== undefined && child.modelVersion !== decision.modelVersion) reject('policy_model_version_mismatch');
      if (child.probabilityConfiguration !== undefined && researchHash(child.probabilityConfiguration) !== decision.probabilityConfigurationHash
        || child.probabilityConfigurationHash !== undefined && child.probabilityConfigurationHash !== decision.probabilityConfigurationHash) reject('probability_configuration_identity_required');
      if (typeof child.selection !== 'string' || !child.selection.trim() || child.selection !== quote.selection || child.market !== quote.market
        || child.selectionKey !== paperSelectionKey(quote)) reject('selection_quote_mismatch');
      if (!Number.isFinite(child.probability) || child.probability <= 0 || child.probability >= 1
        || !Number.isFinite(child.ev) || child.ev <= 0) reject('positive_finite_recommendation_required');
      const confidence = funded || quoteCheckedAt !== undefined ? child.confidence : child.confidence ?? decision.confidence;
      if ((decision.family === 'A' || funded && !dynamic) && !['HIGH', 'MEDIUM', 'LOW'].includes(confidence ?? '')) reject('recommendation_confidence_required');
      if (!hasSharedQuote(quote)) reject('quote_not_in_shared_snapshot');
      // The disabled market categories remain excluded, even if a caller fabricates a candidate.
      if (typeof child.market !== 'string' || ['corners', 'fouls', 'correct_score', 'exact_score'].includes(child.market)
        || child.market.startsWith('player_')) reject('market_not_allowed_for_virtual_execution');
      if (decision.family === 'C' && isChallengerStatMarket(child.market)
        && (!isChallengerTeamMarketPolicy(policy.descriptor.familyC?.marketPolicyVersion)
          || !validCStatEvidence(configuration, child.qualificationEvidence)
          || configuration.goalConfigurationHash !== policy.descriptor.familyC?.probabilityConfigurationHash)) reject('probability_configuration_identity_required');
      if (decision.family === 'C') {
        const market = usesCodeMarketEligibility(policy.descriptor.familyC) ? undefined : await first(tx, 'SELECT state FROM research_markets WHERE family=? AND model_version=? AND market=?', [decision.family, decision.modelVersion, child.market]);
        if (!challengerMarketAllowed(policy.descriptor.familyC, child.market, market?.state)) reject('market_not_allowed_for_virtual_execution');
      }
      if (invalid) rejected.push({ selection: child.selection ?? null, reason: invalid });
      else candidates.push({ ...child, confidence,
        probabilityConfiguration: configuration, probabilityConfigurationHash: decision.probabilityConfigurationHash });
    }
    candidates.sort((a, b) => researchHash(a).localeCompare(researchHash(b)));
    const archivedCandidates = bestPaperSelections(candidates.filter(archiveOnly));
    const unique = bestPaperSelections(candidates.filter(candidate => !archiveOnly(candidate)));
    let historical: any[] = [], activePaper = new Set<string>();
    if (funded && !reason && unique.length) {
      const manualSchema = await first(tx, "SELECT name FROM sqlite_master WHERE type='table' AND name='manual_model_bets'");
      historical = await rows(tx, 'SELECT selection,market,snapshot_json FROM research_bets WHERE family=? AND match_id=?', [decision.family, job.matchId]);
      if (manualSchema) historical.push(...await rows(tx, 'SELECT selection,market,snapshot_json FROM manual_model_bets WHERE family=? AND match_id=?', [decision.family, job.matchId]));
      const papers = await rows(tx, `SELECT b.selection_key FROM paper_model_bets b
        WHERE b.family=? AND b.match_id=? AND NOT EXISTS (SELECT 1 FROM paper_model_bet_cancellations c WHERE c.bet_id=b.id)`, [decision.family, job.matchId]);
      activePaper = new Set(papers.map(row => row.selectionKey));
      // A transition must cancel paper evidence before freezing a new decision, so the same job can be retried.
      if (unique.some(child => activePaper.has(child.selectionKey))) throw new Error('active_paper_selection_requires_cancellation');
    }
    const matchesHistorical = (child: PaperSelection, row: any): boolean => {
      const quote = row.snapshot?.quote;
      const lineMarkets = ['totals', 'team_totals', 'european_handicap', 'asian_handicap', 'shots', 'shots_on_target', 'yellow_cards', 'cards_total'];
      const complete = quote && typeof quote.market === 'string' && typeof quote.side === 'string'
        && (!lineMarkets.includes(quote.market) || typeof quote.line === 'number' && Number.isFinite(quote.line))
        && (quote.market !== 'team_totals' || ['home', 'away'].includes(quote.team));
      if (complete) return paperSelectionKey(quote) === child.selectionKey;
      // Missing legacy quote fields cannot identify another line: only exact canonical keys are safe.
      return row.market === child.market && typeof row.selection === 'string'
        && row.selection.trim().toLowerCase() === child.selection.trim().toLowerCase();
    };
    const dynamicSchema = funded && !!await first(tx, "SELECT name FROM sqlite_master WHERE type='table' AND name='dynamic_model_bets'");
    const fundedCancellationSchema = dynamic && !!await first(tx, "SELECT name FROM sqlite_master WHERE type='table' AND name='funded_model_bet_cancellations'");
    const priorFundedQuery = fundedCancellationSchema
      ? 'SELECT id FROM funded_model_bets WHERE family=? AND match_id=? AND selection_key=? AND NOT EXISTS (SELECT 1 FROM funded_model_bet_cancellations c WHERE c.bet_id=funded_model_bets.id)'
      : 'SELECT id FROM funded_model_bets WHERE family=? AND match_id=? AND selection_key=?';
    const selected: PaperSelection[] = [];
    for (const child of unique) {
      if (await first(tx, `SELECT id FROM ${dynamic ? 'dynamic_model_bets' : funded ? 'funded_model_bets' : 'paper_model_bets'} WHERE family=? AND match_id=? AND selection_key=?`, [decision.family, job.matchId, child.selectionKey])
        || dynamic && await first(tx, priorFundedQuery, [decision.family, job.matchId, child.selectionKey])
        || funded && !dynamic && dynamicSchema && await first(tx, 'SELECT id FROM dynamic_model_bets WHERE family=? AND match_id=? AND selection_key=?', [decision.family, job.matchId, child.selectionKey])) {
        rejected.push({ selection: child.selection, reason: funded ? 'funded_selection_already_recorded' : 'paper_selection_already_recorded' });
      } else if (funded && historical.some(row => matchesHistorical(child, row))) {
        rejected.push({ selection: child.selection, reason: 'historical_selection_already_recorded' });
      } else selected.push(child);
    }
    if (options.validateOnly) return { decision: null, bets: [], quotes: [], candidates: reason ? [] : selected };
    if (funded) {
      for (let index = selected.length - 1; index >= 0; index--) {
        const child = selected[index], allocation = options.fundedAllocations?.get(JSON.stringify([job.matchId, decision.family, child.selectionKey]));
        if (!allocation || allocation.reason) {
          rejected.push({ selection: child.selection, reason: allocation?.reason ?? 'allocation_missing' }); selected.splice(index, 1);
        } else selected[index] = { ...child, ...allocation };
      }
    }
    const placedSelectionKeys = new Set(selected.map(candidate => candidate.selectionKey));
    const archivedSelections = archivedCandidates.filter(candidate => !placedSelectionKeys.has(candidate.selectionKey)).map(archiveSelection);
    if (!selected.length) reason ??= rejected[0]?.reason ?? (archivedSelections.length ? LOW_ARCHIVE_REASON : 'no_positive_paper_selections');
    const id = randomUUID(), createdAt = iso(at), action = selected.length && !reason ? 'BET' : 'ABSTAIN';
    const { suggestedStakePercent: _suggested, stakePercent: _percent, equityBasisCents: _equity, ...parent } = decision;
    const mode = dynamic ? DYNAMIC_STAKE_MODE : funded ? FUNDED_ACCOUNTING_MODE : PAPER_ACCOUNTING_MODE;
    const recordedSelections: Array<PaperSelection & { quoteReceipt: ReturnType<typeof automaticQuoteReceipt> }> = action === 'BET' ? selected.map(child => ({ ...child,
      quoteReceipt: automaticQuoteReceipt(inputId, child.quote, createdAt) })) : [];
    const evidence = { ...item.inputSnapshot.match, ...parent, ...(recordedSelections[0] ?? {}), action, reason,
      decisionMode: mode, accountingMode: mode, stakeMode: mode,
      ...(funded ? {} : { fixedStakeUnits: 1, stakeUnits: action === 'BET' ? 1 : 0, stakeCents: action === 'BET' ? 100 : 0,
        totalStakeUnits: action === 'BET' ? selected.length : 0 }), selections: recordedSelections, rejectedSelections: rejected,
      archivedSelections: archivedSelections.length ? archivedSelections : undefined,
      policyHash: job.policyHash, policyVersion: policy.version, runId: job.runId, matchId: job.matchId,
      kickoffAt: job.kickoffAt, portfolioId, originDecisionId: decision.originDecisionId, effectiveExecutionDecisionId: id,
      originInputId: item.originInputId, inputId, inputHash: researchHash(item.inputSnapshot),
      quoteCheck: quoteCheckedAt === undefined ? undefined : { version: NIGHTLY_QUOTE_CHECK_VERSION, checkedAt: iso(quoteCheckedAt) } };
    await tx.execute({ sql: `INSERT INTO research_execution_decisions(id,input_id,origin_decision_id,family,model_version,portfolio_id,action,market,selection,reason,snapshot_json,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, args: [id, inputId, decision.originDecisionId, decision.family, decision.modelVersion, portfolioId,
      action, selected[0]?.market ?? decision.market ?? '', selected[0]?.selection ?? decision.selection ?? null, reason, researchJson(evidence), createdAt] });
    const bets: any[] = [];
    for (const child of recordedSelections) {
      this.assertLease(job, item.leaseToken, this.clock().getTime());
      if (funded) {
        const betId = `${dynamic ? 'dynamic' : 'funded'}:${randomUUID()}`, snapshot = { ...evidence, ...child, modelVersion: decision.modelVersion,
          selections: undefined, rejectedSelections: undefined, archivedSelections: undefined, quoteCheck: evidence.quoteCheck };
        if (dynamic) await tx.execute({ sql: `INSERT INTO dynamic_model_bets
          (id,execution_decision_id,origin_decision_id,input_id,policy_hash,portfolio_id,family,match_id,model_version,market,selection,selection_key,odds,stake_cents,stake_percent,stake_basis_points,base_equity_cents,confidence,snapshot_json,placed_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, args: [betId,id,decision.originDecisionId,inputId,job.policyHash,portfolioId,decision.family,job.matchId,
          decision.modelVersion,child.market,child.selection,child.selectionKey,child.quote.odds,child.stakeCents,child.stakePercent,child.stakeBasisPoints,child.baseEquityCents,child.confidence ?? null,researchJson(snapshot),createdAt] });
        else await tx.execute({ sql: `INSERT INTO funded_model_bets
          (id,execution_decision_id,origin_decision_id,input_id,policy_hash,portfolio_id,family,match_id,model_version,market,selection,selection_key,odds,stake_cents,stake_percent,base_available_cents,confidence,snapshot_json,placed_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, args: [betId,id,decision.originDecisionId,inputId,job.policyHash,portfolioId,decision.family,job.matchId,
          decision.modelVersion,child.market,child.selection,child.selectionKey,child.quote.odds,child.stakeCents,child.stakePercent,child.baseAvailableCents,child.confidence,researchJson(snapshot),createdAt] });
        await tx.execute({ sql: `INSERT INTO research_ledger(id,portfolio_id,bet_id,event,available_delta_cents,committed_delta_cents,created_at)
          VALUES (?,?,NULL,'STAKE',?,?,?)`, args: [`stake:${betId}`,portfolioId,-child.stakeCents,child.stakeCents,createdAt] });
        bets.push({ id: betId, executionDecisionId: id, originDecisionId: decision.originDecisionId, inputId, policyHash: job.policyHash,
          family: decision.family, portfolioId, matchId: job.matchId, modelVersion: decision.modelVersion, market: child.market,
          selection: child.selection, selectionKey: child.selectionKey, odds: child.quote.odds, stakeCents: child.stakeCents,
          snapshot, placedAt: createdAt, status: 'PENDING' });
        continue;
      }
      const betId = `paper:${randomUUID()}`, snapshot = { ...evidence, ...child, modelVersion: decision.modelVersion,
        stakeCents: 100, stakeUnits: 1, totalStakeUnits: 1, selections: undefined, rejectedSelections: undefined, archivedSelections: undefined,
        quoteCheck: evidence.quoteCheck };
      await tx.execute({ sql: `INSERT INTO paper_model_bets
        (id,execution_decision_id,origin_decision_id,input_id,policy_hash,family,match_id,model_version,market,selection,selection_key,odds,stake_cents,snapshot_json,placed_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,100,?,?)`, args: [betId, id, decision.originDecisionId, inputId, job.policyHash, decision.family,
        job.matchId, decision.modelVersion, child.market, child.selection, child.selectionKey, child.quote.odds, researchJson(snapshot), createdAt] });
      bets.push({ id: betId, executionDecisionId: id, originDecisionId: decision.originDecisionId, inputId, policyHash: job.policyHash,
        family: decision.family, portfolioId, matchId: job.matchId, modelVersion: decision.modelVersion, market: child.market,
        selection: child.selection, selectionKey: child.selectionKey, odds: child.quote.odds, stakeCents: 100,
        stakeUnits: 1, accountingMode: PAPER_ACCOUNTING_MODE, snapshot, placedAt: createdAt, status: 'PENDING' });
    }
    return { decision: { id, ...evidence, createdAt }, bets,
      quotes: [...archivedSelections, ...(action === 'BET' ? selected : [])].map(child => child.quote) };
  }

  private async hasChallengerMatchBet(tx: Executor, matchId: string): Promise<boolean> {
    const tables = (await rows(tx, CHALLENGER_BET_SCHEMA_SQL)).map(row => row.name);
    // The write transaction serializes admission across policies and model versions.
    // Existing manual bets also block a new automatic bet; manual write rules stay unchanged.
    const query = challengerBetQuery(tables, matchId);
    return Boolean(await first(tx, query.sql, query.args));
  }

  /** Batch the reads and writes of new ordinary paper jobs while retaining the same validators. */
  private async preparePaperBatch(tx: Transaction, prepared: RecommendationCommit[]): Promise<{ executor: Executor; jobs: any[]; policies: any[]; flush: () => Promise<void> } | null> {
    type Statement = { sql: string; args: any[] };
    const key = (statement: Statement) => JSON.stringify([statement.sql, statement.args]);
    const cache = new Map<string, any>();
    const fetch = async (statements: Statement[]) => {
      const missing = [...new Map(statements.filter((s) => !cache.has(key(s))).map((s) => [key(s), s])).values()];
      if (!missing.length) return;
      const results = await tx.batch(missing);
      missing.forEach((statement, index) => cache.set(key(statement), results[index]));
    };
    const jobQuery = (id: string): Statement => ({ sql: 'SELECT * FROM research_execution_jobs WHERE id=?', args: [id] });
    const fixtureSchema: Statement = { sql: "SELECT name FROM sqlite_master WHERE type='table' AND name='matches'", args: [] };
    const manualSchema: Statement = { sql: "SELECT name FROM sqlite_master WHERE type='table' AND name='manual_model_bets'", args: [] };
    const dynamicSchema: Statement = { sql: "SELECT name FROM sqlite_master WHERE type='table' AND name='dynamic_model_bets'", args: [] };
    const fundedCancellationSchema: Statement = { sql: "SELECT name FROM sqlite_master WHERE type='table' AND name='funded_model_bet_cancellations'", args: [] };
    const challengerSchema: Statement = { sql: CHALLENGER_BET_SCHEMA_SQL, args: [] };
    await fetch([fixtureSchema, manualSchema, dynamicSchema, fundedCancellationSchema, challengerSchema, ...prepared.map((item) => jobQuery(item.jobId))]);
    const challengerTables = cache.get(key(challengerSchema)).rows.map((row: any) => row.name);
    const jobs = prepared.map((item) => object(cache.get(key(jobQuery(item.jobId))).rows[0]));
    // Completed jobs retain the immutable replay path. Dynamic recovery uses this
    // write batch after checking its source against the real transaction.
    if (jobs.some((job) => !job || job.status === 'COMPLETED')) return null;
    const policyQuery = (hash: string): Statement => ({ sql: 'SELECT * FROM research_execution_policies WHERE hash=?', args: [hash] });
    await fetch(jobs.map((job) => policyQuery(job.policyHash)));
    const policies = jobs.map((job) => object(cache.get(key(policyQuery(job.policyHash))).rows[0]));
    if (policies.some((policy) => !policy || !(isPaperPolicy(policy.descriptor) || isFundedPolicy(policy.descriptor) || isDynamicFundedPolicy(policy.descriptor))
      || (Object.prototype.hasOwnProperty.call(policy.descriptor, 'recovery') && !isDynamicFundedPolicy(policy.descriptor)))) return null;
    if (policies.some(policy => policy.descriptor.recovery) && new Set(jobs.map(job => job.matchId)).size !== jobs.length) {
      throw new Error('Duplicate fixture in technical recovery batch');
    }
    const hasFixtures = cache.get(key(fixtureSchema)).rows.length > 0;
    const statements: Statement[] = [];
    prepared.forEach((item, index) => {
      const job = jobs[index];
      const dynamic = isDynamicFundedPolicy(policies[index].descriptor), funded = isFundedPolicy(policies[index].descriptor) || dynamic;
      statements.push({ sql: 'SELECT i.id,j.match_id,j.created_at FROM research_inputs i JOIN research_jobs j ON j.id=i.job_id WHERE i.id=?', args: [item.originInputId] });
      if (hasFixtures) statements.push({ sql: 'SELECT date,home_goals,away_goals FROM matches WHERE match_id=?', args: [job.matchId] });
      for (const decision of item.decisions) {
        if (decision.family === 'C') statements.push(challengerBetQuery(challengerTables, job.matchId));
        if (funded) statements.push({ sql: `SELECT p.id,COALESCE(SUM(l.available_delta_cents),0) AS available_cents,
          COALESCE(SUM(l.available_delta_cents+l.committed_delta_cents),0) AS equity_cents
          FROM research_portfolios p LEFT JOIN research_ledger l ON l.portfolio_id=p.id WHERE p.id=? GROUP BY p.id`, args: [`shadow_${decision.family}`] });
        if (funded) {
          statements.push({ sql: 'SELECT selection,market,snapshot_json FROM research_bets WHERE family=? AND match_id=?', args: [decision.family, job.matchId] });
          if (cache.get(key(manualSchema)).rows.length) statements.push({ sql: 'SELECT selection,market,snapshot_json FROM manual_model_bets WHERE family=? AND match_id=?', args: [decision.family, job.matchId] });
          statements.push({ sql: `SELECT b.selection_key FROM paper_model_bets b
        WHERE b.family=? AND b.match_id=? AND NOT EXISTS (SELECT 1 FROM paper_model_bet_cancellations c WHERE c.bet_id=b.id)`, args: [decision.family, job.matchId] });
        }
        statements.push({ sql: 'SELECT id,input_id,family,portfolio_id FROM research_decisions WHERE id=?', args: [decision.originDecisionId] });
        statements.push({ sql: 'SELECT family,version,created_at FROM research_models WHERE family=? AND version=?', args: [decision.family, decision.modelVersion] });
        if (Array.isArray(decision.selections)) for (const child of decision.selections) {
          if (!child || typeof child.market !== 'string' || typeof child.selectionKey !== 'string') continue;
          if (decision.family === 'C') statements.push({ sql: 'SELECT state FROM research_markets WHERE family=? AND model_version=? AND market=?', args: [decision.family, decision.modelVersion, child.market] });
          for (const table of funded ? ['funded_model_bets', ...(cache.get(key(dynamicSchema)).rows.length ? ['dynamic_model_bets'] : [])] : ['paper_model_bets']) {
            const filter = dynamic && table === 'funded_model_bets' && cache.get(key(fundedCancellationSchema)).rows.length
              ? ' AND NOT EXISTS (SELECT 1 FROM funded_model_bet_cancellations c WHERE c.bet_id=funded_model_bets.id)' : '';
            statements.push({ sql: `SELECT id FROM ${table} WHERE family=? AND match_id=? AND selection_key=?${filter}`, args: [decision.family, job.matchId, child.selectionKey] });
          }
        }
      }
    });
    await fetch(statements);
    const writes: Statement[] = [];
    const executor = { execute: async (statement: Statement) => {
      const normalized = { sql: statement.sql, args: statement.args ?? [] };
      if (/^\s*(INSERT|UPDATE)\b/i.test(normalized.sql)) {
        writes.push(normalized);
        if (/^\s*INSERT INTO paper_model_bets\b/i.test(normalized.sql)) {
          const args = normalized.args;
          cache.set(key({ sql: 'SELECT id FROM paper_model_bets WHERE family=? AND match_id=? AND selection_key=?', args: [args[5], args[6], args[10]] }), { rows: [{ id: args[0] }] });
          if (args[5] === 'C') cache.set(key(challengerBetQuery(challengerTables, args[6])), { rows: [{ id: args[0] }] });
        } else if (/^\s*INSERT INTO funded_model_bets\b/i.test(normalized.sql)) {
          const args = normalized.args;
          cache.set(key({ sql: 'SELECT id FROM funded_model_bets WHERE family=? AND match_id=? AND selection_key=?', args: [args[6], args[7], args[11]] }), { rows: [{ id: args[0] }] });
          if (args[6] === 'C') cache.set(key(challengerBetQuery(challengerTables, args[7])), { rows: [{ id: args[0] }] });
        } else if (/^\s*INSERT INTO dynamic_model_bets\b/i.test(normalized.sql)) {
          const args = normalized.args;
          cache.set(key({ sql: 'SELECT id FROM dynamic_model_bets WHERE family=? AND match_id=? AND selection_key=?', args: [args[6], args[7], args[11]] }), { rows: [{ id: args[0] }] });
          if (args[6] === 'C') cache.set(key(challengerBetQuery(challengerTables, args[7])), { rows: [{ id: args[0] }] });
        } else if (/^\s*UPDATE research_execution_jobs SET status='COMPLETED'/i.test(normalized.sql)) {
          const query = jobQuery(normalized.args[1]), result = cache.get(key(query));
          cache.set(key(query), { ...result, rows: [{ ...result.rows[0], status: 'COMPLETED', updated_at: normalized.args[0] }] });
        }
        return { rows: [], rowsAffected: 1, columns: [], columnTypes: [], lastInsertRowid: undefined };
      }
      const result = cache.get(key(normalized));
      if (!result) throw new Error('Paper batch attempted an unplanned read');
      return result;
    } } as Executor;
    return { executor, jobs, policies, flush: async () => { if (writes.length) await tx.batch(writes); } };
  }

  async commitBatch(prepared: RecommendationCommit[], now: string | Date = this.clock()): Promise<any> {
    // Any crossing detected even at the last pre-commit fence rolls the entire
    // attempt back. Rebuild the same global allocation for the surviving cohort;
    // never refresh its quotes or retain partial wallet writes.
    let active = prepared;
    const missedJobs: any[] = [];
    for (;;) {
      try { return { ...await this.commitBatchAttempt(active, now), missedJobs }; }
      catch (error) {
        if (!(error instanceof ExecutionMatchStarted) || !error.rollbackConfirmed) throw error;
        const expired = active.find(item => item.jobId === error.jobId && item.leaseToken === error.leaseToken);
        if (!expired) throw error;
        missedJobs.push(await this.finishJob(error.jobId, error.leaseToken, { status: 'SKIPPED', reason: 'match_started' }));
        active = active.filter(item => item !== expired);
      }
    }
  }

  private async commitBatchAttempt(prepared: RecommendationCommit[], now: string | Date): Promise<any> {
    iso(now); if (!prepared.length) return { decisions: [], bets: [], jobs: [] };
    if (new Set(prepared.map((item) => item.jobId)).size !== prepared.length) throw new Error('Duplicate execution job in batch');
    await this.ensureGuards();
    const calendarExpiries: number[] = [];
    const finalChecks: Array<{ job: any; token: string; quote?: any; observed: number; quoteCheckedAt?: number;
      family?: ResearchFamily; marketPolicy?: string }> = [];
    return this.research.runResearchTransaction(async (transaction) => {
      // A retry starts with fresh atomic validation and no checks from the rolled-back attempt.
      calendarExpiries.length = 0;
      finalChecks.length = 0;
      // Read the reset marker from this same transaction before the batch proxy is built.
      const cutoff = await challengerHistoryCutoff(transaction);
      const bulk = await this.preparePaperBatch(transaction, prepared);
      const tx: Executor = bulk?.executor ?? transaction;
      const decisions: any[] = [], bets: any[] = [], completedJobs: any[] = [];
      const plans: DecisionPlan[] = [];
      const recoveryContexts = new Map<string, any>();
      const bulkEvidence = new Map<string, RecoveryEvidence>();
      if (bulk) {
        const scopes = new Map<string, { policy: any; lookups: RecoveryLookup[] }>();
        bulk.jobs.forEach((job, i) => {
          if (!bulk.policies[i].descriptor.recovery) return;
          const scope = scopes.get(job.policyHash) ?? { policy: bulk.policies[i], lookups: [] };
          scope.lookups.push({ matchId: job.matchId, excludedJobId: job.id, currentSnapshot: prepared[i].inputSnapshot });
          scopes.set(job.policyHash, scope);
        });
        for (const [hash, scope] of scopes) {
          const context = await this.recoveryContext(transaction, scope.policy);
          recoveryContexts.set(hash, context);
          for (const [matchId, evidence] of await this.recoveryEvidence(transaction, context, scope.lookups)) bulkEvidence.set(matchId, evidence);
        }
      }
      const hasFixtures = await first(tx, "SELECT name FROM sqlite_master WHERE type='table' AND name='matches'");
      for (const item of prepared) {
        const job = await first(tx, 'SELECT * FROM research_execution_jobs WHERE id=?', [item.jobId]);
        if (!job) throw new Error('Execution job not found');
        if (predatesChallengerReset(job.createdAt, cutoff)) throw new Error('Execution job predates challenger history reset');
        const ordered = [...item.decisions].sort((a, b) => a.family.localeCompare(b.family));
        const decisionsHash = researchHash(ordered), inputHash = researchHash(item.inputSnapshot);
        // Replaying the original batch after an isolated kickoff must not revive
        // that terminal job or prevent replay of its already committed siblings.
        if (job.status === 'SKIPPED' && job.reason === 'match_started') continue;
        if (job.status === 'COMPLETED') {
          const stored = await first(tx, 'SELECT id,input_hash,decisions_hash,origin_input_id FROM research_execution_inputs WHERE job_id=?', [job.id]);
          if (!stored || stored.inputHash !== inputHash || stored.decisionsHash !== decisionsHash || stored.originInputId !== item.originInputId) throw new Error('Completed execution evidence is immutable');
          decisions.push(...await rows(tx, 'SELECT * FROM research_execution_decisions WHERE input_id=?', [stored.id]));
          bets.push(...await rows(tx, 'SELECT b.* FROM research_bets b JOIN research_execution_decisions d ON d.id=b.execution_decision_id WHERE d.input_id=?', [stored.id]));
          const policy = await first(tx, 'SELECT descriptor_json FROM research_execution_policies WHERE hash=?', [job.policyHash]);
          if (isPaperPolicy(policy?.descriptor)) bets.push(...await listPaperBetViews(tx, { matchId: job.matchId }).then(rows => rows.filter(row => row.inputId === stored.id)));
          if (isFundedPolicy(policy?.descriptor)) bets.push(...await listFundedBetViews(tx, { matchId: job.matchId }).then(rows => rows.filter(row => row.inputId === stored.id)));
          if (isDynamicFundedPolicy(policy?.descriptor)) bets.push(...await listDynamicBetViews(tx, { matchId: job.matchId }).then(rows => rows.filter(row => row.inputId === stored.id)));
          completedJobs.push(job); continue;
        }
        const at = this.clock().getTime(); this.assertLease(job, item.leaseToken, at);
        const policy = await first(tx, 'SELECT * FROM research_execution_policies WHERE hash=?', [job.policyHash]);
        if (!policy || researchHash(policy.descriptor) !== job.policyHash) throw new Error('Execution policy identity mismatch');
        if (!recoveryContexts.has(job.policyHash)) recoveryContexts.set(job.policyHash, await this.recoveryContext(transaction, policy));
        const context = recoveryContexts.get(job.policyHash);
        const evidence = bulk ? bulkEvidence.get(job.matchId) : context ? (await this.recoveryEvidence(transaction, context,
          [{ matchId: job.matchId, excludedJobId: job.id, currentSnapshot: item.inputSnapshot }])).get(job.matchId) : undefined;
        const recoveryReason = this.recoveryAdmissionReason(evidence, cutoff, context,
          { ...job, originInputId: item.originInputId,
            originDecisionIds: Object.fromEntries(ordered.map((decision) => [decision.family, decision.originDecisionId])) }, at, item);
        if (recoveryReason) throw new Error(`Technical recovery commit rejected: ${recoveryReason}`);
        const source = recoveryContexts.get(job.policyHash)?.sources.find((s: any) => s.matchId === job.matchId);
        if (staleCalendarPair(source?.reasons)) {
          const receipt = evidence?.currentReceipt ?? null;
          if (!receipt || !calendarRecovered(item.inputSnapshot, job.claimedAt, this.clock().getTime(), receipt)) {
            throw new Error('Technical recovery requires a fresh verified calendar');
          }
          calendarExpiries.push(Date.parse(receipt.acquiredAt) + SOURCE_FEED_COOLDOWN_MS);
        }
        const origin = await first(tx, `SELECT i.id,j.match_id,j.created_at FROM research_inputs i JOIN research_jobs j ON j.id=i.job_id WHERE i.id=?`, [item.originInputId]);
        if (!origin || origin.matchId !== job.matchId) throw new Error('Execution origin input mismatch');
        if (predatesChallengerReset(origin.createdAt, cutoff)) throw new Error('Execution origin predates challenger history reset');
        if (hasFixtures) {
          const fixture = await first(tx, 'SELECT date,home_goals,away_goals FROM matches WHERE match_id=?', [job.matchId]);
          if (!fixture || Date.parse(fixture.date) !== Date.parse(job.kickoffAt) || fixture.homeGoals != null || fixture.awayGoals != null) throw new Error('Execution fixture changed before commit');
        }
        const observed = Date.parse(iso(item.inputSnapshot?.observedAt));
        if (observed > at || observed < Date.parse(job.claimedAt) || observed >= Date.parse(job.kickoffAt)) throw new Error('Execution snapshot must follow claim and precede kickoff');
        const quoteCheckedAt = this.stagedQuoteChecks.get(item);
        if (quoteCheckedAt !== undefined && (!Number.isFinite(quoteCheckedAt) || quoteCheckedAt < observed || quoteCheckedAt > at)) {
          throw new Error('Execution quote check must follow observation and precede commit');
        }
        if (!Array.isArray(item.inputSnapshot.quotes)) throw new Error('Shared execution quotes required');
        if (item.inputSnapshot.match?.matchId && item.inputSnapshot.match.matchId !== job.matchId) throw new Error('Execution snapshot fixture mismatch');
        if (item.inputSnapshot.metadata?.policy && researchHash(item.inputSnapshot.metadata.policy) !== job.policyHash) throw new Error('Execution snapshot policy mismatch');
        if (item.decisions.length !== 2 || ordered.map((d) => d.family).join(',') !== 'A,C') throw new Error('Paired execution A/C decisions required');
        const inputId = randomUUID();
        await tx.execute({ sql: `INSERT INTO research_execution_inputs(id,job_id,origin_input_id,input_hash,decisions_hash,snapshot_json,captured_at,kickoff_at) VALUES (?,?,?,?,?,?,?,?)`,
          args: [inputId, job.id, item.originInputId, inputHash, decisionsHash, researchJson(item.inputSnapshot), iso(quoteCheckedAt ?? at), job.kickoffAt] });
        for (const decision of ordered) plans.push({ item, job, inputId, decision, policy, quoteCheckedAt });
        finalChecks.push({ job, token: item.leaseToken, observed });
      }
      plans.sort((a, b) => a.decision.family.localeCompare(b.decision.family)
        || Number(b.decision.score ?? b.decision.ev ?? 0) - Number(a.decision.score ?? a.decision.ev ?? 0) || a.job.matchId.localeCompare(b.job.matchId));
      const equityBasis = new Map<string, number>();
      const paperQuoteChecks = new Map<RecommendationCommit, (quote: any) => boolean>();
      const fundedAllocations = new Map<string, any>();
      for (const family of ['A', 'C'] as const) {
        const candidates: Array<{ key: string; confidence?: unknown; ev?: number; suggestedStakePercent?: unknown }> = [];
        const challengerMatches = new Set<string>();
        const fundedPlans = plans.filter(plan => plan.decision.family === family && (isFundedPolicy(plan.policy.descriptor) || isDynamicFundedPolicy(plan.policy.descriptor)));
        if (!fundedPlans.length) continue;
        const dynamic = isDynamicFundedPolicy(fundedPlans[0].policy.descriptor);
        if (fundedPlans.some(plan => isDynamicFundedPolicy(plan.policy.descriptor) !== dynamic)) throw new Error('Mixed funded accounting policies in batch');
        const portfolioId = `shadow_${family}`;
        const portfolio = await first(tx, `SELECT p.id,COALESCE(SUM(l.available_delta_cents),0) AS available_cents,
          COALESCE(SUM(l.available_delta_cents+l.committed_delta_cents),0) AS equity_cents
          FROM research_portfolios p LEFT JOIN research_ledger l ON l.portfolio_id=p.id WHERE p.id=? GROUP BY p.id`, [portfolioId]);
        if (!portfolio) throw new Error('Execution portfolio not initialized');
        for (const plan of fundedPlans) {
          if (family === 'C' && challengerMatches.has(plan.job.matchId)) continue;
          const hashes = new Set(plan.item.inputSnapshot.quotes.map((quote: any) => researchHash(quote)));
          const validated = await this.commitPaperDecision(tx, plan, quote => hashes.has(researchHash(quote)), { validateOnly: true });
          if (family === 'C' && validated.candidates?.length) challengerMatches.add(plan.job.matchId);
          for (const child of validated.candidates ?? []) candidates.push({ key: JSON.stringify([plan.job.matchId, family, child.selectionKey]),
            confidence: child.confidence, ev: child.ev, suggestedStakePercent: child.suggestedStakePercent });
        }
        for (const allocation of dynamic ? allocateDynamicStakes(candidates, Number(portfolio.availableCents), Number(portfolio.equityCents))
          : allocateConfidenceStakes(candidates, Number(portfolio.availableCents))) fundedAllocations.set(allocation.key, allocation);
      }
      for (const plan of plans) {
        const { item, job, decision, quoteCheckedAt } = plan, at = this.clock().getTime(); this.assertLease(job, item.leaseToken, at);
        const portfolioId = `shadow_${decision.family}`;
        if (decision.portfolioId && decision.portfolioId !== portfolioId) throw new Error('Execution uses only independent shadow portfolios');
        const origin = await first(tx, 'SELECT id,input_id,family,portfolio_id FROM research_decisions WHERE id=?', [decision.originDecisionId]);
        if (!origin || origin.inputId !== item.originInputId || origin.family !== decision.family || origin.portfolioId !== portfolioId) throw new Error('Execution origin decision mismatch');
        if (isPaperPolicy(plan.policy.descriptor) || isFundedPolicy(plan.policy.descriptor) || isDynamicFundedPolicy(plan.policy.descriptor)) {
          if (!paperQuoteChecks.has(item)) {
            const hashes = new Set<string>(); let next = 0;
            paperQuoteChecks.set(item, (quote: any) => {
              if (!item.inputSnapshot.quotes.length) return false;
              const target = researchHash(quote);
              if (hashes.has(target)) return true;
              while (next < item.inputSnapshot.quotes.length) {
                const hash = researchHash(item.inputSnapshot.quotes[next++]);
                hashes.add(hash); if (hash === target) return true;
              }
              return false;
            });
          }
          const paper = await this.commitPaperDecision(tx, plan, paperQuoteChecks.get(item)!, { fundedAllocations });
          decisions.push(paper.decision); bets.push(...paper.bets);
          for (const quote of paper.quotes) finalChecks.push({ job, token: item.leaseToken, quote, quoteCheckedAt,
            observed: Date.parse(item.inputSnapshot.observedAt), family: decision.family, marketPolicy: plan.policy.descriptor.familyC?.marketPolicyVersion });
          continue;
        }
        const portfolio = await first(tx, `SELECT p.id,COALESCE(SUM(l.available_delta_cents),0) AS available_cents,
          COALESCE(SUM(l.committed_delta_cents),0) AS committed_cents,
          COALESCE(SUM(l.available_delta_cents+l.committed_delta_cents),0) AS equity_cents
          FROM research_portfolios p LEFT JOIN research_ledger l ON l.portfolio_id=p.id WHERE p.id=? GROUP BY p.id`, [portfolioId]);
        if (!portfolio) throw new Error('Execution portfolio not initialized');
        if (!equityBasis.has(portfolioId)) equityBasis.set(portfolioId, Number(portfolio.equityCents));
        let reason: string | null = decision.action === 'ABSTAIN' ? decision.reason ?? 'model_abstained' : decision.reason ?? null;
        const abstain = (code: string) => { reason ??= code; };
        const model = await first(tx, 'SELECT family,version,created_at FROM research_models WHERE family=? AND version=?', [decision.family, decision.modelVersion]);
        const market = await first(tx, 'SELECT market,state FROM research_markets WHERE family=? AND model_version=? AND market=?', [decision.family, decision.modelVersion, decision.market ?? '']);
        if (!model) abstain('model_not_registered');
        else if (!Number.isFinite(Date.parse(model.createdAt)) || Date.parse(model.createdAt) > Date.parse(item.inputSnapshot.observedAt)) abstain('model_not_available_at_forecast');
        if (decision.family === 'C' && plan.policy.descriptor.familyC?.modelVersion
          && decision.modelVersion !== plan.policy.descriptor.familyC.modelVersion) abstain('policy_model_version_mismatch');
        if (decision.family === 'C' && !challengerMarketAllowed(plan.policy.descriptor.familyC, decision.market ?? '', market?.state)) abstain('market_not_allowed_for_virtual_execution');
        if (decision.recommended !== true || decision.validated !== true || decision.action !== 'BET') abstain('positive_valid_recommendation_required');
        if (decision.family === 'A' && !['HIGH', 'MEDIUM', 'LOW'].includes(decision.confidence ?? '')) abstain('recommendation_confidence_required');
        if (!Number.isFinite(decision.probability) || decision.probability <= 0 || decision.probability >= 1
          || !Number.isFinite(decision.ev) || decision.ev <= 0) abstain('positive_finite_recommendation_required');
        const configuration = decision.probabilityConfiguration;
        if (!configuration || typeof configuration !== 'object' || Array.isArray(configuration) || configuration.family !== decision.family
          || !/^[a-f0-9]{64}$/.test(decision.probabilityConfigurationHash ?? '') || researchHash(configuration) !== decision.probabilityConfigurationHash) {
          abstain('probability_configuration_identity_required');
        }
        const observed = Date.parse(item.inputSnapshot.observedAt), quote = decision.quote;
        const quoteReason = this.quoteReason(quote, observed, quoteCheckedAt ?? at, Date.parse(job.kickoffAt), decision.family, plan.policy.descriptor.familyC?.marketPolicyVersion); if (quoteReason) abstain(quoteReason);
        if (decision.family === 'C' && isChallengerStatMarket(decision.market ?? '')
          && (!isChallengerTeamMarketPolicy(plan.policy.descriptor.familyC?.marketPolicyVersion)
            || !validCStatEvidence(configuration, decision.qualificationEvidence)
            || configuration.goalConfigurationHash !== plan.policy.descriptor.familyC?.probabilityConfigurationHash)) abstain('probability_configuration_identity_required');
        if (quote && !item.inputSnapshot.quotes.some((shared: any) => researchHash(shared) === researchHash(quote))) abstain('quote_not_in_shared_snapshot');
        if (!decision.selection?.trim() || quote?.selection !== decision.selection || quote?.market !== decision.market) abstain('selection_quote_mismatch');
        const archivedSelections = !reason && quoteCheckedAt !== undefined && decision.confidence === 'LOW'
          ? [archiveSelection({ market: decision.market!, selection: decision.selection!, selectionKey: paperSelectionKey(quote as PaperSelection['quote']),
            quote: quote as PaperSelection['quote'], probability: decision.probability!, ev: decision.ev! })] : undefined;
        if (archivedSelections) abstain(LOW_ARCHIVE_REASON);
        const percent = decision.family === 'C' ? 1 : decision.suggestedStakePercent;
        const basisPoints = Number.isFinite(percent) ? Math.round(percent * 100) : 0;
        if (!Number.isFinite(percent) || percent <= 0 || percent > 5 || Math.abs(percent * 100 - basisPoints) > 1e-7) abstain('invalid_recommended_stake');
        const stakeCents = Math.floor(equityBasis.get(portfolioId)! * basisPoints / 10000);
        if (stakeCents <= 0 || !Number.isSafeInteger(stakeCents) || stakeCents > Number(portfolio.availableCents)) abstain('insufficient_virtual_capital');
        if (Number(portfolio.committedCents) + stakeCents > Math.floor(Number(portfolio.equityCents) * .05)) abstain('virtual_exposure_limit');
        if (await first(tx, 'SELECT id FROM research_bets WHERE portfolio_id=? AND match_id=?', [portfolioId, job.matchId])
          || await this.research.hasManualBet(tx, portfolioId, job.matchId)) abstain('one_bet_per_portfolio_match');
        if (decision.family === 'C' && await this.hasChallengerMatchBet(tx, job.matchId)) abstain('challenger_match_already_recorded');
        const id = randomUUID(), createdAt = iso(at), action = reason ? 'ABSTAIN' : 'BET';
        const evidence = { ...item.inputSnapshot.match, ...decision, action, reason, decisionMode: 'VIRTUAL_RECOMMENDATION', policyHash: job.policyHash,
          policyVersion: plan.policy.version,
          runId: job.runId, matchId: job.matchId, kickoffAt: job.kickoffAt, portfolioId,
          originDecisionId: decision.originDecisionId, effectiveExecutionDecisionId: id, originInputId: item.originInputId,
          inputId: plan.inputId, inputHash: researchHash(item.inputSnapshot), quote: quote ?? null,
          ...(action === 'BET' ? { quoteReceipt: automaticQuoteReceipt(plan.inputId, quote, createdAt) } : {}),
          archivedSelections,
          quoteCheck: quoteCheckedAt === undefined ? undefined : { version: NIGHTLY_QUOTE_CHECK_VERSION, checkedAt: iso(quoteCheckedAt) },
          equityBasisCents: equityBasis.get(portfolioId), stakeMode: decision.family === 'A' ? 'RECOMMENDED_PERCENT' : 'FIXED_ONE_PERCENT',
          stakePercent: percent ?? null, stakeCents: action === 'BET' ? stakeCents : 0,
          ...(!usesCodeMarketEligibility(plan.policy.descriptor.familyC) ? { experimental: market?.state === 'EXPERIMENTAL' } : {}) };
        await tx.execute({ sql: `INSERT INTO research_execution_decisions(id,input_id,origin_decision_id,family,model_version,portfolio_id,action,market,selection,reason,snapshot_json,created_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, args: [id, plan.inputId, decision.originDecisionId, decision.family, decision.modelVersion, portfolioId,
          action, decision.market ?? '', decision.selection ?? null, reason, researchJson(evidence), createdAt] });
        decisions.push({ id, ...evidence, createdAt });
        if (action === 'BET') {
          const betId = randomUUID();
          await tx.execute({ sql: `INSERT INTO research_bets(id,decision_id,execution_decision_id,portfolio_id,match_id,family,model_version,market,selection,odds,stake_cents,snapshot_json,placed_at)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`, args: [betId, decision.originDecisionId, id, portfolioId, job.matchId, decision.family,
            decision.modelVersion, decision.market, decision.selection, quote.odds, stakeCents, researchJson(evidence), createdAt] });
          await tx.execute({ sql: `INSERT INTO research_ledger(id,portfolio_id,bet_id,event,available_delta_cents,committed_delta_cents,created_at)
            VALUES (?,?,?,'STAKE',?,?,?)`, args: [`stake:${betId}`, portfolioId, betId, -stakeCents, stakeCents, createdAt] });
          bets.push({ id: betId, decisionId: decision.originDecisionId, originDecisionId: decision.originDecisionId, executionDecisionId: id,
            effectiveExecutionDecisionId: id, portfolioId, matchId: job.matchId, family: decision.family, modelVersion: decision.modelVersion,
            market: decision.market, selection: decision.selection, odds: quote.odds, stakeCents, snapshot: evidence, placedAt: createdAt, status: 'PENDING' });
        }
        if (action === 'BET' || archivedSelections) finalChecks.push({ job, token: item.leaseToken, quote, observed, quoteCheckedAt,
          family: decision.family, marketPolicy: plan.policy.descriptor.familyC?.marketPolicyVersion });
      }
      for (const entry of finalChecks) this.assertLease(entry.job, entry.token, this.clock().getTime());
      for (const jobId of new Set(plans.map((plan) => plan.job.id))) {
        await tx.execute({ sql: "UPDATE research_execution_jobs SET status='COMPLETED',updated_at=? WHERE id=?", args: [iso(this.clock()), jobId] });
        completedJobs.push(await first(tx, 'SELECT * FROM research_execution_jobs WHERE id=?', [jobId]));
      }
      await bulk?.flush();
      return { decisions, bets, jobs: completedJobs };
    }, () => {
      if (calendarExpiries.some(expiry => this.clock().getTime() >= expiry)) throw new Error('Technical recovery calendar expired before commit');
      for (const entry of finalChecks) {
        const at = this.clock().getTime(); this.assertLease(entry.job, entry.token, at);
        if (entry.quoteCheckedAt !== undefined && entry.quoteCheckedAt > at) throw new Error('Execution quote check must precede commit');
        if (entry.quote && this.quoteReason(entry.quote, entry.observed, entry.quoteCheckedAt ?? at,
          Date.parse(entry.job.kickoffAt), entry.family, entry.marketPolicy)) throw new Error('Execution quote expired before commit');
      }
    }, { retryBusy: true, onRollback: error => {
      if (error instanceof ExecutionMatchStarted) error.rollbackConfirmed = true;
    } });
  }

  async listJobs(options: { policyHash?: string; runId?: string; matchId?: string; limit?: number } = {}): Promise<any[]> {
    if (!await this.hasSchema()) return [];
    const filters: string[] = [], args: any[] = [], limit = options.limit ?? 200;
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new Error('Invalid execution read limit');
    if (options.policyHash) { filters.push('policy_hash=?'); args.push(options.policyHash); }
    if (options.runId) { filters.push('run_id=?'); args.push(options.runId); }
    if (options.matchId) { filters.push('match_id=?'); args.push(options.matchId); }
    return rows(this.client, `SELECT id,match_id,policy_hash,run_id,kickoff_at,window_start_at,window_end_at,status,reason,claimed_at,created_at,updated_at
      FROM research_execution_jobs ${filters.length ? 'WHERE ' + filters.join(' AND ') : ''} ORDER BY created_at DESC,id LIMIT ?`, [...args, limit]);
  }

  /** Existing immutable decisions are the record for recommendations saved without a stake. */
  async listNightlyOpportunityArchives(options: { family?: ResearchFamily; matchId?: string; from?: string; until?: string;
    offset?: number; limit?: number } = {}) {
    const offset = options.offset ?? 0, limit = options.limit ?? 50;
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
      throw new Error('Invalid nightly archive pagination');
    }
    if (!await this.hasSchema()) return { rows: [], total: 0, offset, limit };
    const filters = ["saved.type='object'", "json_extract(saved.value,'$.confidence')='LOW'"], args: Array<string | number> = [];
    if (options.family) { filters.push('d.family=?'); args.push(options.family); }
    if (options.matchId) { filters.push('j.match_id=?'); args.push(options.matchId); }
    if (options.from) { filters.push('j.kickoff_at>=?'); args.push(iso(options.from)); }
    if (options.until) { filters.push('j.kickoff_at<?'); args.push(iso(options.until)); }
    const result = await rows(this.client, `WITH saved_opportunities AS (
      SELECT d.id,d.family,d.model_version,j.match_id,j.kickoff_at,d.created_at,saved.key AS selection_index,saved.value AS selection_json,
        json_extract(d.snapshot_json,'$.homeTeamName') AS home_team_name,
        json_extract(d.snapshot_json,'$.awayTeamName') AS away_team_name,
        json_extract(d.snapshot_json,'$.competition') AS competition
      FROM research_execution_decisions d JOIN research_execution_inputs i ON i.id=d.input_id
      JOIN research_execution_jobs j ON j.id=i.job_id JOIN json_each(d.snapshot_json,'$.archivedSelections') saved
      WHERE ${filters.join(' AND ')}
    ), matching_count AS (SELECT COUNT(*) AS total FROM saved_opportunities), requested_page AS (
      SELECT * FROM saved_opportunities ORDER BY kickoff_at DESC,created_at DESC,id DESC,selection_index LIMIT ? OFFSET ?
    )
    SELECT * FROM matching_count LEFT JOIN requested_page ON 1=1
    ORDER BY kickoff_at DESC,created_at DESC,id DESC,selection_index`, [...args, limit, offset]);
    return { rows: result.filter(row => row.id).map(row => ({
      id: `nightly-archive:${row.id}:${row.selectionIndex}`, matchId: row.matchId, family: row.family,
      selection: row.selection.selection, classification: 'LOW' as const, origin: 'NIGHTLY' as const, createdAt: row.createdAt,
      snapshot: { ...row.selection, kickoffAt: row.kickoffAt, competition: row.competition, modelVersion: row.modelVersion,
        matchLabel: row.homeTeamName && row.awayTeamName ? `${row.homeTeamName} – ${row.awayTeamName}` : row.matchId },
    })), total: Number(result[0].total), offset, limit };
  }

  async listDecisions(options: { policyHash?: string; runId?: string; matchId?: string; limit?: number; fullSnapshot?: boolean } = {}): Promise<any[]> {
    if (!options.fullSnapshot) return this.listDecisionViews(options);
    if (!await this.hasSchema()) return [];
    const filters: string[] = [], args: any[] = [], limit = options.limit ?? 200;
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new Error('Invalid execution read limit');
    if (options.policyHash) { filters.push('j.policy_hash=?'); args.push(options.policyHash); }
    if (options.runId) { filters.push('j.run_id=?'); args.push(options.runId); }
    if (options.matchId) { filters.push('j.match_id=?'); args.push(options.matchId); }
    return rows(this.client, `SELECT d.*,j.policy_hash,j.run_id,j.match_id FROM research_execution_decisions d
      JOIN research_execution_inputs i ON i.id=d.input_id JOIN research_execution_jobs j ON j.id=i.job_id
      ${filters.length ? 'WHERE ' + filters.join(' AND ') : ''} ORDER BY d.created_at DESC,d.id LIMIT ?`, [...args, limit]);
  }

  private async activeExecutionFilter(): Promise<string | null> {
    if (!this.cancellationSchemaPresent) {
      this.cancellationSchemaPresent = !!await first(this.client,
        "SELECT name FROM sqlite_master WHERE type='table' AND name='research_bet_cancellations'");
    }
    const filters: string[] = [];
    if (this.cancellationSchemaPresent) filters.push("NOT EXISTS(SELECT 1 FROM research_bet_cancellations cancelled WHERE json_extract(cancelled.bet_json,'$.execution_decision_id')=d.id)");
    if (await first(this.client, "SELECT name FROM sqlite_master WHERE type='table' AND name='funded_model_bet_cancellations'")) {
      filters.push(`(NOT EXISTS(SELECT 1 FROM funded_model_bets f WHERE f.execution_decision_id=d.id)
        OR EXISTS(SELECT 1 FROM funded_model_bets f WHERE f.execution_decision_id=d.id
          AND NOT EXISTS(SELECT 1 FROM funded_model_bet_cancellations c WHERE c.bet_id=f.id)))`);
    }
    return filters.length ? filters.join(' AND ') : null;
  }

  async listDecisionViews(options: { policyHash?: string; runId?: string; matchId?: string; family?: ResearchFamily;
    limit?: number; includeForecasts?: boolean; includeProbabilityStages?: boolean } = {}): Promise<any[]> {
    if (!await this.hasSchema()) return [];
    const limit = options.limit ?? 200;
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000 || options.includeForecasts && !options.matchId) throw new Error('Invalid execution view scope');
    const filters: string[] = ["j.policy_hash NOT IN (SELECT hash FROM research_execution_policies WHERE version='paper-fixed-unit-v1')"], args: any[] = [];
    const fundedSchema = !!await first(this.client, "SELECT name FROM sqlite_master WHERE type='table' AND name='funded_model_bets'");
    const fundedCancellationSchema = !!await first(this.client, "SELECT name FROM sqlite_master WHERE type='table' AND name='funded_model_bet_cancellations'");
    const dynamicSchema = !!await first(this.client, "SELECT name FROM sqlite_master WHERE type='table' AND name='dynamic_model_bets'");
    const activeExecution = await this.activeExecutionFilter();
    if (activeExecution) filters.push(activeExecution);
    for (const [key, column] of [['policyHash', 'j.policy_hash'], ['runId', 'j.run_id'], ['matchId', 'j.match_id'], ['family', 'd.family']] as const) {
      if (options[key]) { filters.push(`${column}=?`); args.push(options[key]); }
    }
    const fields = ['probability', 'ev', 'confidence', 'suggestedStakePercent', 'stakePercent', 'stakeMode', 'stakeCents', 'equityBasisCents', 'inputHash',
      'originDecisionId', 'effectiveExecutionDecisionId', 'policyHash', 'runId', 'quote', 'decisionMode', 'experimental', 'probabilityConfigurationHash'];
    if (options.includeProbabilityStages) fields.push('probabilityStages');
    const snapshot = fields.flatMap((key) => [`'${key}'`, `json_extract(d.snapshot_json,'$.${key}')`]).join(',');
    const forecast = options.includeForecasts ? `CASE WHEN d.family='A' THEN json_extract(i.snapshot_json,'$.forecasts.A')
      ELSE json_extract(i.snapshot_json,'$.forecasts.C.recommendation') END` : 'NULL';
    const result = await rows(this.client, `WITH effective_ids AS (
      SELECT d.id,ROW_NUMBER() OVER (PARTITION BY j.match_id,d.family,d.portfolio_id ORDER BY
        CASE WHEN EXISTS(SELECT 1 FROM research_bets funded WHERE funded.execution_decision_id=d.id)${fundedSchema ? ` OR EXISTS(SELECT 1 FROM funded_model_bets f WHERE f.execution_decision_id=d.id${fundedCancellationSchema ? ' AND NOT EXISTS(SELECT 1 FROM funded_model_bet_cancellations c WHERE c.bet_id=f.id)' : ''})` : ''}${dynamicSchema ? ' OR EXISTS(SELECT 1 FROM dynamic_model_bets f WHERE f.execution_decision_id=d.id)' : ''} THEN 1 ELSE 0 END DESC,
        julianday(d.created_at) DESC,d.id DESC) AS rank
      FROM research_execution_decisions d JOIN research_execution_inputs i ON i.id=d.input_id JOIN research_execution_jobs j ON j.id=i.job_id
      ${filters.length ? 'WHERE ' + filters.join(' AND ') : ''}
    ) SELECT d.id,d.input_id,d.origin_decision_id,d.family,d.model_version,d.portfolio_id,d.action,d.market,d.selection,
      d.reason,d.created_at,j.policy_hash,p.version AS policy_version,j.run_id,j.match_id,j.kickoff_at,
      json_extract(i.snapshot_json,'$.observedAt') AS forecast_at,json_object(${snapshot}) AS snapshot_json,
      ${forecast} AS recommendation_packet_json,${dynamicSchema ? 'COALESCE(b.id,fb.id,db.id)' : fundedSchema ? 'COALESCE(b.id,fb.id)' : 'b.id'} AS bet_id,
      ${dynamicSchema ? 'COALESCE(b.stake_cents,fb.stake_cents,db.stake_cents)' : fundedSchema ? 'COALESCE(b.stake_cents,fb.stake_cents)' : 'b.stake_cents'} AS bet_stake_cents,
      ${dynamicSchema ? 'COALESCE(b.placed_at,fb.placed_at,db.placed_at)' : fundedSchema ? 'COALESCE(b.placed_at,fb.placed_at)' : 'b.placed_at'} AS bet_placed_at,
      CASE WHEN ${dynamicSchema ? 'COALESCE(b.id,fb.id,db.id)' : fundedSchema ? 'COALESCE(b.id,fb.id)' : 'b.id'} IS NULL THEN NULL WHEN ${dynamicSchema ? 'COALESCE(s.bet_id,fs.bet_id,ds.bet_id)' : fundedSchema ? 'COALESCE(s.bet_id,fs.bet_id)' : 's.bet_id'} IS NULL THEN 'PENDING' ELSE 'SETTLED' END AS bet_status,
      xb.id AS existing_bet_id,xb.execution_decision_id AS existing_bet_execution_decision_id,xb.decision_id AS existing_bet_origin_decision_id
      FROM research_execution_decisions d JOIN research_execution_inputs i ON i.id=d.input_id JOIN research_execution_jobs j ON j.id=i.job_id
      JOIN effective_ids effective ON effective.id=d.id AND effective.rank=1
      JOIN research_execution_policies p ON p.hash=j.policy_hash LEFT JOIN research_bets b ON b.execution_decision_id=d.id
      LEFT JOIN research_settlements s ON s.bet_id=b.id LEFT JOIN research_bets xb ON xb.match_id=j.match_id AND xb.portfolio_id=d.portfolio_id
      ${fundedSchema ? `LEFT JOIN funded_model_bets fb ON fb.id=COALESCE((SELECT f.id FROM funded_model_bets f WHERE f.execution_decision_id=d.id${fundedCancellationSchema ? ' AND NOT EXISTS(SELECT 1 FROM funded_model_bet_cancellations c WHERE c.bet_id=f.id)' : ''}
        AND f.market=d.market AND f.selection=d.selection ORDER BY f.id LIMIT 1), (SELECT f.id FROM funded_model_bets f WHERE f.execution_decision_id=d.id${fundedCancellationSchema ? ' AND NOT EXISTS(SELECT 1 FROM funded_model_bet_cancellations c WHERE c.bet_id=f.id)' : ''} ORDER BY f.id LIMIT 1))
        LEFT JOIN funded_model_settlements fs ON fs.bet_id=fb.id` : ''}
      ${dynamicSchema ? `LEFT JOIN dynamic_model_bets db ON db.id=COALESCE((SELECT x.id FROM dynamic_model_bets x WHERE x.execution_decision_id=d.id
        AND x.market=d.market AND x.selection=d.selection ORDER BY x.id LIMIT 1), (SELECT x.id FROM dynamic_model_bets x WHERE x.execution_decision_id=d.id ORDER BY x.id LIMIT 1))
        LEFT JOIN dynamic_model_settlements ds ON ds.bet_id=db.id` : ''}
      ORDER BY julianday(d.created_at) DESC,d.id DESC LIMIT ?`, [...args, limit]);
    return result.map((row) => { delete row.snapshotJson; delete row.recommendationPacketJson; return row; });
  }

  /** Exact paired aggregates are independent from the bounded difference detail rows. */
  async getComparisonDecisionPairs(options: { from: string; to: string; limit?: number }): Promise<{
    pairs: Array<{ A: any; C: any }>; comparedCount: number; differentCount: number; incompleteCount: number;
    truncated: boolean; earliestCreatedAt: string | null;
  }> {
    await this.ready();
    const from = iso(options.from), to = iso(options.to), limit = options.limit ?? 500;
    if (Date.parse(to) <= Date.parse(from) || !Number.isInteger(limit) || limit < 1 || limit > 500) throw new Error('Invalid comparison decision scope');
    const hasExecution = await this.hasSchema();
    const fundedSchema = !!await first(this.client, "SELECT name FROM sqlite_master WHERE type='table' AND name='funded_model_bets'");
    const fundedCancellationSchema = !!await first(this.client, "SELECT name FROM sqlite_master WHERE type='table' AND name='funded_model_bet_cancellations'");
    const dynamicSchema = !!await first(this.client, "SELECT name FROM sqlite_master WHERE type='table' AND name='dynamic_model_bets'");
    const activeExecution = hasExecution ? await this.activeExecutionFilter() : null;
    const fields = ['quote','probability','ev','confidence','suggestedStakePercent','stakePercent','stakeCents','decisionMode','policyHash','policyVersion',
      'matchId','competition','league','matchLabel','homeTeamName','awayTeamName','kickoffAt'];
    const compact = (alias: string) => fields.flatMap((key) => [`'${key}'`, `json_extract(${alias}.snapshot_json,'$.${key}')`]).join(',');
    const legacy = `SELECT d.id,d.job_id,d.input_id,d.id AS origin_decision_id,d.family,d.model_version,d.portfolio_id,d.action,d.market,d.selection,d.reason,d.created_at,
      j.match_id,j.kickoff_at,'legacy' AS authority,0 AS authority_rank,NULL AS policy_hash,NULL AS policy_version,
      CASE WHEN b.id IS NOT NULL THEN 1 ELSE 0 END AS funded,b.id AS bet_id,b.stake_cents AS bet_stake_cents,b.placed_at AS bet_placed_at,
      CASE WHEN b.id IS NULL THEN NULL WHEN s.bet_id IS NULL THEN 'PENDING' ELSE 'SETTLED' END AS bet_status,
      json_extract(d.snapshot_json,'$.quote') AS quote_json,json_object(${compact('d')}) AS snapshot_json
      FROM research_decisions d JOIN research_jobs j ON j.id=d.job_id
      LEFT JOIN research_bets b ON b.decision_id=d.id${hasExecution ? ' AND b.execution_decision_id IS NULL' : ''}
      LEFT JOIN research_settlements s ON s.bet_id=b.id
      WHERE d.family IN ('A','C') AND d.portfolio_id='shadow_'||d.family`;
    const execution = hasExecution ? ` UNION ALL SELECT d.id,j.id AS job_id,d.input_id,d.origin_decision_id,d.family,d.model_version,d.portfolio_id,
      d.action,d.market,d.selection,d.reason,d.created_at,j.match_id,j.kickoff_at,'execution' AS authority,1 AS authority_rank,j.policy_hash,p.version AS policy_version,
      CASE WHEN ${dynamicSchema ? 'COALESCE(b.id,fb.id,db.id)' : fundedSchema ? 'COALESCE(b.id,fb.id)' : 'b.id'} IS NOT NULL THEN 1 ELSE 0 END AS funded,
      ${dynamicSchema ? 'COALESCE(b.id,fb.id,db.id)' : fundedSchema ? 'COALESCE(b.id,fb.id)' : 'b.id'} AS bet_id,${dynamicSchema ? 'COALESCE(b.stake_cents,fb.stake_cents,db.stake_cents)' : fundedSchema ? 'COALESCE(b.stake_cents,fb.stake_cents)' : 'b.stake_cents'} AS bet_stake_cents,
      ${dynamicSchema ? 'COALESCE(b.placed_at,fb.placed_at,db.placed_at)' : fundedSchema ? 'COALESCE(b.placed_at,fb.placed_at)' : 'b.placed_at'} AS bet_placed_at,
      CASE WHEN ${dynamicSchema ? 'COALESCE(b.id,fb.id,db.id)' : fundedSchema ? 'COALESCE(b.id,fb.id)' : 'b.id'} IS NULL THEN NULL WHEN ${dynamicSchema ? 'COALESCE(s.bet_id,fs.bet_id,ds.bet_id)' : fundedSchema ? 'COALESCE(s.bet_id,fs.bet_id)' : 's.bet_id'} IS NULL THEN 'PENDING' ELSE 'SETTLED' END AS bet_status,
      json_extract(d.snapshot_json,'$.quote') AS quote_json,json_object(${compact('d')}) AS snapshot_json
      FROM research_execution_decisions d JOIN research_execution_inputs i ON i.id=d.input_id JOIN research_execution_jobs j ON j.id=i.job_id
      JOIN research_execution_policies p ON p.hash=j.policy_hash LEFT JOIN research_bets b ON b.execution_decision_id=d.id
      LEFT JOIN research_settlements s ON s.bet_id=b.id
      ${fundedSchema ? `LEFT JOIN funded_model_bets fb ON fb.id=COALESCE((SELECT f.id FROM funded_model_bets f WHERE f.execution_decision_id=d.id${fundedCancellationSchema ? ' AND NOT EXISTS(SELECT 1 FROM funded_model_bet_cancellations c WHERE c.bet_id=f.id)' : ''}
        AND f.market=d.market AND f.selection=d.selection ORDER BY f.id LIMIT 1), (SELECT f.id FROM funded_model_bets f WHERE f.execution_decision_id=d.id${fundedCancellationSchema ? ' AND NOT EXISTS(SELECT 1 FROM funded_model_bet_cancellations c WHERE c.bet_id=f.id)' : ''} ORDER BY f.id LIMIT 1))
        LEFT JOIN funded_model_settlements fs ON fs.bet_id=fb.id` : ''}
      ${dynamicSchema ? `LEFT JOIN dynamic_model_bets db ON db.id=COALESCE((SELECT x.id FROM dynamic_model_bets x WHERE x.execution_decision_id=d.id
        AND x.market=d.market AND x.selection=d.selection ORDER BY x.id LIMIT 1), (SELECT x.id FROM dynamic_model_bets x WHERE x.execution_decision_id=d.id ORDER BY x.id LIMIT 1))
        LEFT JOIN dynamic_model_settlements ds ON ds.bet_id=db.id` : ''}
      WHERE d.family IN ('A','C') AND d.portfolio_id='shadow_'||d.family AND p.version<>'paper-fixed-unit-v1'${activeExecution ? ` AND ${activeExecution}` : ''}` : '';
    const quoteDifferences = ['odds','bookmaker','source','line','side','team'].map((key) =>
      `json_extract(a.quote_json,'$.${key}') IS NOT json_extract(c.quote_json,'$.${key}')`).join(' OR ');
    const cte = `WITH candidates AS (${legacy}${execution}), ranked AS (
      SELECT *,ROW_NUMBER() OVER (PARTITION BY match_id,family,portfolio_id
        ORDER BY funded DESC,authority_rank DESC,julianday(created_at) DESC,id DESC) AS decision_rank FROM candidates
    ), effective AS (
      SELECT * FROM ranked WHERE decision_rank=1 AND julianday(created_at)>=julianday(?) AND julianday(created_at)<julianday(?)
    ), identities AS (
      SELECT match_id,MAX(CASE WHEN family='A' THEN id END) AS a_id,MAX(CASE WHEN family='C' THEN id END) AS c_id,
        MAX(julianday(created_at)) AS pair_at FROM effective GROUP BY match_id
    ), paired AS (
      SELECT p.*,CASE WHEN a.id IS NOT NULL AND c.id IS NOT NULL THEN 1 ELSE 0 END AS complete,
        CASE WHEN a.id IS NULL OR c.id IS NULL THEN 0 WHEN a.action IS NOT c.action THEN 1
          WHEN a.action<>'BET' THEN 0 WHEN a.market IS NOT c.market OR a.selection IS NOT c.selection OR ${quoteDifferences}
          THEN 1 ELSE 0 END AS different
      FROM identities p LEFT JOIN effective a ON a.id=p.a_id LEFT JOIN effective c ON c.id=p.c_id
    )`;
    const results = await this.client.batch([
      { sql: `${cte} SELECT COALESCE(SUM(complete),0) AS compared_count,COALESCE(SUM(different),0) AS different_count,
        COALESCE(SUM(1-complete),0) AS incomplete_count,
        (SELECT created_at FROM ranked WHERE decision_rank=1 ORDER BY julianday(created_at),id LIMIT 1) AS earliest_created_at FROM paired`, args: [from, to] },
      { sql: `${cte}, limited_pairs AS (
        SELECT match_id,pair_at FROM paired WHERE different=1 ORDER BY pair_at DESC,match_id LIMIT ?
      ) SELECT e.* FROM effective e JOIN limited_pairs p ON p.match_id=e.match_id ORDER BY p.pair_at DESC,p.match_id,e.family`, args: [from, to, limit] },
    ], 'read');
    const totals = object(results[0].rows[0]), grouped = new Map<string, { A?: any; C?: any }>();
    for (const raw of results[1].rows) {
      const row = object(raw); delete row.quoteJson; delete row.snapshotJson; delete row.decisionRank; delete row.funded; delete row.authorityRank;
      const pair = grouped.get(row.matchId) ?? {}; pair[row.family as 'A' | 'C'] = row; grouped.set(row.matchId, pair);
    }
    const pairs = [...grouped.values()].map((pair) => {
      if (!pair.A || !pair.C) throw new Error('Incomplete comparison detail pair');
      return { A: pair.A, C: pair.C };
    });
    return { pairs, comparedCount: Number(totals.comparedCount), differentCount: Number(totals.differentCount),
      incompleteCount: Number(totals.incompleteCount), truncated: Number(totals.differentCount) > pairs.length,
      earliestCreatedAt: totals.earliestCreatedAt ?? null };
  }

  async getRunMetrics(runId: string, policyHash?: string): Promise<any> {
    if (!await this.hasSchema()) return { analyzedMatches: 0, registeredBets: 0, abstainedMatches: 0, decisionCount: 0, reasonCounts: {} };
    const filter = 'j.run_id=?' + (policyHash ? ' AND j.policy_hash=?' : ''), args = policyHash ? [runId, policyHash] : [runId];
    const paperSchema = !!await first(this.client, "SELECT name FROM sqlite_master WHERE type='table' AND name='paper_model_bets'");
    const fundedSchema = !!await first(this.client, "SELECT name FROM sqlite_master WHERE type='table' AND name='funded_model_bets'");
    const cancellationSchema = !!await first(this.client, "SELECT name FROM sqlite_master WHERE type='table' AND name='paper_model_bet_cancellations'");
    const fundedCancellationSchema = !!await first(this.client, "SELECT name FROM sqlite_master WHERE type='table' AND name='funded_model_bet_cancellations'");
    const dynamicSchema = !!await first(this.client, "SELECT name FROM sqlite_master WHERE type='table' AND name='dynamic_model_bets'");
    const jobs = await rows(this.client, `SELECT j.id,j.match_id,j.status,COUNT(DISTINCT i.id) AS input_count,
      COUNT(DISTINCT d.id) AS decision_count,COUNT(DISTINCT b.id)${paperSchema ? `+COUNT(DISTINCT ${cancellationSchema ? 'CASE WHEN cancellation.bet_id IS NULL THEN paper.id END' : 'paper.id'})` : ''}${fundedSchema ? `+COUNT(DISTINCT ${fundedCancellationSchema ? 'CASE WHEN funded_cancelled.bet_id IS NULL THEN funded.id END' : 'funded.id'})` : ''}${dynamicSchema ? '+COUNT(DISTINCT dynamic.id)' : ''} AS bet_count
      FROM research_execution_jobs j LEFT JOIN research_execution_inputs i ON i.job_id=j.id
      LEFT JOIN research_execution_decisions d ON d.input_id=i.id LEFT JOIN research_bets b ON b.execution_decision_id=d.id
      ${paperSchema ? 'LEFT JOIN paper_model_bets paper ON paper.execution_decision_id=d.id' : ''}
      ${paperSchema && cancellationSchema ? 'LEFT JOIN paper_model_bet_cancellations cancellation ON cancellation.bet_id=paper.id' : ''}
      ${fundedSchema ? 'LEFT JOIN funded_model_bets funded ON funded.execution_decision_id=d.id' : ''}
      ${fundedSchema && fundedCancellationSchema ? 'LEFT JOIN funded_model_bet_cancellations funded_cancelled ON funded_cancelled.bet_id=funded.id' : ''}
      ${dynamicSchema ? 'LEFT JOIN dynamic_model_bets dynamic ON dynamic.execution_decision_id=d.id' : ''}
      WHERE ${filter} GROUP BY j.id,j.match_id,j.status`, args);
    const reasons = await rows(this.client, `SELECT d.reason,COUNT(*) AS count FROM research_execution_decisions d
      JOIN research_execution_inputs i ON i.id=d.input_id JOIN research_execution_jobs j ON j.id=i.job_id
      WHERE ${filter} AND d.action='ABSTAIN' GROUP BY d.reason`, args);
    return { analyzedMatches: jobs.filter((job) => job.inputCount > 0).length,
      registeredBets: jobs.reduce((sum, job) => sum + Number(job.betCount), 0),
      abstainedMatches: jobs.filter((job) => job.inputCount > 0 && job.betCount === 0).length,
      decisionCount: jobs.reduce((sum, job) => sum + Number(job.decisionCount), 0),
      reasonCounts: Object.fromEntries(reasons.map((reason) => [reason.reason ?? 'model_abstained', Number(reason.count)])) };
  }
}
