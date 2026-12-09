'use strict';
// As-of features for the three pre-registered hypotheses. Every aggregate uses only matches of the
// same competition that ended before the target kickoff (kickoff + 2h <= target kickoff, the same
// HISTORICAL_RESULT_DELAY_MS rule as BacktestingEngine.availableHistory).

const RESULT_DELAY_MS = 2 * 60 * 60 * 1000;

// H3 derby list, fixed in advance (written before any evaluation). Team ids as stored in `matches`.
// City/regional derbies plus one historic national rivalry per league; pairs are unordered.
const DERBIES = {
  'Serie A': [
    ['inter', 'milan'], ['roma', 'lazio'], ['juventus', 'torino'], ['genoa', 'understat_team_102'],
    ['juventus', 'inter'], ['napoli', 'understat_team_264'], ['fiorentina', 'empoli'], ['fiorentina', 'pisa'],
    ['fiorentina', 'bologna'], ['atalanta', 'cremonese'], ['como', 'inter'], ['como', 'milan'],
  ],
  'Premier League': [
    ['arsenal', 'tottenham'], ['arsenal', 'chelsea'], ['chelsea', 'tottenham'], ['liverpool', 'everton'],
    ['man_city', 'understat_team_89'], ['liverpool', 'understat_team_89'], ['newcastle', 'sunderland'],
    ['aston_villa', 'understat_team_229'], ['crystal_palace', 'brighton'], ['west_ham', 'tottenham'],
    ['west_ham', 'chelsea'], ['west_ham', 'arsenal'], ['fulham', 'chelsea'], ['brentford', 'fulham'],
    ['leeds', 'understat_team_89'], ['understat_team_249', 'leicester'], ['southampton', 'bournemouth'],
  ],
  'La Liga': [
    ['real_madrid', 'atletico_madrid'], ['real_madrid', 'barcelona'], ['barcelona', 'espanyol'],
    ['sevilla', 'real_betis'], ['athletic_club', 'real_sociedad'], ['valencia', 'levante'], ['valencia', 'villarreal'],
    ['real_madrid', 'getafe'], ['real_madrid', 'rayo_vallecano'], ['real_madrid', 'leganes'],
    ['atletico_madrid', 'getafe'], ['atletico_madrid', 'rayo_vallecano'], ['atletico_madrid', 'leganes'],
    ['getafe', 'leganes'], ['getafe', 'rayo_vallecano'], ['rayo_vallecano', 'leganes'],
    ['celta_vigo', 'understat_team_139'], ['barcelona', 'girona'], ['espanyol', 'girona'],
  ],
  Bundesliga: [
    ['dortmund', 'understat_team_124'], ['dortmund', 'understat_team_117'], ['mgladbach', 'understat_team_134'],
    ['understat_team_134', 'leverkusen'], ['hamburger_sv', 'werder_bremen'], ['hamburger_sv', 'st_pauli'],
    ['understat_team_122', 'union_berlin'], ['frankfurt', 'mainz'], ['vfb_stuttgart', 'freiburg'],
    ['vfb_stuttgart', 'hoffenheim'], ['bochum', 'dortmund'], ['bochum', 'understat_team_124'],
    ['understat_team_117', 'augsburg'],
  ],
  'Ligue 1': [
    ['psg', 'marseille'], ['lyon', 'saintetienne'], ['nice', 'monaco'], ['lens', 'lille'], ['psg', 'paris_fc'],
    ['rennes', 'nantes'], ['rennes', 'brest'], ['rennes', 'lorient'], ['brest', 'lorient'], ['metz', 'strasbourg'],
    ['marseille', 'lyon'], ['marseille', 'nice'],
  ],
};

// H3 stakes, fixed in advance: only when the team has <= 8 league games left; a title stake when the
// team is within 6 points of the leader (or, as leader, within 6 of second place); a relegation stake
// when a safe team is within 6 points of the first relegation slot, or a team in the bottom three is
// within 6 points of safety. Three relegation slots (direct + play-off) in every league.
const STAKES_LAST_GAMES = 8;
const STAKES_GAP = 6;
const RELEGATION_SLOTS = 3;

const bookingPoints = (m) => m.homeYellowCards + m.awayYellowCards + 2 * (m.homeRedCards + m.awayRedCards);
const hasCards = (m) => [m.homeYellowCards, m.awayYellowCards, m.homeRedCards, m.awayRedCards]
  .every((v) => Number.isSafeInteger(v) && v >= 0);

function isDerby(competition, home, away) {
  return (DERBIES[competition] ?? []).some(([a, b]) => (a === home && b === away) || (a === away && b === home));
}

function noVigGap(odds) {
  const o = odds?.opening;
  const prices = [o?.homeWin, o?.draw, o?.awayWin].map(Number);
  if (!prices.every((p) => Number.isFinite(p) && p > 1)) return null;
  const inv = prices.map((p) => 1 / p);
  const s = inv[0] + inv[1] + inv[2];
  return Math.abs(inv[0] / s - inv[2] / s);
}

// Builds per-match as-of features for one competition. `matches` sorted by date.
function buildCompetitionFeatures(competition, matches) {
  const nTeamsBySeason = new Map();
  for (const m of matches) {
    const set = nTeamsBySeason.get(m.season) ?? new Set();
    set.add(m.homeTeamId); set.add(m.awayTeamId); nTeamsBySeason.set(m.season, set);
  }
  const out = new Map();
  // Incremental accumulators, advanced as the target date moves forward.
  const league = { bp: 0, n: 0, homeBp: 0, awayBp: 0 };
  const referee = new Map(); // name -> { bp, n }
  const team = new Map(); // id -> { all, nAll, home, nHome, away, nAway }
  const table = new Map(); // season -> Map(team -> { pts, played })
  const teamRec = (id) => { if (!team.has(id)) team.set(id, { all: 0, nAll: 0, home: 0, nHome: 0, away: 0, nAway: 0 }); return team.get(id); };
  const seasonTable = (s) => { if (!table.has(s)) table.set(s, new Map()); return table.get(s); };
  const row = (t, id) => { if (!t.has(id)) t.set(id, { pts: 0, played: 0 }); return t.get(id); };

  const absorb = (m) => {
    const t = seasonTable(m.season);
    const h = row(t, m.homeTeamId), a = row(t, m.awayTeamId);
    h.played += 1; a.played += 1;
    if (m.homeGoals > m.awayGoals) h.pts += 3; else if (m.homeGoals < m.awayGoals) a.pts += 3; else { h.pts += 1; a.pts += 1; }
    if (!hasCards(m)) return;
    const hb = m.homeYellowCards + 2 * m.homeRedCards, ab = m.awayYellowCards + 2 * m.awayRedCards;
    league.bp += hb + ab; league.n += 1; league.homeBp += hb; league.awayBp += ab;
    const ref = String(m.referee ?? '').trim();
    if (ref) { const r = referee.get(ref) ?? { bp: 0, n: 0 }; r.bp += hb + ab; r.n += 1; referee.set(ref, r); }
    const H = teamRec(m.homeTeamId), A = teamRec(m.awayTeamId);
    H.all += hb; H.nAll += 1; H.home += hb; H.nHome += 1;
    A.all += ab; A.nAll += 1; A.away += ab; A.nAway += 1;
  };

  const stakes = (m) => {
    const t = seasonTable(m.season);
    const nTeams = nTeamsBySeason.get(m.season).size;
    const totalGames = 2 * (nTeams - 1);
    const ranking = [...nTeamsBySeason.get(m.season)].map((id) => ({ id, ...(t.get(id) ?? { pts: 0, played: 0 }) }))
      .sort((x, y) => y.pts - x.pts || x.id.localeCompare(y.id));
    const rankOf = (id) => ranking.findIndex((r) => r.id === id) + 1;
    const ptsAt = (rank) => ranking[rank - 1].pts;
    const hasStake = (id) => {
      const rec = t.get(id) ?? { pts: 0, played: 0 };
      if (totalGames - rec.played > STAKES_LAST_GAMES) return false;
      const rank = rankOf(id);
      const title = rank === 1 ? rec.pts - ptsAt(2) <= STAKES_GAP : ptsAt(1) - rec.pts <= STAKES_GAP;
      const firstRelegated = nTeams - RELEGATION_SLOTS + 1;
      const relegation = rank < firstRelegated
        ? rec.pts - ptsAt(firstRelegated) <= STAKES_GAP
        : ptsAt(firstRelegated - 1) - rec.pts <= STAKES_GAP;
      return title || relegation;
    };
    return (hasStake(m.homeTeamId) ? 1 : 0) + (hasStake(m.awayTeamId) ? 1 : 0);
  };

  let cursor = 0;
  const seen = new Set();
  for (const m of matches) {
    const cutoff = m.date.getTime();
    while (cursor < matches.length && matches[cursor].date.getTime() + RESULT_DELAY_MS <= cutoff) {
      const p = matches[cursor++];
      if (!seen.has(p.matchId)) { seen.add(p.matchId); absorb(p); }
    }
    const ref = String(m.referee ?? '').trim();
    const r = ref ? referee.get(ref) : undefined;
    const H = team.get(m.homeTeamId), A = team.get(m.awayTeamId);
    out.set(m.matchId, {
      leagueBpMean: league.n ? league.bp / league.n : null,
      leagueHomeRatio: league.n ? (league.homeBp / league.n) / (league.bp / league.n / 2) : null,
      leagueAwayRatio: league.n ? (league.awayBp / league.n) / (league.bp / league.n / 2) : null,
      refereeKnown: Boolean(ref),
      refereeN: r?.n ?? 0,
      refereeBpMean: r?.n ? r.bp / r.n : null,
      homeTeam: H ? { mean: H.nAll ? H.all / H.nAll : null, venueMean: H.nHome ? H.home / H.nHome : null, venueN: H.nHome } : null,
      awayTeam: A ? { mean: A.nAll ? A.all / A.nAll : null, venueMean: A.nAway ? A.away / A.nAway : null, venueN: A.nAway } : null,
      oddsGap: noVigGap(m.fdOdds),
      derby: isDerby(competition, m.homeTeamId, m.awayTeamId) ? 1 : 0,
      stakes: stakes(m),
    });
  }
  return out;
}

module.exports = { DERBIES, STAKES_LAST_GAMES, STAKES_GAP, RELEGATION_SLOTS, bookingPoints, hasCards, isDerby, buildCompetitionFeatures };
