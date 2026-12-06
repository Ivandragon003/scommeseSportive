'use strict';

const { ValueBettingEngine } = require('../../dist/models/value/ValueBettingEngine');
const engine = new ValueBettingEngine();
const close = (a,b,tolerance = 1e-10) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a-b) <= tolerance;
const unavailable = reason => ({ status: 'unavailable', reason });
const time = value => typeof value === 'string' && /(?:Z|[+-]\d\d:\d\d)$/.test(value) ? Date.parse(value) : NaN;

function marketGroup(q) {
  if (q.team != null || q.playerId != null) return null;
  if (q.market === '1x2' && q.line == null) return { home: 'homeWin', draw: 'draw', away: 'awayWin' };
  if (q.market === 'btts' && q.line == null) return { yes: 'btts', no: 'bttsNo' };
  if (q.market === 'totals' && [.5,1.5,2.5,3.5,4.5].includes(q.line))
    return { over: 'over' + String(q.line * 10).padStart(2, '0'), under: 'under' + String(q.line * 10).padStart(2, '0') };
  if (q.market === 'shots' && [15.5,20.5,25.5].includes(q.line))
    return { over: 'shotsOver' + q.line * 10, under: 'shotsUnder' + q.line * 10 };
  return null;
}

function validPrice(q, f, source) {
  const updated = time(q.updatedAt), captured = time(q.capturedAt), forecast = time(source.forecastAt);
  return q.source === 'odds_api' && q.priceType === 'prematch' && q.timestampEvidence === 'provider_update' &&
    q.usedSyntheticOdds !== true && typeof q.bookmaker === 'string' && q.bookmaker.trim().length > 0 &&
    typeof q.odds === 'number' && Number.isFinite(q.odds) && q.odds > 1 &&
    updated <= captured && captured <= forecast && forecast - updated <= 300000 &&
    forecast === time(f.forecastAt) && forecast <= time(source.inferredAt) && time(source.inferredAt) <= time(f.observedAt);
}

function observedBlend(p, e) {
  // Exact native affine step (ValueBettingEngine.blendWithMarketProbability).
  // The unrounded weights are captured inside that call, never reconstructed
  // from rounded opportunity diagnostics. Reproduce the original call first.
  return Number(Math.max(.001, Math.min(.999, p * e.modelWeight + e.marketProbabilityNoVig * e.marketWeight)).toFixed(6));
}

function compareQuote(row, group, fixture, comparison) {
  const { quote, source, offer } = row, keys = marketGroup(quote);
  if (!keys || keys[quote.side] !== quote.selection) return unavailable('unsupported_quote_market');
  const arm = quote.market === 'shots' ? comparison.shots : comparison.goals;
  if (arm.status !== 'predicted') return unavailable(arm.reason);
  if (!validPrice(quote, fixture, source)) return unavailable('price_not_verified_at_inference');
  const prices = [];
  for (const [side, selection] of Object.entries(keys)) {
    const siblings = group.filter(r => r.quote.side === side && r.quote.selection === selection &&
      validPrice(r.quote, fixture, r.source));
    const odds = [...new Set(siblings.map(r => r.quote.odds))];
    if (odds.length !== 1) return unavailable('incomplete_or_conflicting_book');
    prices.push(odds[0]);
  }
  const e = offer.blendEvidence;
  if (!e || e.schema !== 'a-observed-native-blend-v1') return unavailable('native_blend_evidence_missing');
  if (!['none','insufficient_sample'].includes(e.calibrationStatus) ||
      !close(e.calibrationInput, e.modelProbability)) return unavailable('secondary_market_calibration_unreproducible');
  const companions = prices.filter((_,idx) => Object.keys(keys)[idx] !== quote.side).sort((a,b) => a-b);
  const supplied = Array.isArray(e.companionOdds) ? [...e.companionOdds].sort((a,b) => a-b) : [];
  const implied = engine.impliedProbabilityNoVig(quote.odds, prices);
  const bookImplied = (1 / quote.odds) / prices.reduce((sum, price) => sum + 1 / price, 0);
  if (e.applied !== true || e.hasCompanionOdds !== true || e.rawProbabilitySha256 !== comparison.rawSportingSha256 ||
      e.odds !== quote.odds || companions.length !== supplied.length ||
      companions.some((price, i) => price !== supplied[i]) ||
      !close(implied, e.marketProbabilityNoVig) || !close(offer.probabilities?.marketNoVig, bookImplied) ||
      !close(offer.probabilities?.contextual, fixture.correctedSporting.rawProbabilities[quote.selection]) ||
      !(e.modelWeight >= .4 && e.modelWeight <= .84) || !close(e.marketWeight + e.modelWeight, 1) ||
      !close(e.outputProbability, observedBlend(e.modelProbability, e)) ||
      !close(e.outputProbability, offer.probabilities?.blended, .000051) ||
      !close(e.modelProbability, offer.probabilities?.calibrated, .000051) ||
      !['codeHash','configHash','version'].every(k => offer.model?.[k] === comparison.sourceModel[k]))
    return unavailable('native_blend_trace_mismatch');
  const probabilities = Object.fromEntries(Object.entries(arm.probabilities)
    .map(([name, v]) => [name, observedBlend(v[quote.selection], e)]));
  return { status: 'predicted', probabilities, marketProbabilityNoVig: implied, modelWeight: e.modelWeight,
    observedOperationalProbability: e.outputProbability };
}

function postBlend(f, comparison) {
  const rows = [], groups = new Map(), seen = new Set();
  for (const offer of f.offers ?? []) {
    for (const source of offer.provenance ?? []) {
      if (source.boardKind !== 'bookmaker') continue;
      const quote = offer.quote, identity = JSON.stringify([source.boardId, source.rowId]);
      if (!quote || source.jobId !== f.jobId || source.runId !== f.runId || offer.matchId !== f.matchId ||
          offer.kickoffAt !== f.kickoffAt || source.selection !== quote.selection || seen.has(identity)) continue;
      seen.add(identity);
      const group = JSON.stringify([source.boardId, quote.bookmaker, quote.market, quote.line ?? null,
        quote.team ?? null, quote.playerId ?? null, quote.capturedAt, quote.updatedAt]);
      const row = { group, quote, source, offer };
      if (!groups.has(group)) groups.set(group, []);
      groups.get(group).push(row);
      rows.push(row);
    }
  }
  return rows.filter(row => row.source.boardId === row.offer.primary?.boardId &&
    row.source.rowId === row.offer.primary.rowId).map(row => ({ selection: row.quote.selection, bookmaker: row.quote.bookmaker,
    boardId: row.source.boardId, rowId: row.source.rowId, stagePath: row.offer.stagePath,
    capturedStatus: row.offer.status, quote: row.quote,
    ...compareQuote(row, groups.get(row.group), f, comparison) }));
}

module.exports = { postBlend, observedBlend };
