import { useCallback, useEffect, useRef, useState } from 'react';
import { getSportingPrediction } from '../utils/api';
import { getErrorMessage } from '../utils/errorUtils';

interface ForecastState {
  matchId: string;
  prediction: any;
  error: string | null;
  loading: boolean;
}

// Reads share the API's bounded cache. A late reply cannot replace another match.
export function useSportingForecast(matchId: string) {
  const request = useRef(0);
  const [state, setState] = useState<ForecastState>({ matchId: '', prediction: null, error: null, loading: false });
  const load = useCallback(async (force = false) => {
    if (!matchId) return;
    const generation = ++request.current;
    setState(previous => ({
      matchId, prediction: previous.matchId === matchId ? previous.prediction : null, error: null, loading: true,
    }));
    try {
      const result = await getSportingPrediction(matchId, { force });
      if (request.current !== generation) return;
      if (!result?.data || String(result.data.matchId) !== matchId) throw new Error('Analisi sportiva non disponibile.');
      setState({ matchId, prediction: result.data, error: null, loading: false });
    } catch (error) {
      if (request.current !== generation) return;
      const message = getErrorMessage(error);
      setState(previous => ({ ...previous, loading: false, error: /timeout|network|fetch failed/i.test(message)
        ? 'Il servizio dati non ha risposto in tempo. Riprova.' : message }));
    }
  }, [matchId]);

  useEffect(() => {
    void load();
    return () => { request.current += 1; };
  }, [load]);
  const retry = useCallback(() => { void load(true); }, [load]);
  return state.matchId === matchId ? { ...state, retry }
    : { prediction: null, error: null, loading: Boolean(matchId), retry };
}
