'use strict';

// Research-only. Normalize copies of a captured offer while retaining distinct model outputs and decisions.
const { createHash } = require('node:crypto');
const { validateBlendEvidence } = require('./model-a-shadow-bridge/capture');
const isRecord = value => !!value && typeof value === 'object' && !Array.isArray(value);
const validId = value => typeof value === 'string' && value.trim().length > 0;
const validHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const order = value => Array.isArray(value) ? value.map(order) : isRecord(value)
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, order(value[key])])) : value;
const hashCanonical = value => createHash('sha256').update(JSON.stringify(order(value))).digest('hex');
const fail = code => { const error = new Error(code); error.code = code; throw error; };
const QUOTE_MAX_AGE_MS = 300_000;

function instant(value) {
  const match = typeof value === 'string'
    && /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i.exec(value);
  if (!match || Number(match[2]) > 23 || Number(match[3]) > 59 || Number(match[4]) > 59) return NaN;
  const day = new Date(`${match[1]}T00:00:00Z`);
  return Number.isFinite(day.getTime()) && day.toISOString().slice(0, 10) === match[1] ? Date.parse(value) : NaN;
}

// Match provider-decoded market semantics across different app key spellings.
const selectionParts = ({ market, side, line, team, playerId }) =>
  [market, side, line ?? null, team ?? null, playerId ?? null];
const semanticSelectionKey = quote => JSON.stringify(selectionParts(quote));

function bind(bindings, key, value, conflict) {
  const hash = hashCanonical(value);
  if (!bindings.has(key)) {
    bindings.set(key, hash);
    return true;
  }
  if (bindings.get(key) !== hash) fail(conflict);
  return false;
}

function sourceOffer(packet, row, board) {
  const { quote, stagePath, status, decisionPath, selection, selectionKey, market, probabilities } = row;
  const { model, asOf, inferredAt } = board;
  const times = [quote?.updatedAt, quote?.capturedAt, asOf, inferredAt,
    packet.captureCompletedAt, packet.kickoffAt].map(instant);
  if (!isRecord(quote) || !isRecord(probabilities) || selection !== quote.selection || market !== quote.market
    || Object.values(probabilities).some(p => p !== null && (!Number.isFinite(p) || p < 0 || p > 1))
    || ![market, selection, selectionKey, quote.side, quote.bookmaker].every(validId)
    || (quote.line != null && !Number.isFinite(quote.line)) || (quote.team != null && !['home', 'away'].includes(quote.team))
    || (quote.playerId != null && !validId(quote.playerId))
    || !['operational_opportunity', 'prefilter_board', 'quote_only'].includes(stagePath)
    || !['canonical_selected', 'eligible_opportunity', 'emitted_opportunity', 'prefilter_only', 'not_evaluated'].includes(status)
    || (decisionPath != null && !['operational_opportunity', 'canonical_rank'].includes(decisionPath))
    || quote.source !== 'odds_api' || quote.priceType !== 'prematch' || quote.timestampEvidence !== 'provider_update'
    || quote.usedSyntheticOdds === true || !Number.isFinite(quote.odds) || quote.odds <= 1
    || !times.every(Number.isFinite) || !(times[0] <= times[1] && times[1] <= times[2] && times[2] <= times[3]
      && times[3] <= times[4] && times[4] < times[5])
    || times[2] - times[0] > QUOTE_MAX_AGE_MS
    || ![model?.codeHash, model?.configHash, model?.stateHash].every(validHash) || !validId(model.version)) {
    fail('invalid_shadow_offer_evidence');
  }
  const choice = selectionParts(quote);
  const offer = [packet.matchId, times[5], packet.family, model.version, model.codeHash, model.configHash,
    quote.source, quote.bookmaker, ...choice, quote.odds, times[0], stagePath, decisionPath ?? null, status];
  const observed = { probabilities, calibrationInput: row.calibrationInput ?? null, marketNoVigObserved: row.marketNoVigObserved ?? null,
    quoteReasonAtInference: row.quoteReasonAtInference ?? null, confidence: row.confidence ?? null, ev: row.ev ?? null,
    marketCategory: row.marketCategory ?? null, qualityEvidence: row.qualityEvidence ?? null, canonicalRank: row.canonicalRank ?? null };
  try {
    const blendEvidence = validateBlendEvidence(row);
    if (blendEvidence) observed.blendEvidence = blendEvidence;
  } catch (error) {
    if (error.code !== 'corrected_blend_evidence_invalid') throw error;
    observed.blendEvidenceStatus = error.code;
  }
  const provenance = { jobId: packet.jobId, runId: packet.runId, boardId: board.boardId, boardKind: board.kind,
    rowId: row.rowId, selection, selectionKey, stateHash: model.stateHash, forecastAt: asOf,
    inferredAt, quoteCapturedAt: quote.capturedAt };
  return { offer, observed, provenance, semanticSelection: JSON.stringify(choice) };
}

const preferMakerEvidence = (a, b) => Number(a.boardKind !== 'bookmaker') - Number(b.boardKind !== 'bookmaker')
  || instant(a.inferredAt) - instant(b.inferredAt) || a.jobId.localeCompare(b.jobId)
  || a.boardId.localeCompare(b.boardId) || a.rowId.localeCompare(b.rowId);

function deduplicateShadowOffers(packets) {
  if (!Array.isArray(packets)) fail('invalid_shadow_packets');
  const packetBindings = new Map(), boards = new Map(), rows = new Map(), inferences = new Map(), offers = new Map();
  const noVigByBoardKind = new Map();
  const counts = { packetCopies: 0, boardCopies: 0, immutableRowCopies: 0, enteredRows: 0,
    equivalentOffers: 0, retainedOffers: 0, distinctContentForSameOffer: 0 };
  const distinct = new Map();
  for (const packet of packets) {
    if (!isRecord(packet) || packet.schemaVersion !== 'nightly-a-stages-v1' || packet.family !== 'A'
      || ![packet.jobId, packet.matchId, packet.runId].every(validId) || !Array.isArray(packet.boards)) fail('invalid_shadow_packet');
    if (!bind(packetBindings, packet.jobId, packet, 'shadow_packet_identity_conflict')) {
      counts.packetCopies++;
      continue;
    }
    for (const board of packet.boards) {
      if (!isRecord(board) || !validHash(board.boardId) || !['bookmaker', 'aggregate'].includes(board.kind)
        || !Array.isArray(board.rows)) fail('invalid_shadow_board');
      if (!bind(boards, `${packet.jobId}:${board.boardId}`, board, 'shadow_board_identity_conflict')) {
        counts.boardCopies++;
        continue;
      }
      for (const row of board.rows) {
        if (!isRecord(row) || !validHash(row.rowId)) fail('invalid_shadow_row');
        if (!bind(rows, `${packet.jobId}:${board.boardId}:${row.rowId}`, row, 'shadow_row_identity_conflict')) {
          counts.immutableRowCopies++;
          continue;
        }
        counts.enteredRows++;
        const { offer, observed, provenance, semanticSelection } = sourceOffer(packet, row, board);
        if (observed.blendEvidenceStatus) counts.invalidBlendEvidence = (counts.invalidBlendEvidence ?? 0) + 1;
        const semIdentity = hashCanonical(offer);
        const inference = hashCanonical([semIdentity, provenance.stateHash, instant(provenance.forecastAt)]);
        const { probabilities: { marketNoVig, ...nativeProbabilities }, ...nativeEvidence } = observed;
        bind(inferences, inference, { ...nativeEvidence, probabilities: nativeProbabilities }, 'shadow_inference_identity_conflict');
        // The aggregate may lack complete same-book companion prices for
        // this diagnostic even when native inputs match the bookmaker board.
        bind(noVigByBoardKind, `${inference}:${provenance.boardKind}`, marketNoVig ?? null, 'shadow_inference_identity_conflict');
        const id = hashCanonical([semIdentity, observed]);
        const group = offers.get(id);
        if (group) {
          group.provenance.push(provenance);
          if (preferMakerEvidence(provenance, group.primary) < 0) {
            group.primary = provenance;
            group.quote = row.quote;
            group.model = board.model;
          }
          counts.equivalentOffers++;
        } else {
          distinct.set(semIdentity, (distinct.get(semIdentity) ?? 0) + 1);
          offers.set(id, { id, semanticOfferId: semIdentity, selectionKey: semanticSelection, matchId: packet.matchId, kickoffAt: packet.kickoffAt,
            quote: row.quote, model: board.model, status: row.status, stagePath: row.stagePath,
            decisionPath: row.decisionPath ?? null, ...observed, primary: provenance, provenance: [provenance] });
        }
      }
    }
  }
  counts.retainedOffers = offers.size;
  counts.distinctContentForSameOffer = [...distinct.values()].filter(size => size > 1).length;
  const normalized = [...offers.values()].sort((a, b) => a.id.localeCompare(b.id));
  for (const offer of normalized) offer.provenance.sort(preferMakerEvidence);
  return { counts, offers: normalized };
}

module.exports = { deduplicateShadowOffers, hashCanonical, semanticSelectionKey, QUOTE_MAX_AGE_MS };
