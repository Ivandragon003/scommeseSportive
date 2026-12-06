const test = require('node:test');
const assert = require('node:assert/strict');
const { deduplicateShadowOffers, hashCanonical } = require('../scripts/model-a-shadow-dedup');

const asOf = '2026-12-06T09:30:00.000Z', inferredAt = '2026-12-06T09:30:30.000Z';
const kickoffAt = '2026-12-06T14:30:00.000Z', captureCompletedAt = '2026-12-06T09:31:00.000Z';
const fixture = { schemaVersion: 'nightly-a-stages-v1', family: 'A', jobId: 'job-1', runId: 'nightly-1',
  matchId: 'understat_1', kickoffAt, captureCompletedAt };
const model = { source: 'PredictionService', version: 'APP-A-a1', codeHash: 'a'.repeat(64), configHash: 'b'.repeat(64) };
const source = { source: 'odds_api', bookmaker: 'Initial bookmaker', market: 'totals', side: 'over', line: 2.5,
  selection: 'over25', odds: 2.1, capturedAt: asOf, updatedAt: asOf, priceType: 'prematch', timestampEvidence: 'provider_update' };

function row(name, options = {}) {
  const quote = { ...source, ...options.quote };
  const { selection, market, side, line } = quote;
  return { rowId: hashCanonical(name), selection, market, selectionKey: JSON.stringify([market, side, line, null, null]),
    quote, probabilities: { contextual: .6, calibrated: .55, ...options.probabilities },
    stagePath: options.stagePath ?? 'operational_opportunity', status: options.status ?? 'eligible_opportunity' };
}
function board(name, rows, { kind = 'bookmaker', state = name, version = model.version } = {}) {
  return { boardId: hashCanonical(name), asOf, inferredAt,
    model: { ...model, version, stateHash: hashCanonical(state) }, kind, rows };
}

test('equivalent copies keep bookmaker primary provenance and distinct lines, books, models, states and discard paths', () => {
  const discarded = row('discarded', { stagePath: 'prefilter_board', status: 'prefilter_only' });
  const store = { ...fixture, boards: [
    board('aggregate', [row('aggregate-copy')], { kind: 'aggregate' }),
    board('bookmaker', [row('bookmaker-copy'), row('new-line', { quote: { line: 3.5, selection: 'over35' } }),
      row('new-bookmaker', { quote: { bookmaker: 'Another bookmaker' } }), discarded]),
    board('other-model', [row('other-model')], { version: 'APP-A-b2' }),
    board('new-state', [row('new-state', { probabilities: { contextual: .58 } })]),
    board('other-status', [row('other-status', { status: 'emitted_opportunity' })]),
  ] };
  const repeated = deduplicateShadowOffers([store, structuredClone(store)]);
  assert.equal(repeated.counts.enteredRows, 8);
  assert.equal(repeated.counts.packetCopies, 1);
  assert.equal(repeated.counts.equivalentOffers, 1);
  assert.equal(repeated.counts.retainedOffers, 7);
  assert.equal(repeated.counts.distinctContentForSameOffer, 1);
  assert.ok(repeated.offers.some(item => item.status === discarded.status && item.stagePath === discarded.stagePath));
  assert.ok(repeated.offers.some(item => item.status === 'emitted_opportunity'));
  assert.equal(repeated.offers.filter(item => item.quote.line === 3.5).length, 1);
  assert.equal(repeated.offers.filter(item => item.quote.bookmaker === 'Another bookmaker').length, 1);
  assert.equal(repeated.offers.filter(item => item.model.version === 'APP-A-b2').length, 1);
  const copy = repeated.offers.find(item => item.provenance.length === 2);
  assert.equal(copy.primary.boardKind, 'bookmaker');
  assert.equal(new Set(copy.provenance.map(item => item.stateHash)).size, 2);
  const reordered = deduplicateShadowOffers([{ ...store, boards: [...store.boards].reverse() }]);
  assert.deepEqual(reordered.offers, repeated.offers);
});

test('different evidence under the same packet, board, row or inference identity fails closed', () => {
  const original = { ...fixture, boards: [board('original', [row('observed')])] };
  const otherPacket = structuredClone(original);
  otherPacket.boards[0].rows[0].probabilities.contextual = .5;
  assert.throws(() => deduplicateShadowOffers([original, otherPacket]), { code: 'shadow_packet_identity_conflict' });
  const otherBoard = { ...original, boards: [original.boards[0], otherPacket.boards[0]] };
  assert.throws(() => deduplicateShadowOffers([otherBoard]), { code: 'shadow_board_identity_conflict' });
  const changed = row('observed', { probabilities: { contextual: .9 } });
  const duplicatedRow = { ...fixture, boards: [board('duplicated-row', [row('observed'), changed])] };
  assert.throws(() => deduplicateShadowOffers([duplicatedRow]), { code: 'shadow_row_identity_conflict' });
  const conflictingInference = { ...fixture, boards: [original.boards[0],
    board('contradiction', [changed], { state: 'original' })] };
  assert.throws(() => deduplicateShadowOffers([conflictingInference]), { code: 'shadow_inference_identity_conflict' });
});

test('one inference can have different no-vig diagnostics across aggregate and bookmaker boards', () => {
  const aggregate = row('aggregate-no-companions', { probabilities: { marketNoVig: null } });
  const bookmaker = row('bookmaker-companions', { probabilities: { marketNoVig: .5 } });
  const state = 'same-native-state';
  const packet = { ...fixture, boards: [board('aggregate', [aggregate], { kind: 'aggregate', state }),
    board('bookmaker', [bookmaker], { state })] };
  const normalized = deduplicateShadowOffers([packet]);
  assert.equal(normalized.offers.length, 2);
  assert.equal(normalized.offers.find(offer => offer.primary.boardKind === 'aggregate').probabilities.marketNoVig, null);
  assert.equal(normalized.offers.find(offer => offer.primary.boardKind === 'bookmaker').probabilities.marketNoVig, .5);
  const sameKindConflict = { ...packet, boards: [...packet.boards,
    board('other-bookmaker-board', [aggregate], { state })] };
  assert.throws(() => deduplicateShadowOffers([sameKindConflict]), { code: 'shadow_inference_identity_conflict' });
  const nativeConflict = structuredClone(packet);
  nativeConflict.boards[1].rows[0].probabilities.calibrated = .54;
  assert.throws(() => deduplicateShadowOffers([nativeConflict]), { code: 'shadow_inference_identity_conflict' });
});

test('compact selection aliases share semantic identity but retain exact source keys and chronology', () => {
  const first = row('compact-over25');
  const alias = row('legacy-over2.5', { quote: { selection: 'over2.5' } });
  const update = row('later-provider-update', { quote: { updatedAt: '2026-12-06T09:29:59.000Z' } });
  const normalized = deduplicateShadowOffers([{ ...fixture, boards: [board('aliases', [first, alias, update])] }]);
  assert.equal(normalized.offers.length, 2);
  const equivalent = normalized.offers.find(offer => offer.provenance.length === 2);
  assert.equal(equivalent.selectionKey, first.selectionKey);
  assert.deepEqual(equivalent.provenance.map(evidence => evidence.selection).sort(), ['over2.5', 'over25']);
  assert.equal(normalized.offers.filter(offer => offer.quote.updatedAt === asOf).length, 1);
});

test('source quote availability must be a genuine and current provider update at forecast time', () => {
  const rejected = [
    { updatedAt: '2026-12-06T09:24:59.999Z' },
    { updatedAt: '2026-12-06T09:30:01.000Z' },
    { updatedAt: '2026-11-31T09:30:00.000Z' },
    { timestampEvidence: 'observed_snapshot' },
    { usedSyntheticOdds: true },
  ];
  for (const quote of rejected) {
    const packet = { ...fixture, boards: [board('rejected', [row('rejected', { quote })])] };
    assert.throws(() => deduplicateShadowOffers([packet]), { code: 'invalid_shadow_offer_evidence' });
  }
});

test('exact blending evidence is preserved only when it agrees with the provider price and the observed stages', () => {
  const companionOdds = [1.8];
  const odds = source.odds, modelWeight = .7, marketWeight = 1 - modelWeight;
  const marketProbabilityNoVig = (1 / odds) / (1 / odds + 1 / companionOdds[0]);
  const outputProbability = Number((.55 * modelWeight + marketProbabilityNoVig * marketWeight).toFixed(6));
  const round = x => Number((x * 100).toFixed(2)) / 100;
  const sourceRow = { ...row('exact-blend', { probabilities: { blended: round(outputProbability) } }),
    marketCategory: 'goals', calibrationInput: .6, marketNoVigObserved: round(marketProbabilityNoVig),
    blendEvidence: { schema: 'a-observed-native-blend-v1', rawProbabilitySha256: 'e'.repeat(64),
      calibrationInput: .6, modelProbability: .55, marketProbabilityNoVig, modelWeight, marketWeight, outputProbability,
      applied: true, learnedWeightApplied: false, calibrationStatus: 'applied', odds, companionOdds,
      category: 'goals', hasCompanionOdds: true, uncertaintyFactor: .4, dataQuality: .7 },
  };
  const packet = { ...fixture, boards: [board('with-blend', [sourceRow])] };
  const verified = deduplicateShadowOffers([packet]);
  assert.deepEqual(verified.offers[0].blendEvidence, sourceRow.blendEvidence);
  const invalid = structuredClone(packet);
  invalid.boards[0].rows[0].blendEvidence.odds = 2.2;
  const diagnostic = deduplicateShadowOffers([invalid]);
  assert.equal(diagnostic.counts.invalidBlendEvidence, 1);
  assert.equal(diagnostic.offers[0].blendEvidenceStatus, 'corrected_blend_evidence_invalid');
  assert.equal(Object.hasOwn(diagnostic.offers[0], 'blendEvidence'), false);
  assert.equal(diagnostic.offers[0].probabilities.blended, round(outputProbability));
});
