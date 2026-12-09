'use strict';
// Loads `matches` (SELECT only) and builds one row per match with complete cards: baseline forecast,
// as-of features and booking points. `eligible` marks the evaluation sample (>= 6 prior card matches per team).
const { openReadOnly } = require('./db.cjs');
const { overProbs, baselineForecast } = require('./baseline.cjs');
const { bookingPoints, hasCards, buildCompetitionFeatures } = require('./features.cjs');
const { scoreRow } = require('./evaluate.cjs');

const TOP5 = ['Serie A', 'Premier League', 'La Liga', 'Bundesliga', 'Ligue 1'];
const CUTOFF = '2026-11-05T23:59:59.999Z';
const MIN_TEAM_CARD_MATCHES = 6; // as in the July 2026 as-of cards backtest

const count = (v) => {
  if (typeof v !== 'number' && typeof v !== 'string') return undefined;
  if (typeof v === 'string' && !v.trim()) return undefined;
  const n = Number(v); return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
};
const num = (v) => (v == null || !Number.isFinite(Number(v)) ? undefined : Number(v));
const parseJson = (v) => { try { return v ? JSON.parse(String(v)) : null; } catch { return null; } };

async function load() {
  const db = openReadOnly();
  try {
    const rows = await db.select(`SELECT match_id, home_team_id, away_team_id, date, home_goals, away_goals, home_xg, away_xg,
        home_shots, away_shots, home_shots_on_target, away_shots_on_target, home_possession, away_possession,
        home_fouls, away_fouls, home_yellow_cards, away_yellow_cards, home_red_cards, away_red_cards, referee,
        competition, season, fd_odds_json
      FROM matches WHERE competition IN (${TOP5.map(() => '?').join(',')}) AND date <= ?`, [...TOP5, CUTOFF]);
    // Same mapping as PredictionService.mapCompletedMatches (completed matches only).
    return rows.filter((m) => m.home_goals != null && m.away_goals != null && String(m.match_id ?? '').trim()
        && Number(m.home_goals) >= 0 && Number(m.away_goals) >= 0 && Number.isFinite(Date.parse(m.date)))
      .map((m) => ({
        matchId: String(m.match_id), homeTeamId: String(m.home_team_id), awayTeamId: String(m.away_team_id),
        date: new Date(Date.parse(/(?:Z|[+-]\d{2}:?\d{2})$/i.test(m.date) ? m.date : `${m.date}Z`)),
        homeGoals: Number(m.home_goals), awayGoals: Number(m.away_goals), homeXG: num(m.home_xg), awayXG: num(m.away_xg),
        homeShotsOnTarget: count(m.home_shots_on_target), awayShotsOnTarget: count(m.away_shots_on_target),
        homeTotalShots: count(m.home_shots), awayTotalShots: count(m.away_shots),
        homePossession: num(m.home_possession), awayPossession: num(m.away_possession),
        homeFouls: num(m.home_fouls), awayFouls: num(m.away_fouls),
        homeYellowCards: count(m.home_yellow_cards), awayYellowCards: count(m.away_yellow_cards),
        homeRedCards: count(m.home_red_cards), awayRedCards: count(m.away_red_cards),
        referee: m.referee ?? undefined, competition: m.competition, season: m.season, fdOdds: parseJson(m.fd_odds_json),
      }))
      .sort((a, b) => a.date - b.date || a.matchId.localeCompare(b.matchId));
  } finally { db.close(); }
}

// Returns eligible rows (evaluation sample), all card rows (for the chronological level factor), coverage.
async function buildDataset() {
  const matches = await load();
  const rows = [];
  const cardRows = [];
  const coverage = {};
  let maxFlatDiff = 0;
  for (const competition of TOP5) {
    const history = matches.filter((m) => m.competition === competition);
    const features = buildCompetitionFeatures(competition, history);
    for (const m of history) {
      const cov = (coverage[competition] ??= {})[m.season] ??= { matches: 0, cards: 0, referee: 0, odds: 0, eligible: 0, eligibleRefereeWithHistory: 0 };
      cov.matches += 1;
      if (String(m.referee ?? '').trim()) cov.referee += 1;
      if (m.fdOdds?.opening?.homeWin) cov.odds += 1;
      if (!hasCards(m)) continue;
      cov.cards += 1;
      const base = baselineForecast(m, history);
      const bp = bookingPoints(m);
      const row = { matchId: m.matchId, competition, season: m.season, date: m.date, bp, base, feat: features.get(m.matchId),
        eligible: base.homeYellowN >= MIN_TEAM_CARD_MATCHES && base.awayYellowN >= MIN_TEAM_CARD_MATCHES };
      cardRows.push(row);
      if (!row.eligible) continue;
      cov.eligible += 1;
      if (row.feat.refereeKnown && row.feat.refereeN > 0) cov.eligibleRefereeWithHistory += 1;
      const recomputed = overProbs(base.mu, base.r);
      base.flat.forEach((p, i) => { maxFlatDiff = Math.max(maxFlatDiff, Math.abs(p - recomputed[i])); });
      row.baseScore = scoreRow(base.mu, base.r, bp);
      rows.push(row);
    }
  }
  return { rows, cardRows, coverage, maxFlatDiff };
}

module.exports = { TOP5, CUTOFF, MIN_TEAM_CARD_MATCHES, buildDataset };
