// The risk model: L2-regularised logistic regression on standardised
// features, written out by hand so every weight is inspectable and every
// prediction decomposes exactly into per-feature contributions (the basis of
// error attribution). Trains in well under a second on a laptop CPU.
import type { FeatureName } from "../domain/types.js";
import { FEATURE_NAMES } from "../domain/types.js";
import { sigmoid } from "../domain/util.js";
import { emptyWeights, type ModelState } from "./state.js";

export interface Row {
  x: Record<FeatureName, number>;
  y: 0 | 1;
}

export interface TrainOptions {
  epochs?: number;
  lr?: number;
  l2?: number;
}

export const MODEL_NAME = "trustchain-logreg";

export function train(rows: Row[], opts: TrainOptions = {}): ModelState {
  const epochs = opts.epochs ?? 600;
  const lr = opts.lr ?? 0.3;
  const l2 = opts.l2 ?? 0.002;
  const t0 = performance.now();
  const mean = emptyWeights();
  const std = emptyWeights();
  for (const f of FEATURE_NAMES) {
    const xs = rows.map((r) => r.x[f]);
    const m = xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);
    const v = xs.reduce((a, b) => a + (b - m) ** 2, 0) / Math.max(1, xs.length);
    mean[f] = m;
    std[f] = Math.sqrt(v) || 1;
  }
  const z = rows.map((r) => FEATURE_NAMES.map((f) => (r.x[f] - mean[f]) / std[f]));
  const w = new Array<number>(FEATURE_NAMES.length).fill(0);
  const base = rows.reduce((a, r) => a + r.y, 0) / Math.max(1, rows.length);
  let b = Math.log(Math.max(1e-6, base) / Math.max(1e-6, 1 - base));
  const n = Math.max(1, rows.length);
  for (let e = 0; e < epochs; e++) {
    const gw = new Array<number>(w.length).fill(0);
    let gb = 0;
    for (let i = 0; i < rows.length; i++) {
      const xi = z[i]!;
      let s = b;
      for (let j = 0; j < w.length; j++) s += w[j]! * xi[j]!;
      const err = sigmoid(s) - rows[i]!.y;
      for (let j = 0; j < w.length; j++) gw[j]! += err * xi[j]!;
      gb += err;
    }
    for (let j = 0; j < w.length; j++) w[j] = w[j]! - lr * (gw[j]! / n + l2 * w[j]!);
    b -= lr * (gb / n);
  }
  const weights = emptyWeights();
  FEATURE_NAMES.forEach((f, j) => (weights[f] = w[j]!));
  return {
    name: MODEL_NAME,
    version: 1,
    weights,
    bias: b,
    mean,
    std,
    trainedAt: new Date().toISOString(),
    trainMs: Math.round((performance.now() - t0) * 10) / 10,
    trainN: rows.length,
    trainEpochs: epochs,
  };
}

export interface Prediction {
  logit: number;
  risk: number;
  contributions: Record<FeatureName, number>;
}

export function predict(m: ModelState, x: Record<FeatureName, number>): Prediction {
  const contributions = emptyWeights();
  let logit = m.bias;
  for (const f of FEATURE_NAMES) {
    const c = m.weights[f] * ((x[f] - m.mean[f]) / m.std[f]);
    contributions[f] = c;
    logit += c;
  }
  return { logit, risk: sigmoid(logit), contributions };
}

/** One online SGD step from a single observed outcome. Returns the new model. */
export function onlineUpdate(m: ModelState, x: Record<FeatureName, number>, y: 0 | 1, lr = 0.08): ModelState {
  const p = predict(m, x);
  const err = p.risk - y;
  const weights = { ...m.weights };
  for (const f of FEATURE_NAMES) weights[f] -= lr * err * ((x[f] - m.mean[f]) / m.std[f]);
  return { ...m, weights, bias: m.bias - lr * err, version: m.version + 1 };
}

export function logLoss(m: ModelState, rows: Row[]): number {
  let s = 0;
  for (const r of rows) {
    const p = Math.min(1 - 1e-9, Math.max(1e-9, predict(m, r.x).risk));
    s += -(r.y * Math.log(p) + (1 - r.y) * Math.log(1 - p));
  }
  return s / Math.max(1, rows.length);
}
