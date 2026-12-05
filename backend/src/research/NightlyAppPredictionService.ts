import { AsyncLocalStorage } from 'node:async_hooks';
import { PredictionService } from '../services/PredictionService';
import type { NightlyACandidateBoard } from './NightlyAStageCapture';

export type RecommendationTuningScope = Map<string | undefined, ReturnType<PredictionService['getAdaptiveTuningProfile']>>;

/** Keep one adaptive profile for the aggregate and per-bookmaker passes of a fixture.
 * The canonical predictor, calibration checks, probability rules and identity stay unchanged. */
export class NightlyAppPredictionService extends PredictionService {
  private readonly tuning = new AsyncLocalStorage<RecommendationTuningScope>();
  private readonly boardObserver = new AsyncLocalStorage<(board: NightlyACandidateBoard) => void>();
  private boardTapInstalled = false;

  predictWithTuningScope(scope: RecommendationTuningScope, ...args: Parameters<PredictionService['predict']>) {
    return this.tuning.run(scope, () => this.predict(...args));
  }

  predictWithBoardObservation(scope: RecommendationTuningScope, observe: (board: NightlyACandidateBoard) => void,
    ...args: Parameters<PredictionService['predict']>) {
    if (!this.boardTapInstalled) {
      // The tap belongs to this single Nightly predictor instance. Keep the
      // immutable model implementation and the board's return value untouched.
      try {
        const engine = this['engine'];
        const buildBoard = engine.buildSingleMatchCandidateBoard.bind(engine);
        engine.buildSingleMatchCandidateBoard = (...boardArgs) => {
          const values = buildBoard(...boardArgs);
          try { this.boardObserver.getStore()?.({ groups: boardArgs[1], values }); }
          catch { /* Optional evidence must never veto inference. */ }
          return values;
        };
        this.boardTapInstalled = true;
      } catch { return this.predictWithTuningScope(scope, ...args); }
    }
    return this.boardObserver.run(observe, () => this.predictWithTuningScope(scope, ...args));
  }

  override getAdaptiveTuningProfile(competition?: string, forceRefresh = false) {
    const scope = this.tuning.getStore();
    if (!scope || forceRefresh) return super.getAdaptiveTuningProfile(competition, forceRefresh);
    let load = scope.get(competition);
    if (!load) {
      load = super.getAdaptiveTuningProfile(competition);
      scope.set(competition, load);
    }
    return load;
  }
}
