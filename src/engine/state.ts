// The engine's learned state: model weights, calibration, per-vendor track
// record and per-source reliability. Outcome feedback mutates only this.
import type { FeatureName } from "../domain/types.js";
import { FEATURE_NAMES } from "../domain/types.js";

export interface ModelState {
  name: string;
  version: number;
  weights: Record<FeatureName, number>;
  bias: number;
  /** Standardisation fitted on the training set. */
  mean: Record<FeatureName, number>;
  std: Record<FeatureName, number>;
  trainedAt: string;
  trainMs: number;
  trainN: number;
  trainEpochs: number;
}

export interface BetaCount {
  alpha: number;
  beta: number;
  /** For decayed counts: the date the counts were last brought up to date. */
  lastAt?: string;
}

/** Vendor outcome evidence halves in weight every 60 days, so drift shows quickly. */
export const VENDOR_HALF_LIFE_DAYS = 60;

export function decayed(c: BetaCount | undefined, asOf: string): BetaCount {
  if (!c) return { alpha: 0, beta: 0, lastAt: asOf };
  if (!c.lastAt) return { ...c, lastAt: asOf };
  const days = Math.max(0, (Date.parse(asOf) - Date.parse(c.lastAt)) / 86_400_000);
  const f = 0.5 ** (days / VENDOR_HALF_LIFE_DAYS);
  return { alpha: c.alpha * f, beta: c.beta * f, lastAt: c.lastAt > asOf ? c.lastAt : asOf };
}

/** Add one outcome observed on `date` to decayed counts. */
export function addOutcome(c: BetaCount | undefined, date: string, bad: boolean): BetaCount {
  const d = decayed(c, date);
  return { alpha: d.alpha + (bad ? 1 : 0), beta: d.beta + (bad ? 0 : 1), lastAt: d.lastAt };
}

export interface LearnerState {
  schema: "trustchain.state/v1";
  model: ModelState;
  /** Online Platt adjustment on the model's log-odds: p = sigmoid(a*z + b). */
  platt: { a: number; b: number };
  /** Ten risk bands; each counts observed bad (alpha) vs good (beta) outcomes. */
  bands: BetaCount[];
  /** Per-vendor bad (alpha) vs good (beta) outcome counts from known outcomes. */
  vendors: Record<string, BetaCount>;
  /** Per evidence source+extractor: agreed-with-outcome (alpha) vs disagreed (beta). */
  sources: Record<string, BetaCount>;
  /** Base bad-outcome rate the vendor posterior shrinks toward. */
  priorBadRate: number;
  outcomesSeen: number;
}

export const VENDOR_PRIOR_STRENGTH = 6;

export function emptyWeights(): Record<FeatureName, number> {
  return Object.fromEntries(FEATURE_NAMES.map((f) => [f, 0])) as Record<FeatureName, number>;
}

export function vendorPosteriorBad(state: LearnerState, vendorId: string, asOf: string): { mean: number; n: number } {
  const c = decayed(state.vendors[vendorId], asOf);
  const a = c.alpha + state.priorBadRate * VENDOR_PRIOR_STRENGTH;
  const b = c.beta + (1 - state.priorBadRate) * VENDOR_PRIOR_STRENGTH;
  return { mean: a / (a + b), n: c.alpha + c.beta };
}

export function sourceReliability(state: LearnerState, key: string): number {
  const c = state.sources[key] ?? { alpha: 8, beta: 2 };
  return c.alpha / (c.alpha + c.beta);
}

export function bandIndex(risk: number): number {
  return Math.min(9, Math.max(0, Math.floor(risk * 10)));
}

export function cloneState(s: LearnerState): LearnerState {
  return JSON.parse(JSON.stringify(s)) as LearnerState;
}
