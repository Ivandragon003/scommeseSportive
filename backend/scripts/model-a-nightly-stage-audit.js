#!/usr/bin/env node
'use strict';
// Offline only. No application construction, environment loading, providers or DB writes.
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { validProbability, loss, summarize } = require('./model-a-prospective-statistics');
const { semanticSelectionKey } = require('./model-a-shadow-dedup');
const { settleGoalQuote } = require('../dist/research/GoalSettlement');
const COMMON_STAGES = ['contextual', 'calibrated', 'blended', 'decision', 'marketNoVig'];
const STAGES = ['contextual', 'calibrationInput', 'calibrated', 'blended', 'decision', 'marketNoVig'];
const HASH = /^[a-f0-9]{64}$/i;
const RESULT_SOURCES = new Set(['understat', 'football_data_org']);
const QUOTE_SOURCES = new Set(['odds_api', 'football_data_co_uk', 'football-data.co.uk']);
const STAT_SOURCES = new Set([...RESULT_SOURCES, 'football_data_co_uk', 'football-data.co.uk']);
function canonical(x) {
    return JSON.stringify((function order(v) {
        return Array.isArray(v) ? v.map(order) : v && typeof v === 'object'
            ? Object.fromEntries(Object.keys(v).sort().map(k => [k, order(v[k])])) : v;
    })(x));
}
const sha = x => createHash('sha256').update(typeof x === 'string' ? x : canonical(x)).digest('hex');
function time(x) {
    const m = typeof x === 'string' && /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i.exec(x);
    if (!m || Number(m[2]) > 23 || Number(m[3]) > 59 || Number(m[4]) > 59 || !Number.isFinite(Date.parse(x)))
        return NaN;
    const day = new Date(`${m[1]}T00:00:00Z`);
    return Number.isFinite(day.getTime()) && day.toISOString().slice(0, 10) === m[1] ? Date.parse(x) : NaN;
}
const object = x => x && typeof x === 'object' && !Array.isArray(x);
const count = x => Number.isSafeInteger(x) && x >= 0;
const same = (a, b) => Math.abs(a - b) < 1e-10;
function noVigFor(quote, supplied) {
    if (!Array.isArray(supplied) || !quote)
        return null;
    const wanted = quote.market === '1x2' ? ['home', 'draw', 'away'] : quote.market === 'btts' ? ['yes', 'no']
        : ['totals', 'team_totals', 'shots', 'shots_on_target', 'yellow_cards', 'cards_total'].includes(quote.market)
            && Number.isFinite(quote.line) && Math.abs(quote.line % 1) === .5 ? ['over', 'under'] : null;
    if (!wanted)
        return null;
    const group = supplied.filter(q => q && q.market === quote.market && q.bookmaker === quote.bookmaker && q.source === quote.source
        && q.capturedAt === quote.capturedAt && q.updatedAt === quote.updatedAt && q.line === quote.line && q.team === quote.team);
    // Aliases may name the same side. Conflicting prices make the board ambiguous.
    const prices = new Map();
    for (const q of group) {
        if (!wanted.includes(q.side) || typeof q.odds !== 'number' || !Number.isFinite(q.odds) || q.odds <= 1
            || q.usedSyntheticOdds === true || q.timestampEvidence !== 'provider_update' || q.priceType !== 'prematch')
            return null;
        if (prices.has(q.side) && prices.get(q.side) !== q.odds)
            return null;
        prices.set(q.side, q.odds);
    }
    if (prices.size !== wanted.length || !wanted.every(s => prices.has(s)) || prices.get(quote.side) !== quote.odds)
        return null;
    return (1 / quote.odds) / [...prices.values()].reduce((s, o) => s + 1 / o, 0);
}
function isBinaryMarket(q) {
    return ['1x2', 'double_chance', 'btts'].includes(q.market)
        || ['totals', 'team_totals', 'asian_handicap', 'shots', 'shots_on_target', 'yellow_cards', 'cards_total'].includes(q.market)
            && typeof q.line === 'number' && Math.abs(q.line % 1) === .5
        || q.market === 'european_handicap' && Number.isSafeInteger(q.line);
}
function bookmakerWeights(rows) {
    const fixtures = new Map(), weights = new Map();
    for (const row of rows) {
        const fixture = canonical([row.matchId, time(row.kickoffAt)]);
        if (!fixtures.has(fixture)) fixtures.set(fixture, new Map());
        const choices = fixtures.get(fixture);
        if (!choices.has(row.selectionKey)) choices.set(row.selectionKey, new Map());
        const books = choices.get(row.selectionKey);
        if (!books.has(row.bookmaker)) books.set(row.bookmaker, []);
        books.get(row.bookmaker).push(row);
    }
    // Each match contributes one unit, divided over semantic outcomes, then
    // equally over bookmaker names and distinct observations for that book.
    for (const choices of fixtures.values())
        for (const books of choices.values())
            for (const offers of books.values())
                for (const row of offers) weights.set(row.id, 1 / (choices.size * books.size * offers.length));
    return { weights, totalWeight: fixtures.size };
}
function weightedScore(rows, stage, reliability, { weights, totalWeight }) {
    const deciles = Array.from({ length: 10 }, (_, index) => ({ lower: index / 10, upper: (index + 1) / 10,
        count: 0, weight: 0, meanPrediction: null, observedRate: null }));
    let brier = 0, logLoss = 0, prediction = 0, outcome = 0;
    for (const row of rows) {
        const probability = row.probabilities[stage], weight = weights.get(row.id);
        const score = loss(probability, row.outcome);
        brier += weight * score.brier; logLoss += weight * score.logLoss;
        prediction += weight * probability; outcome += weight * row.outcome;
        if (reliability) {
            const bin = deciles[Math.min(9, Math.floor(probability * 10))];
            bin.count++; bin.weight += weight;
            bin.meanPrediction = (bin.meanPrediction ?? 0) + weight * probability;
            bin.observedRate = (bin.observedRate ?? 0) + weight * row.outcome;
        }
    }
    for (const bin of deciles) if (bin.weight) { bin.meanPrediction /= bin.weight; bin.observedRate /= bin.weight; }
    const mean = sum => totalWeight ? sum / totalWeight : null;
    return { count: rows.length, brier: mean(brier), logLoss: mean(logLoss),
        ...(reliability ? { deciles } : {}), distinctMatches: new Set(rows.map(r => r.matchId)).size,
        bias: mean(prediction - outcome), meanPrediction: mean(prediction), observedRate: mean(outcome),
        totalWeight };
}
function scored(rows, stage, reliability = true, weighting = null) {
    if (weighting) return weightedScore(rows, stage, reliability, weighting);
    const samples = rows.map(r => ({ probability: r.probabilities[stage], outcome: r.outcome }));
    const summary = summarize(samples);
    if (!reliability)
        delete summary.deciles;
    return { ...summary, distinctMatches: new Set(rows.map(r => r.matchId)).size,
        bias: rows.length ? samples.reduce((s, r) => s + r.probability - r.outcome, 0) / rows.length : null,
        meanPrediction: rows.length ? samples.reduce((s, r) => s + r.probability, 0) / rows.length : null,
        observedRate: rows.length ? samples.reduce((s, r) => s + r.outcome, 0) / rows.length : null };
}
function groupBy(rows, get) {
    const groups = new Map();
    for (const row of rows) {
        const key = String(get(row));
        const group = groups.get(key) || [];
        group.push(row);
        groups.set(key, group);
    }
    return Object.fromEntries([...groups.entries()].sort(([a], [b]) => a.localeCompare(b)));
}
function paired(rows, stages, reliability = true, balanceBookmakers = false) {
    const cohort = rows.filter(r => stages.every(s => validProbability(r.probabilities[s])));
    const weighting = balanceBookmakers ? bookmakerWeights(cohort) : null;
    const metrics = Object.fromEntries(stages.map(s => [s, scored(cohort, s, reliability, weighting)]));
    const differences = {};
    for (let i = 0; i < stages.length; i++)
        for (let j = i + 1; j < stages.length; j++) {
            const a = stages[i], b = stages[j];
            differences[`${b}_minus_${a}`] = { deltaBrier: cohort.length ? metrics[b].brier - metrics[a].brier : null,
                deltaLogLoss: cohort.length ? metrics[b].logLoss - metrics[a].logLoss : null };
        }
    return { count: cohort.length, distinctMatches: new Set(cohort.map(r => r.matchId)).size,
        cohortHash: sha(cohort.map(r => r.id).sort()), metrics, differences };
}
function compare(rows, stages) {
    const report = paired(rows, stages, true, true);
    for (const [name, get] of Object.entries({ byMarket: r => r.market, byConfidence: r => r.confidence ?? 'MISSING', byAdmission: r => r.admission,
        byProbability: r => validProbability(r.probabilities.contextual) ? Math.min(9, Math.floor(r.probabilities.contextual * 10)) / 10 : 'MISSING_CONTEXTUAL',
        byModel: r => canonical({ version: r.model.version, codeHash: r.model.codeHash, configHash: r.model.configHash }), byQuoteProvenance: r => r.quoteProvenance,
        byInputProvenance: r => r.inputProvenance, byDecisionPath: r => r.decisionPath ?? 'MISSING',
        byQuoteAdmission: r => r.quoteAdmission })) {
        const reliability = ['byMarket', 'byConfidence'].includes(name);
        report[name] = Object.fromEntries(Object.entries(groupBy(rows, get)).map(([key, group]) => [key, paired(group, stages, reliability, true)]));
    }
    return report;
}
function processReport(rows, detailed = true) {
    const stages = Object.fromEntries(STAGES.map(stage => [stage, detailed ? compare(rows, [stage]) : paired(rows, [stage], false)]));
    const pairs = {};
    for (let i = 0; i < STAGES.length; i++) {
        for (let j = i + 1; j < STAGES.length; j++) {
            pairs[`${STAGES[i]}_to_${STAGES[j]}`] = detailed ? compare(rows, [STAGES[i], STAGES[j]]) : paired(rows, [STAGES[i], STAGES[j]], false);
        }
    }
    const stagePath = rows[0]?.stagePath;
    return { rows: rows.length, distinctMatches: new Set(rows.map(r => r.matchId)).size,
        stageSemantics: { contextual: 'post-context packet raw; pre-context ensemble unavailable',
            calibrationInput: stagePath === 'operational_opportunity' ? 'emitted post-isotonic input to category calibration' : stagePath === 'prefilter_board' ? 'prefilter board input to its own calibration path' : 'not exposed',
            calibrated: stagePath === 'operational_opportunity' ? 'emitted category calibration output' : stagePath === 'prefilter_board' ? 'prefilter board calibration output' : 'not exposed',
            blended: 'observed blend on this process only', decision: 'explicit canonical probability on its recorded decisionPath only', marketNoVig: 'exact normalized same-bookmaker companion prices' },
        stages, paired: pairs, commonFiveStage: detailed ? compare(rows, COMMON_STAGES) : paired(rows, COMMON_STAGES, false) };
}
function processes(rows, detailed = true) {
    return Object.fromEntries(Object.entries(groupBy(rows, r => `${r.boardKind}|${r.stagePath}`)).map(([key, group]) => [key, processReport(group, detailed)]));
}
function primarySheets(rows) {
    const offers = groupBy(rows, r => canonical([r.offerKey, r.stagePath, r.decisionPath, r.status, r.confidence,
        r.quoteAdmission, r.probabilities]));
    const selected = [];
    let aggregateDuplicates = 0;
    let retryDuplicates = 0;
    for (const group of Object.values(offers)) {
        const realSheet = group.filter(r => r.boardKind === 'bookmaker');
        const candidates = realSheet.length ? realSheet : group;
        aggregateDuplicates += group.length - candidates.length;
        // Keep distinct calibration paths, but collapse retries of the same offer
        // and model within each process. Choose earliest inference, before labels.
        for (const sameProcess of Object.values(groupBy(candidates, r => `${r.boardKind}|${r.stagePath}`))) {
            sameProcess.sort((a, b) => time(a.forecastAt) - time(b.forecastAt) || a.id.localeCompare(b.id));
            selected.push(sameProcess[0]);
            retryDuplicates += sameProcess.length - 1;
        }
    }
    return { rows: selected.sort((a, b) => a.id.localeCompare(b.id)), aggregateDuplicates, retryDuplicates };
}
function settledOutcome(quote, outcome, cutoff) {
    const goal = settleGoalQuote(quote, outcome.homeGoals, outcome.awayGoals);
    if (goal.returnMultiplier !== null)
        return { ...goal, availableAt: outcome.recordedAt };
    const names = quote.market === 'cards_total' ? ['home_yellow_cards', 'away_yellow_cards', 'home_red_cards', 'away_red_cards']
        : quote.market === 'yellow_cards' ? ['home_yellow_cards', 'away_yellow_cards']
            : quote.market === 'shots_on_target' ? ['home_shots_on_target', 'away_shots_on_target']
                : quote.market === 'shots' ? quote.team ? [`${quote.team}_shots`] : ['home_shots', 'away_shots'] : [];
    if (!names.length || !['over', 'under'].includes(quote.side) || !Number.isFinite(quote.line) || !Number.isInteger(quote.line * 2))
        return null;
    const observations = names.map(name => outcome.statistics?.[name]);
    if (observations.some(field => !field || !count(field.value) || !STAT_SOURCES.has(field.source)
        || field.matchId !== outcome.matchId || time(field.kickoffAt) !== time(outcome.kickoffAt) || !HASH.test(field.evidenceHash ?? '')
        || !(time(field.observedAt) > time(outcome.kickoffAt)) || !(time(field.recordedAt) >= time(field.observedAt))
        || time(field.recordedAt) > cutoff))
        return null;
    const actual = observations.reduce((sum, field, index) => sum + field.value * (quote.market === 'cards_total' && index >= 2 ? 2 : 1), 0);
    const availableAt = new Date(Math.max(time(outcome.recordedAt), ...observations.map(field => time(field.recordedAt)))).toISOString();
    if (actual === quote.line)
        return { status: 'VOID', returnMultiplier: 1, availableAt };
    const won = quote.side === 'over' ? actual > quote.line : actual < quote.line;
    return { status: won ? 'WON' : 'LOST', returnMultiplier: won ? quote.odds : 0, availableAt };
}
function observedCoverage(packets, cutoff) {
    const uniquePackets = new Map();
    for (const packet of packets) {
        if (packet?.schemaVersion === 'nightly-a-stages-v1' && packet.family === 'A'
            && typeof packet.jobId === 'string' && time(packet.captureCompletedAt) <= cutoff) {
            uniquePackets.set(sha(packet), packet);
        }
    }
    const summary = { jobs: new Set([...uniquePackets.values()].map(packet => packet.jobId)).size,
        uniquePackets: uniquePackets.size, boards: 0, rows: 0, inferencePasses: 0, captureFailures: 0,
        omittedBoards: 0, packetsWithoutBoards: 0, omissions: {}, byBoardKind: {}, byStatus: {}, byStagePath: {} };
    const add = (counts, key) => { counts[key] = (counts[key] ?? 0) + 1; };
    for (const packet of uniquePackets.values()) {
        const capture = packet.coverage ?? {};
        summary.inferencePasses += count(capture.inferencePasses) ? capture.inferencePasses : 0;
        summary.captureFailures += count(capture.captureFailures) ? capture.captureFailures : 0;
        summary.omittedBoards += count(capture.omittedBoards) ? capture.omittedBoards : 0;
        if (typeof capture.omission === 'string') add(summary.omissions, capture.omission);
        if (!Array.isArray(packet.boards) || packet.boards.length === 0) summary.packetsWithoutBoards++;
        for (const board of Array.isArray(packet.boards) ? packet.boards : []) {
            summary.boards++;
            add(summary.byBoardKind, board.kind ?? 'MISSING');
            for (const row of Array.isArray(board.rows) ? board.rows : []) {
                summary.rows++;
                add(summary.byStatus, row.status ?? 'MISSING');
                add(summary.byStagePath, row.stagePath ?? 'MISSING');
            }
        }
    }
    return summary;
}
function evaluateBundle(bundle, inputOptions) {
    const options = { mode: 'strict', ...inputOptions };
    if (!['technical', 'strict'].includes(options.mode) || !Number.isFinite(time(options.cutoff)))
        throw Error('nightly_stage_options_invalid');
    if (options.mode === 'strict' && (!HASH.test(options.expectedCodeHash ?? '') || !HASH.test(options.expectedConfigHash ?? '') || !RESULT_SOURCES.has(options.resultSource)))
        throw Error('nightly_stage_strict_identity_pins_required');
    if (options.expectedCodeHash != null && !HASH.test(options.expectedCodeHash) || options.expectedConfigHash != null && !HASH.test(options.expectedConfigHash)
        || options.resultSource != null && !RESULT_SOURCES.has(options.resultSource))
        throw Error('nightly_stage_identity_pin_invalid');
    if (!bundle || bundle.schemaVersion !== 'model-a-nightly-stage-audit-export-v1' || !Array.isArray(bundle.observations) || !Array.isArray(bundle.outcomes))
        throw Error('nightly_stage_export_schema_invalid');
    const cutoff = time(options.cutoff), excluded = {};
    const observed = observedCoverage(bundle.observations, cutoff);
    const coverage = { packets: bundle.observations.length, rows: observed.rows, observed,
        evaluatedCandidateRows: 0, duplicates: 0, missingInputProvenance: 0,
        missingQuoteUpdateProvenance: 0, missingStages: {}, nonbinaryRows: 0 };
    const reject = reason => { excluded[reason] = (excluded[reason] || 0) + 1; };
    const outcomeGroups = new Map(), resultIds = new Map();
    for (const o of bundle.outcomes) {
        if (object(o) && typeof o.id === 'string') {
            const digest = sha(o);
            if (resultIds.has(o.id) && resultIds.get(o.id) !== digest)
                throw Error('nightly_stage_duplicate_result_identity_conflict');
            resultIds.set(o.id, digest);
        }
        if (!object(o) || typeof o.id !== 'string' || typeof o.matchId !== 'string' || !Number.isFinite(time(o.kickoffAt)) || !RESULT_SOURCES.has(o.source)
            || options.resultSource && o.source !== options.resultSource || !count(o.homeGoals) || !count(o.awayGoals)
            || !(time(o.observedAt) > time(o.kickoffAt)) || !(time(o.recordedAt) >= time(o.observedAt)) || time(o.recordedAt) > cutoff) {
            reject('result_identity_time_or_source_invalid');
            continue;
        }
        const key = `${o.matchId}|${time(o.kickoffAt)}`, group = outcomeGroups.get(key) || [];
        group.push(o);
        outcomeGroups.set(key, group);
    }
    const outcomes = new Map();
    for (const [key, group] of outcomeGroups) {
        if (new Set(group.map(o => `${o.homeGoals}|${o.awayGoals}`)).size !== 1) {
            reject('conflicting_result_identity');
            continue;
        }
        outcomes.set(key, [...group].sort((a, b) => time(a.recordedAt) - time(b.recordedAt) || a.id.localeCompare(b.id))[0]);
    }
    const seen = new Map(), rows = [], nonbinary = [];
    for (const packet of bundle.observations) {
        if (!object(packet) || packet.schemaVersion !== 'nightly-a-stages-v1' || packet.family !== 'A' || typeof packet.jobId !== 'string'
            || typeof packet.matchId !== 'string' || !Array.isArray(packet.boards) || !(time(packet.captureCompletedAt) < time(packet.kickoffAt))
            || time(packet.captureCompletedAt) > cutoff) {
            reject('packet_identity_or_time_invalid');
            continue;
        }
        const packetHash = sha(packet);
        const provenance = packet.provenance, through = packet.inputAvailableThrough ?? provenance?.inputAvailableThrough;
        const declaredThrough = through !== null && through !== undefined;
        if (declaredThrough && (!Number.isFinite(time(through)) || time(through) > time(packet.captureCompletedAt))) {
            reject('input_available_through_future_or_invalid');
            continue;
        }
        // v1 only records local execution. A JSON assertion or a syntactic hash
        // cannot attest historical publication/availability of the underlying data.
        const verified = false;
        coverage.missingInputProvenance++;
        if (options.mode === 'strict') {
            reject('strict_v1_input_availability_unattested');
            continue;
        }
        const outcome = outcomes.get(`${packet.matchId}|${time(packet.kickoffAt)}`);
        if (!outcome) {
            reject('matching_available_result_missing');
            continue;
        }
        if (time(outcome.recordedAt) <= time(packet.captureCompletedAt)) {
            reject('result_available_before_capture');
            continue;
        }
        for (const board of packet.boards) {
            const m = board?.model;
            if (!m || typeof board.boardId !== 'string' || typeof m.version !== 'string' || !['codeHash', 'configHash', 'stateHash'].every(k => HASH.test(m[k] ?? ''))
                || options.expectedCodeHash && m.codeHash !== options.expectedCodeHash || options.expectedConfigHash && m.configHash !== options.expectedConfigHash
                || !(time(board.asOf) <= time(board.inferredAt)) || !(time(board.inferredAt) <= time(packet.captureCompletedAt))
                || !(time(board.inferredAt) < time(packet.kickoffAt)) || !Array.isArray(board.rows)) {
                reject('board_model_identity_or_time_invalid');
                continue;
            }
            if (declaredThrough && time(through) > time(board.asOf)) {
                reject('input_available_after_forecast');
                continue;
            }
            for (const r of board.rows) {
                coverage.evaluatedCandidateRows++;
                const id = `${packet.jobId}|${board.boardId}|${r.rowId}`;
                const digest = sha({ packetHash, board: { boardId: board.boardId, asOf: board.asOf, model: m }, row: r });
                if (seen.has(id)) {
                    if (seen.get(id) !== digest)
                        throw Error('nightly_stage_duplicate_identity_conflict');
                    coverage.duplicates++;
                    continue;
                }
                seen.set(id, digest);
                const q = r.quote;
                if (typeof r.rowId !== 'string' || typeof r.selection !== 'string' || !q || q.selection !== r.selection || q.market !== r.market || !QUOTE_SOURCES.has(q.source)
                    || !q.bookmaker || q.usedSyntheticOdds === true || q.priceType !== 'prematch' || !(q.odds > 1) || !Number.isFinite(q.odds)
                    || !(time(q.capturedAt) <= time(board.asOf))) {
                    reject('real_prematch_quote_identity_unverified');
                    continue;
                }
                const quoteVerified = q.timestampEvidence === 'provider_update' && Number.isFinite(time(q.updatedAt)) && time(q.updatedAt) <= time(q.capturedAt);
                if (q.updatedAt != null && (!Number.isFinite(time(q.updatedAt)) || time(q.updatedAt) > time(q.capturedAt))) {
                    reject('quote_update_time_invalid');
                    continue;
                }
                if (!quoteVerified)
                    coverage.missingQuoteUpdateProvenance++;
                if (options.mode === 'strict' && !quoteVerified) {
                    reject('strict_quote_update_provenance_missing');
                    continue;
                }
                const result = settledOutcome(q, outcome, cutoff);
                if (!result || result.returnMultiplier === null) {
                    reject('unsupported_or_incomplete_market_outcome');
                    continue;
                }
                const admission = ['canonical_selected', 'eligible_opportunity'].includes(r.status) ? 'admissible'
                    : ['prefilter_only', 'emitted_opportunity'].includes(r.status) ? 'discarded'
                        : r.status === 'not_evaluated' ? 'not_evaluated' : 'unknown';
                const observedStages = { ...r.probabilities, calibrationInput: r.calibrationInput };
                const probabilities = Object.fromEntries(STAGES.map(s => [s, validProbability(observedStages[s]) ? observedStages[s] : null]));
                const nv = noVigFor(q, Array.isArray(board.quotesSupplied) ? board.quotesSupplied : board.rows.map(row => row.quote));
                if (probabilities.marketNoVig !== null && (!quoteVerified || nv === null || !same(probabilities.marketNoVig, nv))) {
                    probabilities.marketNoVig = null;
                    reject('novig_companion_provenance_missing_or_mismatch');
                }
                for (const s of STAGES)
                    if (probabilities[s] === null)
                        coverage.missingStages[s] = (coverage.missingStages[s] || 0) + 1;
                const selectionKey = semanticSelectionKey(q);
                const offerKey = canonical([packet.matchId, time(packet.kickoffAt), m.version, m.codeHash, m.configHash,
                    q.source, q.bookmaker, selectionKey, q.odds, time(q.updatedAt ?? q.capturedAt)]);
                const row = { id, offerKey, matchId: packet.matchId, kickoffAt: packet.kickoffAt, forecastAt: board.inferredAt, availableAt: result.availableAt, market: r.market, selection: r.selection,
                    selectionKey, bookmaker: q.bookmaker,
                    confidence: r.confidence ?? null, admission, status: r.status, model: { version: m.version, codeHash: m.codeHash, configHash: m.configHash, stateHash: m.stateHash },
                    boardKind: board.kind, stagePath: r.stagePath, decisionPath: r.decisionPath ?? null, inputProvenance: verified ? 'verified' : 'technical_only', quoteProvenance: quoteVerified ? 'provider_update_verified' : 'update_time_missing', probabilities,
                    quoteAdmission: r.quoteReasonAtInference === null ? 'fresh_at_inference' : typeof r.quoteReasonAtInference === 'string' ? `rejected:${r.quoteReasonAtInference}` : 'unknown',
                    outcome: result.returnMultiplier === 0 ? 0 : result.returnMultiplier === q.odds ? 1 : null, returnMultiplier: result.returnMultiplier };
                if (!isBinaryMarket(q) || row.outcome === null) {
                    coverage.nonbinaryRows++;
                    nonbinary.push(row);
                    continue;
                }
                if (!STAGES.some(s => validProbability(probabilities[s]))) {
                    reject('no_scoreable_stage');
                    continue;
                }
                rows.push(row);
            }
        }
    }
    rows.sort((a, b) => a.id.localeCompare(b.id));
    nonbinary.sort((a, b) => a.id.localeCompare(b.id));
    const primary = primarySheets(rows);
    return { schemaVersion: 'model-a-nightly-stage-audit-v1', options, sourceSha256: sha(bundle), coverage, excluded,
        inputScopes: bundle.inputScopes ?? [],
        evaluatedRows: rows.length, evaluatedMatches: new Set(rows.map(r => r.matchId)).size,
        stageCoverage: Object.fromEntries(STAGES.map(s => [s, rows.filter(r => validProbability(r.probabilities[s])).length])),
        primary: { rows: primary.rows.length, distinctMatches: new Set(primary.rows.map(r => r.matchId)).size,
            includedIds: primary.rows.map(row => row.id),
            aggregateDuplicates: primary.aggregateDuplicates, retryDuplicates: primary.retryDuplicates,
            definition: 'Prefer the real bookmaker sheet for equivalent provider evidence and keep the earliest equivalent inference across retries. Distinct observed stages and admission remain available.',
            weighting: 'Within each paired cohort and process, give one unit to each match. Split it equally among semantic selections, then among distinct bookmakers, then among distinct observations for each bookmaker.',
            processes: processes(primary.rows) },
        processes: processes(rows, false),
        byStagePath: Object.fromEntries(Object.entries(groupBy(rows, r => r.stagePath)).map(([key, group]) => [key, { rows: group.length, processKeys: Object.keys(groupBy(group, r => `${r.boardKind}|${r.stagePath}`)) }])),
        byBoardKind: Object.fromEntries(Object.entries(groupBy(rows, r => r.boardKind)).map(([key, group]) => [key, { rows: group.length, processKeys: Object.keys(groupBy(group, r => `${r.boardKind}|${r.stagePath}`)) }])),
        nonbinary: { count: nonbinary.length, distinctMatches: new Set(nonbinary.map(r => r.matchId)).size,
            byMarket: Object.fromEntries(Object.entries(groupBy(nonbinary, r => r.market)).map(([k, v]) => [k, v.length])),
            note: 'DNB and markets with pushes or split-stake payouts are not binarized, including decided outcomes from those markets. Payouts remain diagnostic; no Bernoulli Brier/log loss is assigned.' },
        included: rows.map(r => ({ id: r.id, matchId: r.matchId, market: r.market, admission: r.admission, model: r.model, boardKind: r.boardKind, stagePath: r.stagePath, inputProvenance: r.inputProvenance, quoteProvenance: r.quoteProvenance })),
        limitations: ['Offline frozen-stage diagnostics; no refit, no tuning, no policy promotion or profitability claim.',
            'contextual is post-context raw output, not an exposed pre-context ensemble; no missing stage is imputed.',
            'Every comparison is paired on exactly the same examples. Common-five-stage conditions on stage availability and may select survivors.',
            'Probability strata use the same contextual decile for every compared stage. Offer counts describe coverage; primary scores balance the contribution of every match across the selections and bookmakers in the same cohort.',
            'v1 has no independently attested input availability: all its rows are technical_only, even if a JSON export claims verified. Strict mode always excludes v1 packets; pins and a declared inputAvailableThrough do not constitute evidence.',
            'Stage metrics use every available probability even if no other stage exists. Pairwise/common-stage metrics restrict to the same examples within each board kind and stage path; prefilter and emitted calibration are never combined.',
            'Primary sheet rows deduplicate aggregate copies and unchanged-offer retries. Full process diagnostics retain all genuine observations; neither view represents independent trials.',
            'Statistical markets require explicit same-match/same-kickoff immutable field evidence with hashes, source and availability times. The current Understat goal-only exporter supplies none, so shots/cards stay unsupported or incomplete rather than backfilled.',
            'Discarded/not-evaluated rows are separate strata; observed probabilities alone do not prove eligibility or real quote freshness passed original policy.',
            'There are no confidence intervals or significance claims; comparisons are descriptive and model identities remain separated.'] };
}
function parseArguments(argv) {
    if (argv.length === 1 && argv[0] === '--help')
        return { help: true };
    const map = { '--input': 'input', '--out': 'out', '--cutoff': 'cutoff', '--mode': 'mode', '--expected-code-hash': 'expectedCodeHash', '--expected-config-hash': 'expectedConfigHash', '--result-source': 'resultSource' }, o = {};
    const inputs = [];
    for (let i = 0; i < argv.length; i++) {
        const k = map[argv[i]], v = argv[++i];
        if (!k || k !== 'input' && Object.hasOwn(o, k) || typeof v !== 'string' || v.startsWith('--'))
            throw Error('nightly_stage_arguments_invalid');
        if (k === 'input') inputs.push(v);
        else o[k] = v;
    }
    if (!inputs.length || !o.out || !o.cutoff)
        throw Error('nightly_stage_arguments_invalid');
    o.input = inputs[0]; // Preserve the single-input parser contract.
    o.inputs = inputs;
    return o;
}
function mergeBundles(documents, options) {
    if (!Array.isArray(documents) || !documents.length || !Number.isFinite(time(options.cutoff))) {
        throw Error('nightly_stage_merge_scope_invalid');
    }
    const sources = new Set(options.resultSource ? [options.resultSource] : []);
    const scopes = [];
    for (const document of documents) {
        if (document?.schemaVersion !== 'model-a-nightly-stage-audit-export-v1'
            || !Array.isArray(document.observations) || !Array.isArray(document.outcomes)) {
            throw Error('nightly_stage_merge_schema_mismatch');
        }
        if (document.cutoff != null && !Number.isFinite(time(document.cutoff))) {
            throw Error('nightly_stage_merge_export_cutoff_invalid');
        }
        if (document.resultSource != null) sources.add(document.resultSource);
        for (const outcome of document.outcomes) sources.add(outcome.source);
        scopes.push({ runId: document.runId ?? null, exportCutoff: document.cutoff ?? null, sourceSha256: sha(document),
            observations: document.observations.length, outcomes: document.outcomes.length,
            exportCoverage: { fixtures: document.coverage?.fixtures ?? null,
                excludedFixtures: document.coverage?.excludedFixtures ?? {}, excludedOutcomes: document.coverage?.excludedOutcomes ?? {} } });
    }
    if (sources.size > 1 || [...sources].some(source => !RESULT_SOURCES.has(source))) {
        throw Error('nightly_stage_merge_result_source_mismatch');
    }
    if (documents.length > 1 && sources.size !== 1) {
        throw Error('nightly_stage_merge_result_source_missing');
    }
    return { schemaVersion: 'model-a-nightly-stage-audit-export-v1', cutoff: options.cutoff,
        resultSource: [...sources][0] ?? null,
        observations: documents.flatMap(document => document.observations),
        outcomes: documents.flatMap(document => document.outcomes),
        inputScopes: scopes,
        mergePolicy: 'Explicit common evaluation cutoff; observations and available outcomes are pooled before scoring, never averages of reports. Earlier export cutoffs can leave missing labels; coverage is limited to the evidence supplied.' };
}
function main(argv = process.argv.slice(2)) {
    const args = parseArguments(argv);
    if (args.help) {
        console.log('Usage: node backend/scripts/model-a-nightly-stage-audit.js --input run1.json [--input run2.json ...] --out report.json --cutoff UTC --mode technical|strict [--expected-code-hash SHA256 --expected-config-hash SHA256 --result-source understat|football_data_org]\nInput: schemaVersion=model-a-nightly-stage-audit-export-v1; observations=[immutable nightly-a-stages-v1 packets]; outcomes=[{id,matchId,kickoffAt,source,observedAt,recordedAt,homeGoals,awayGoals}]. Repeated inputs require the same schema and result source; --cutoff is the explicit common cutoff. Evidence is pooled before scoring and overlaps are deduplicated. No providers or database writes. Strict mode is the default, requires identity pins and excludes every v1 packet because v1 has no independently attested input availability. Use technical explicitly for diagnostics.');
        return;
    }
    const { input, inputs, out, ...options } = args;
    const bundle = mergeBundles(inputs.map(filename => JSON.parse(fs.readFileSync(filename, 'utf8'))), options);
    if (bundle.resultSource && !options.resultSource) options.resultSource = bundle.resultSource;
    const result = evaluateBundle(bundle, options);
    result.inputScopes = bundle.inputScopes;
    result.mergePolicy = bundle.mergePolicy;
    fs.writeFileSync(out, JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
    console.log(JSON.stringify({ evaluatedRows: result.evaluatedRows, evaluatedMatches: result.evaluatedMatches, mode: result.options.mode, excluded: result.excluded }));
}
if (require.main === module) {
    try {
        main();
    }
    catch (e) {
        console.error(/^nightly_stage_/.test(e.message) ? e.message : 'nightly_stage_audit_failed');
        process.exitCode = 1;
    }
}
module.exports = { STAGES, evaluateBundle, mergeBundles, noVigFor, isBinaryMarket, parseArguments, canonical };
