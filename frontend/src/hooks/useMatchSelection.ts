import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { getRecentMatches, getTeams, getUpcomingMatches } from '../utils/api';
import {
  currentSeason,
  dateToDayKey,
  formatDayLabel,
} from '../components/predictions/predictionWorkbenchUtils';
import { parseMatchDateValue } from '../utils/dateTime';

export type MatchMode = 'upcoming' | 'recent';

export function useMatchSelection() {
  const listRequest = useRef(0);
  const [teams, setTeams] = useState<any[]>([]);
  const location = useLocation();
  const navigate = useNavigate();
  const params = useMemo(() => new URLSearchParams(location.search), [location.search]);
  const competition = params.get('competition') ?? '';
  const season = params.get('season') ?? currentSeason();
  const matchMode: MatchMode = params.get('mode') === 'recent' ? 'recent' : 'upcoming';
  const routeMatchId = params.get('match');
  const routeDay = params.get('day');
  const detailView = params.get('detail') === 'bets' ? 'bets' : 'sporting';
  const patchUrl = useCallback((values: Record<string, string | null>, options: { replace?: boolean; state?: unknown } = {}) => {
    const next = new URLSearchParams(location.search);
    Object.entries(values).forEach(([name, value]) => value === null ? next.delete(name) : next.set(name, value));
    if (next.toString() === new URLSearchParams(location.search).toString()) return;
    navigate({ search: next.toString() }, { replace: options.replace, state: 'state' in options ? options.state : location.state });
  }, [location.search, location.state, navigate]);
  const setCompetition = (value: string) => patchUrl({ competition: value || null, day: null, match: null, detail: null }, { replace: true, state: null });
  const setSeason = (value: string) => patchUrl({ season: value, day: null, match: null, detail: null }, { replace: true, state: null });
  const setMatchMode = (value: MatchMode) => patchUrl({ mode: value, day: null, match: null, detail: null }, { state: null });
  const openMatch = (match: any) => {
    const keys = ['match_id', 'competition', 'date', 'home_team_id', 'away_team_id', 'home_team_name', 'away_team_name',
      ...['goals', 'xg', 'shots', 'shots_on_target', 'corners', 'fouls', 'yellow_cards', 'red_cards']
        .flatMap(stat => [`home_${stat}`, `away_${stat}`])];
    const predictionDetail = Object.fromEntries(keys.map(key => [key, match[key]]));
    patchUrl({ match: String(match.match_id), detail: null }, { state: { predictionDetail, fromPredictionList: true } });
  };
  const closeMatch = () => {
    if (location.state?.fromPredictionList === true && location.state?.predictionDetail?.match_id != null
      && String(location.state.predictionDetail.match_id) === routeMatchId) navigate(-1);
    else patchUrl({ match: null, detail: null }, { replace: true, state: null });
  };
  const [upcomingLoading, setUpcomingLoading] = useState(false);
  const [upcomingFilterKey, setUpcomingFilterKey] = useState<string | null>(null);
  const [recentFilterKey, setRecentFilterKey] = useState<string | null>(null);
  const filterKey = JSON.stringify([competition, season]);
  const visibleListLoaded = (matchMode === 'recent' ? recentFilterKey : upcomingFilterKey) === filterKey;
  const [upcoming, setUpcoming] = useState<any[]>([]);
  const [recentMatches, setRecentMatches] = useState<any[]>([]);
  const [activeMatchId, setActiveMatchId] = useState<string | null>(null);
  const [tab, setTab] = useState('1x2');
  const [autoSyncMsg, setAutoSyncMsg] = useState('');
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const updateClock = () => setNow(Date.now());
    const timer = window.setInterval(updateClock, 30_000);
    window.addEventListener('focus', updateClock);
    document.addEventListener('visibilitychange', updateClock);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', updateClock);
      document.removeEventListener('visibilitychange', updateClock);
    };
  }, []);

  const loadTeams = useCallback(async () => {
    try {
      const response = await getTeams();
      setTeams(response.data ?? []);
    } catch {
      setTeams([]);
    }
  }, []);

  const loadUpcoming = useCallback(async (force = false) => {
    const requestId = ++listRequest.current;
    setUpcomingLoading(true);
    try {
      const response = await getUpcomingMatches({
        competition: competition || undefined,
        season: season || undefined,
        limit: 160,
        includeStartedWithoutResult: false,
      }, ...(force ? [{ force: true }] : []));
      if (requestId === listRequest.current) {
        setNow(Date.now());
        setUpcoming(response.data ?? []);
        setUpcomingFilterKey(filterKey);
      }
    } catch {
      if (requestId === listRequest.current) { setUpcoming([]); setUpcomingFilterKey(filterKey); setAutoSyncMsg("Impossibile aggiornare il calendario. Riprova."); }
    } finally {
      if (requestId === listRequest.current) setUpcomingLoading(false);
    }
  }, [competition, season, filterKey]);

  const loadRecent = useCallback(async (force = false) => {
    const requestId = ++listRequest.current;
    setUpcomingLoading(true);
    try {
      const response = await getRecentMatches({
        competition: competition || undefined,
        season: season || undefined,
        limit: 160,
      }, ...(force ? [{ force: true }] : []));
      if (requestId === listRequest.current) { setRecentMatches(response.data ?? []); setRecentFilterKey(filterKey); }
    } catch {
      if (requestId === listRequest.current) { setRecentMatches([]); setRecentFilterKey(filterKey); setAutoSyncMsg("Impossibile aggiornare il calendario. Riprova."); }
    } finally {
      if (requestId === listRequest.current) setUpcomingLoading(false);
    }
  }, [competition, season, filterKey]);

  const refreshVisibleMatches = useCallback(async (force = false) => {
    if (matchMode === 'recent') {
      await loadRecent(force);
      return;
    }
    await loadUpcoming(force);
  }, [loadRecent, loadUpcoming, matchMode]);

  useEffect(() => {
    void loadTeams();
  }, [loadTeams]);

  useEffect(() => {
    void refreshVisibleMatches();
  }, [refreshVisibleMatches]);

  const comps = useMemo(
    () => Array.from(new Set(['Serie A', ...teams.map((team: any) => team.competition).filter(Boolean)])),
    [teams]
  );

  const visibleMatches = useMemo(() => !visibleListLoaded ? [] : matchMode === 'recent'
    ? recentMatches.filter(match => match.home_goals != null && match.away_goals != null)
    : upcoming.filter(match => {
      const kickoff = parseMatchDateValue(match.date)?.getTime();
      return match.home_goals == null && match.away_goals == null
        && kickoff !== undefined && kickoff > now;
    }), [matchMode, recentMatches, upcoming, now, visibleListLoaded]);

  const groupedMatches = useMemo(() => {
    const grouped = new Map<string, Array<any & { __ts: number }>>();
    for (const match of visibleMatches) {
      const key = dateToDayKey(match.date);
      const bucket = grouped.get(key) ?? [];
      const parsedDate = parseMatchDateValue(match.date);
      const timestamp = parsedDate?.getTime() ?? Number.NaN;
      bucket.push({
        ...match,
        __ts: Number.isFinite(timestamp) ? timestamp : 0,
      });
      grouped.set(key, bucket);
    }

    return Array.from(grouped.entries())
      .sort(([a], [b]) => {
        if (a === 'unknown') return 1;
        if (b === 'unknown') return -1;
        return matchMode === 'recent' ? b.localeCompare(a) : a.localeCompare(b);
      })
      .map(([key, matches]) => ({
        key,
        label: formatDayLabel(key),
        matches: [...matches].sort((left: any, right: any) =>
          matchMode === 'recent'
            ? right.__ts - left.__ts
            : left.__ts - right.__ts
        ).map(({ __ts, ...match }) => match),
      }));
  }, [visibleMatches, matchMode]);

  const savedMatch = location.state?.predictionDetail;
  const activeMatchRow = useMemo(() => {
    if (!routeMatchId) return null;
    const find = (rows: any[]) => rows.find(match => String(match.match_id ?? '') === routeMatchId);
    // Keep an open fixture visible across kickoff, list filters and list refreshes.
    return find(recentMatches) ?? find(upcoming)
      ?? (String(savedMatch?.match_id ?? '') === routeMatchId ? savedMatch : null);
  }, [routeMatchId, recentMatches, upcoming, savedMatch]);

  return {
    teams,
    routeMatchId,
    routeDay,
    detailView,
    openMatch,
    closeMatch,
    patchUrl,
    visibleListLoaded,
    competition,
    season,
    matchMode,
    upcomingLoading,
    upcoming,
    recentMatches,
    activeMatchId,
    tab,
    autoSyncMsg,
    comps,
    visibleMatches,
    groupedMatches,
    activeMatchRow,
    setCompetition,
    setSeason,
    setMatchMode,
    setActiveMatchId,
    setTab,
    setAutoSyncMsg,
    loadTeams,
    loadUpcoming,
    loadRecent,
    refreshVisibleMatches,
  };
}
