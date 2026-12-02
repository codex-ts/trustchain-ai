// Confidence: how sure the engine is of its VERDICT (not of the risk number).
// Every component is stored in the trace so the self-audit can recompute the
// value independently, and a person can see exactly what lowered it.
import type { ConfidenceBreakdown, Evidence, Verdict } from "../domain/types.js";
import { clamp, sigmoid } from "../domain/util.js";
import { bandIndex, sourceReliability, type LearnerState } from "./state.js";

export function calibrate(state: LearnerState, logit: number): number {
  return sigmoid(state.platt.a * logit + state.platt.b);
}

/** Posterior standard deviation of the bad-outcome rate in this risk band. */
export function bandUncertainty(state: LearnerState, risk: number): number {
  const band = state.bands[bandIndex(risk)] ?? { alpha: 1, beta: 1 };
  const a = band.alpha + 1;
  const b = band.beta + 1;
  const n = a + b;
  return Math.sqrt((a * b) / (n * n * (n + 1)));
}

export function sourceKey(e: Evidence): string {
  return `${e.provenance.source}|${e.provenance.extractor}`;
}

/** Strength-weighted mean reliability of the non-neutral evidence. */
export function meanReliability(state: LearnerState, evidence: Evidence[]): number {
  let num = 0;
  let den = 0;
  for (const e of evidence) {
    if (e.stance === "neutral") continue;
    num += e.strength * sourceReliability(state, sourceKey(e));
    den += e.strength;
  }
  return den === 0 ? 0.8 : num / den;
}

export function margin(verdict: Verdict, risk: number, t: { approveBelowRisk: number; rejectAboveRisk: number }): number {
  if (verdict === "APPROVE") return clamp((t.approveBelowRisk - risk) / t.approveBelowRisk, 0, 1);
  if (verdict === "REJECT") return clamp((risk - t.rejectAboveRisk) / (1 - t.rejectAboveRisk), 0, 1);
  return 0;
}

/** The single formula; used by the engine and re-run by the auditor. */
export function confidenceValue(c: Omit<ConfidenceBreakdown, "value">): number {
  const raw = 0.55 + 0.45 * c.margin - c.calibrationUncertainty - c.missingPenalty - c.conflictPenalty;
  return Math.round(clamp(raw * (0.7 + 0.3 * c.sourceReliability), 0, 1) * 10000) / 10000;
}

export function buildConfidence(parts: Omit<ConfidenceBreakdown, "value">): ConfidenceBreakdown {
  return { ...parts, value: confidenceValue(parts) };
}
