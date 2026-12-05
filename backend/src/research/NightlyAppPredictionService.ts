import { AsyncLocalStorage } from 'node:async_hooks';
import { PredictionService } from '../services/PredictionService';

export type RecommendationTuningScope = Map<string | undefined, ReturnType<PredictionService['getAdaptiveTuningProfile']>>;

/** Keep one adaptive profile for the aggregate and per-bookmaker passes of a fixture.
 * The canonical predictor, calibration checks, probability rules and identity stay unchanged. */
export class NightlyAppPredictionService extends PredictionService {
  private readonly tuning = new AsyncLocalStorage<RecommendationTuningScope>();

  predictWithTuningScope(scope: RecommendationTuningScope, ...args: Parameters<PredictionService['predict']>) {
    return this.tuning.run(scope, () => this.predict(...args));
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
