import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { replayPlayedMatchPrediction } from '../utils/api';
import { getErrorMessage } from '../utils/errorUtils';
import { buildBetKey } from '../components/predictions/predictionWorkbenchUtils';
import { useOddsForMatch } from './useOddsForMatch';
import type { AdviceMatch } from './useMatchModelAdvice';
import type { MatchMode } from './useMatchSelection';

type OddsTone = 'info' | 'success' | 'warning' | 'danger';

interface AnalysisCacheEntry {
  pred: any;
  odds: Record<string, string>;
  bookmakerBySelection: Record<string, string>;
  analysisBookmakers: string[];
  marketsRequested: string[];
  oddsMsg: string;
  oddsTone: OddsTone;
  cachedAt: number;
}

interface UsePredictionAnalysisParams {
  beforeAnalyze?: (match: AdviceMatch) => Promise<void>;
  cancelAdvice?: () => void;
  budget: any;
  competition: string;
  matchMode: MatchMode;
  teams: any[];
  setActiveMatchId: (value: string | null) => void;
  setTab: (value: string) => void;
}

export function usePredictionAnalysis({
  beforeAnalyze,
  cancelAdvice,
  budget,
  competition,
  matchMode,
  teams,
  setActiveMatchId,
  setTab,
}: UsePredictionAnalysisParams) {
  const [pred, setPred] = useState<any>(null);
  // Display-only result; quote refreshes still clear the actionable prediction.
  const [sportingPred, setSportingPred] = useState<any>(null);
  const [analysisError, setAnalysisError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMatchId, setLoadingMatchId] = useState<string | null>(null);
  const [odds, setOdds] = useState<Record<string, string>>({});
  const [bookmakerBySelection, setBookmakerBySelection] = useState<Record<string, string>>({});
  const [analysisBookmakers, setAnalysisBookmakers] = useState<string[]>([]);
  const [marketsRequested, setMarketsRequested] = useState<string[]>([]);
  const [oddsMsg, setOddsMsg] = useState('');
  const [oddsTone, setOddsTone] = useState<OddsTone>('info');
  const [analysisCacheKey, setAnalysisCacheKey] = useState<string | null>(null);
  const [stakes, setStakes] = useState<Record<string, string>>({});

  const analyzeReqRef = useRef(0);
  const controllerRef = useRef<AbortController | null>(null);
  useEffect(() => () => { controllerRef.current?.abort(); }, []);
  const analysisCacheRef = useRef<Map<string, AnalysisCacheEntry>>(new Map());
  const inFlightAnalysisRef = useRef<{ cacheKey: string; requestId: number } | null>(null);
  const { fetchPredictionWithOdds } = useOddsForMatch();

  const applyOdds = useCallback((incoming: Record<string, number>) => {
    const nextOdds: Record<string, string> = {};
    for (const [key, value] of Object.entries(incoming)) {
      if (Number.isFinite(value) && value > 1) {
        nextOdds[key] = value.toFixed(2);
      }
    }
    setOdds(nextOdds);
  }, []);

  const recalculateStakes = useCallback((prediction: any, resolvedMatchId: string) => {
    const nextStakes: Record<string, string> = {};
    for (const opportunity of prediction?.valueOpportunities ?? []) {
      if (budget?.stake_base_budget ?? budget?.available_budget) {
        const key = buildBetKey(
          String(prediction?.matchId ?? resolvedMatchId),
          String(opportunity.selection),
          String(opportunity.marketName)
        );
        nextStakes[key] = ((opportunity.suggestedStakePercent / 100) * (budget.stake_base_budget ?? budget.available_budget)).toFixed(2);
      }
    }
    setStakes(nextStakes);
  }, [budget?.available_budget, budget?.stake_base_budget]);

  const clearAnalysisState = useCallback(() => {
    analyzeReqRef.current += 1;
    controllerRef.current?.abort();
    cancelAdvice?.();
    inFlightAnalysisRef.current = null;
    setPred(null);
    setSportingPred(null);
    setAnalysisError(null);
    setActiveMatchId(null);
    setLoading(false);
    setLoadingMatchId(null);
    setAnalysisCacheKey(null);
    setOdds({});
    setBookmakerBySelection({});
    setAnalysisBookmakers([]);
    setOddsMsg('');
    setMarketsRequested([]);
    setStakes({});
  }, [setActiveMatchId, cancelAdvice]);

  const clearAnalysisCache = useCallback(() => {
    analysisCacheRef.current.clear();
  }, []);

  const handleAnalyze = useCallback(async (match: any, options?: { replay?: boolean }) => {
    const homeId = String(match.home_team_id ?? '');
    const awayId = String(match.away_team_id ?? '');
    const matchCompetition = String(match.competition ?? competition);
    const rawMatchId = String(match.match_id ?? '');
    const isPlayedMatch = match.home_goals != null && match.away_goals != null;

    if (!homeId || !awayId) { setAnalysisError('Dati delle squadre non disponibili. Aggiorna il calendario.'); return; }
    setAnalysisError(null);

    const resolvedMatchId = rawMatchId || `match_${homeId}_${awayId}_${String(match.date ?? '')}`;
    const cacheKey = `${matchMode}|${resolvedMatchId}|${homeId}|${awayId}|${matchCompetition}|${options?.replay ? "replay" : "advice"}`;
    const cached = analysisCacheRef.current.get(cacheKey);
    const now = Date.now();

    if (cached && now - cached.cachedAt < 120000) {
      controllerRef.current?.abort();
      analyzeReqRef.current += 1;
      inFlightAnalysisRef.current = null;
      setLoading(false);
      setLoadingMatchId(null);
      void beforeAnalyze?.({ matchId: resolvedMatchId, kickoffAt: match.date, finished: isPlayedMatch });
      setAnalysisCacheKey(cacheKey);
      setActiveMatchId(resolvedMatchId);
      setPred(cached.pred);
      setSportingPred(cached.pred);
      setOdds(cached.odds);
      setBookmakerBySelection(cached.bookmakerBySelection);
      setAnalysisBookmakers(cached.analysisBookmakers);
      setMarketsRequested(cached.marketsRequested);
      setOddsMsg(cached.oddsMsg);
      setOddsTone(cached.oddsTone);
      recalculateStakes(cached.pred, resolvedMatchId);
      setTab(isPlayedMatch ? 'strategy' : 'odds');
      return;
    }
    // Updating the URL also wakes the history-restoration effect. Coalesce that
    // second request while the explicit click is already analysing this match.
    if (inFlightAnalysisRef.current?.cacheKey === cacheKey) return;

    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    const requestId = ++analyzeReqRef.current;
    inFlightAnalysisRef.current = { cacheKey, requestId };
    setAnalysisCacheKey(cacheKey);
    setActiveMatchId(resolvedMatchId);
    setLoadingMatchId(rawMatchId || resolvedMatchId);
    setOdds({});
    setBookmakerBySelection({});
    setAnalysisBookmakers([]);
    setOddsMsg('');
    setMarketsRequested([]);

    setTab('1x2');
    setPred(null);
    setSportingPred((previous: any) => String(previous?.matchId ?? '') === resolvedMatchId ? previous : null);
    setLoading(true);

    try {
      // Sporting A does not wait for the independent, cache-only C preview.
      const advice = beforeAnalyze?.({ matchId: resolvedMatchId, kickoffAt: match.date, finished: isPlayedMatch });
      void advice?.catch(() => undefined);
      if (requestId !== analyzeReqRef.current || controller.signal.aborted) return;
      const started = Number.isFinite(Date.parse(String(match.date ?? ''))) && Date.parse(String(match.date)) <= Date.now();
      if ((isPlayedMatch && !options?.replay) || (!isPlayedMatch && started)) {
        setOddsMsg(isPlayedMatch ? 'Consulta i consigli pre-partita archiviati.' : 'Risultato in attesa di aggiornamento.');
        return;
      }
      if (isPlayedMatch) {
        setOddsMsg('Ricalcolo consiglio sulla partita gia giocata...');
        setOddsTone('info');

        const replayResponse = await replayPlayedMatchPrediction(rawMatchId, { signal: controller.signal });
        if (requestId !== analyzeReqRef.current) return;

        const replayData = replayResponse.data ?? null;
        if (!replayData) {
          throw new Error('Replay non disponibile.');
        }

        const replayOdds = replayData.replayOddsUsed ?? replayData.replayEstimatedOdds ?? {};
        const requestedMarkets = Array.isArray(replayData.marketsRequested)
          ? replayData.marketsRequested
          : ['model_estimated_replay'];
        const appliedOdds = Object.entries(replayOdds).reduce((acc, [key, value]) => {
          const nextValue = Number(value);
          if (Number.isFinite(nextValue) && nextValue > 1) {
            acc[key] = nextValue.toFixed(2);
          }
          return acc;
        }, {} as Record<string, string>);

        const replayPrediction = {
          ...replayData,
          oddsSource: replayData.oddsReplaySource ?? 'historical_bookmaker_snapshot',
        };

        setPred(replayPrediction);
        setSportingPred(replayPrediction);
        applyOdds(replayOdds);
        setMarketsRequested(requestedMarkets);
        setOddsMsg(replayData.analysisDisclaimer ?? 'Replay statistico su partita gia giocata.');
        setOddsTone('warning');
        setTab('strategy');
        recalculateStakes(replayPrediction, resolvedMatchId);

        analysisCacheRef.current.set(cacheKey, {
          pred: replayPrediction,
          odds: appliedOdds,
          bookmakerBySelection: {},
          analysisBookmakers: [],
          marketsRequested: requestedMarkets,
          oddsMsg: replayData.analysisDisclaimer ?? 'Replay statistico su partita gia giocata.',
          oddsTone: 'warning',
          cachedAt: Date.now(),
        });

        return;
      }

      setOddsMsg('Calcolo A in corso. La prima analisi può richiedere qualche minuto.');
      setOddsTone('info');

      const result = await fetchPredictionWithOdds({
        competition: matchCompetition,
        homeId,
        awayId,
        match,
        resolvedMatchId,
        teams,
        signal: controller.signal,
        onBasePrediction: (basePrediction) => {
          if (requestId !== analyzeReqRef.current) return;
          setPred(basePrediction);
          setSportingPred(basePrediction);
        },
      });
      if (requestId !== analyzeReqRef.current) return;

      setPred(result.finalPred);
      if (result.finalPred) setSportingPred(result.finalPred);
      setOdds(result.appliedOdds);
      setBookmakerBySelection(result.bookmakerBySelection);
      setAnalysisBookmakers(result.analysisBookmakers);
      setMarketsRequested(result.marketsRequested);
      setOddsMsg(result.oddsMsg);
      setOddsTone(result.oddsTone);
      if (result.finalPred && Object.keys(result.appliedOdds).length > 0) {
        setTab('odds');
      }
      recalculateStakes(result.finalPred, resolvedMatchId);

      analysisCacheRef.current.set(cacheKey, {
        pred: result.finalPred,
        odds: result.appliedOdds,
        bookmakerBySelection: result.bookmakerBySelection,
        analysisBookmakers: result.analysisBookmakers,
        marketsRequested: result.marketsRequested,
        oddsMsg: result.oddsMsg,
        oddsTone: result.oddsTone,
        cachedAt: Date.now(),
      });
    } catch (error) {
      if (requestId !== analyzeReqRef.current) return;
      const message = getErrorMessage(error);
      setAnalysisError(/fetch failed|socket|network/i.test(message) ? 'Connessione al servizio dati interrotta. Riprova.' : message);
      setOddsMsg(message);
      setOddsTone('danger');
    } finally {
      if (inFlightAnalysisRef.current?.requestId === requestId) inFlightAnalysisRef.current = null;
      if (requestId === analyzeReqRef.current) {
        setLoading(false);
        setLoadingMatchId(null);
      }
    }
  }, [
    analysisCacheRef,
    beforeAnalyze,
    applyOdds,
    competition,
    fetchPredictionWithOdds,
    matchMode,
    recalculateStakes,
    setActiveMatchId,
    setTab,
    teams,
  ]);

  const parseOdds = useMemo(() => () => {
    const parsed: Record<string, number> = {};
    Object.entries(odds).forEach(([key, value]) => {
      const nextValue = parseFloat(value);
      if (!Number.isNaN(nextValue) && nextValue > 1) {
        parsed[key] = nextValue;
      }
    });
    return parsed;
  }, [odds]);

  const handleRefresh = useCallback((match: any | null) => {
    if (!analysisCacheKey || !match) return;
    analysisCacheRef.current.delete(analysisCacheKey);
    void handleAnalyze(match);
  }, [analysisCacheKey, handleAnalyze]);

  return {
    pred,
    sportingPred,
    loading,
    loadingMatchId,
    analysisError,
    odds,
    bookmakerBySelection,
    analysisBookmakers,
    marketsRequested,
    oddsMsg,
    oddsTone,
    analysisCacheKey,
    stakes,
    parseOdds,
    setOdds,
    setPred,
    setMarketsRequested,
    setOddsMsg,
    setOddsTone,
    setStakes,
    handleAnalyze,
    handleRefresh,
    clearAnalysisState,
    clearAnalysisCache,
  };
}
