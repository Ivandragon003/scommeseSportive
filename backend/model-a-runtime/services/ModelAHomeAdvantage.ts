import { createHash } from 'node:crypto';
import allowlist from './legacy-effective-allowlist.json';

const field = 'modelAParameterContract';
const schema = 'model-a-home-advantage-dual-read-v1';
const rawProducer = 'PredictionService.fitModelForCompetition.raw-v1';
const allowlistPin = 'b1d40792ea4a2e02836959489a7dcb474e9ff4bf30b4b74ff87a80a491c2c6fd';
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
function ordered(value: any): any {
  if (Array.isArray(value)) return value.map(ordered);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, ordered(value[key])]));
  return value;
}
const hash = (value: any) => sha256(JSON.stringify(ordered(value)));
const clamp = (ha: number) => Math.max(-.8, Math.min(1.2, ha));
const scaleValid = (scale: number) => Number.isFinite(scale) && scale >= .1 && scale <= 1;
const invalid = (): never => { throw Object.assign(new Error('Invalid model A parameter contract'), { code: 'MODEL_A_PARAMETER_CONTRACT_INVALID' }); };
if (hash(allowlist) !== allowlistPin) invalid();

export interface ModelAParameterUse {
  producerId: string;
  parameterRecordSha256: string;
  homeAdvantageEncoding: 'raw' | 'effective';
  rawOrStored: number;
  effectiveLoaded: number;
  appliedScale: number;
}

/** Legacy readers still consume the original effective top-level HA. A's raw value is bound to the entire payload. */
export function encodeFit(params: Record<string, any>, raw: number, scale: number): Record<string, any> {
  if (Object.prototype.hasOwnProperty.call(params, field) || !Number.isFinite(raw) || !scaleValid(scale)
    || params.homeAdvantage !== clamp(raw * scale)) invalid();
  const descriptor = { schema, producerId: rawProducer, homeAdvantageEncoding: 'raw', rawHomeAdvantage: raw, scaleAtFit: scale };
  return { ...params, [field]: { ...descriptor, parametersSha256: hash([params, descriptor]) } };
}

export function readHomeAdvantage(record: any, scale: number, targetHash = sha256((process.env.TURSO_DATABASE_URL ?? '').trim())): ModelAParameterUse | null {
  if (!scaleValid(scale)) invalid();
  const known = targetHash === allowlist.targetSha256 && allowlist.entries.find(row => row.id === record.id);
  const params = record.params;
  if (known) {
    const identity = { id: record.id, competition: record.competition, season: record.season,
      fittedAt: record.fitted_at, trainedAt: record.trained_at ?? null, trainingIdsSha256: hash(record.trainingMatchIds ?? null) };
    if (!params || hash(identity) !== known.attestation.recordIdentitySha256 || hash(params) !== known.attestation.parametersSha256
      || typeof record.params_json !== 'string' || sha256(record.params_json) !== known.exactBlobSha256) invalid();
    return { producerId: known.attestation.evidence.producerId, parameterRecordSha256: known.exactBlobSha256,
      homeAdvantageEncoding: 'effective', rawOrStored: params.homeAdvantage, effectiveLoaded: params.homeAdvantage, appliedScale: 1 };
  }
  if (!params || !Object.prototype.hasOwnProperty.call(params, field)) return null;
  const { [field]: contract, ...legacy } = params;
  if (!contract || typeof contract !== 'object') invalid();
  const { parametersSha256, ...descriptor } = contract;
  if (descriptor.schema !== schema || descriptor.producerId !== rawProducer || descriptor.homeAdvantageEncoding !== 'raw'
    || !Number.isFinite(descriptor.rawHomeAdvantage) || !scaleValid(descriptor.scaleAtFit)
    || clamp(descriptor.rawHomeAdvantage * descriptor.scaleAtFit) !== legacy.homeAdvantage
    || parametersSha256 !== hash([legacy, descriptor])) invalid();
  return { producerId: rawProducer, parameterRecordSha256: sha256(record.params_json ?? JSON.stringify(params)),
    homeAdvantageEncoding: 'raw', rawOrStored: descriptor.rawHomeAdvantage,
    effectiveLoaded: clamp(descriptor.rawHomeAdvantage * scale), appliedScale: scale };
}
