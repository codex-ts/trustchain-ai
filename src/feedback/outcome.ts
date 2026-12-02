// Outcome feedback and error attribution. Pure: (decision, outcome, state)
// -> (attribution, new state, what changed). Nothing here reads the clock or
// the disk; the CLI and server persist the result.
//
// Honest limit: an outcome is only ever known for purchases that went ahead
// (approved, or escalated and then approved by a person). A rejected request
// has no outcome unless someone overrode it, so the engine cannot learn from
// its own rejections. This is selection bias, and the README says so.
import type { Attribution, Decision, ErrorClass, Evidence, FeatureName, Outcome } from "../domain/types.js";
import { FEATURE_NAMES } from "../domain/types.js";
import { round } from "../domain/util.js";
import { sourceKey } from "../engine/confidence.js";
import { onlineUpdate } from "../engine/model.js";
import { addOutcome, bandIndex, cloneState, sourceReliability, vendorPosteriorBad, type LearnerState } from "../engine/state.js";
import type { EvidenceSubject, OutcomeKind } from "../domain/types.js";

const VENDOR_PERFORMANCE: EvidenceSubject[] = ["vendor.delivery", "vendor.quality", "track-record"];
export const RELEVANT: Record<OutcomeKind, EvidenceSubject[]> = {
  good: [...VENDOR_PERFORMANCE, "price", "vendor.identity"],
  late: ["vendor.delivery", "track-record"],
  defective: ["vendor.quality", "track-record"],
  overpriced: ["price"],
  fraud: ["vendor.identity", "documentation"],
};

export interface StateChange {
  vendor: { vendorId: string; badRateBefore: number; badRateAfter: number };
  sources: { key: string; before: number; after: number }[];
  modelVersion: { before: number; after: number };
  biggestWeightMoves: { feature: FeatureName; before: number; after: number }[];
}

export interface FeedbackResult {
  attribution: Attribution;
  state: LearnerState;
  change: StateChange;
}

export function attribute(decision: Decision, outcome: Outcome, state: LearnerState): Attribution {
  const bad = outcome.kind !== "good";
  const wasError = (decision.verdict === "APPROVE" && bad) || (decision.verdict === "REJECT" && !bad);
  const weight = (e: Evidence) => round(e.strength * sourceReliability(state, sourceKey(e)), 3);
  const misleading = decision.evidence
    .filter((e) => (bad ? e.stance === "supports" : e.stance === "opposes") && RELEVANT[outcome.kind].includes(e.subject))
    .sort((a, b) => weight(b) - weight(a))
    .map((e) => ({ evidenceId: e.id, claim: e.claim, weight: weight(e) }));
  const blamedFeatures = FEATURE_NAMES.map((f) => ({ feature: f, contribution: decision.model.contributions[f] }))
    .filter((x) => (bad ? x.contribution < 0 : x.contribution > 0))
    .sort((a, b) => Math.abs(b.contribution) - Math.abs(a.contribution))
    .slice(0, 4);

  let errorClass: ErrorClass = "correct";
  let explanation: string;
  const warnings = decision.evidence.filter((e) => e.stance === "opposes" && e.strength >= 0.4);
  if (!wasError) {
    explanation =
      decision.verdict === "ESCALATE"
        ? `Escalated, and the outcome was ${outcome.kind}: ${bad ? "the escalation was justified" : "a person cleared it and it went fine"}.`
        : `${decision.verdict} matched the outcome (${outcome.kind}).`;
  } else if (decision.verdict === "REJECT") {
    errorClass = "over-cautious";
    explanation = `Rejected, but an override went ahead and the outcome was good. Evidence that pushed toward rejection: ${misleading.slice(0, 2).map((m) => m.evidenceId).join(", ") || "none"}.`;
  } else if ((outcome.kind === "fraud" || outcome.kind === "overpriced") && decision.policies.every((p) => p.passed)) {
    errorClass = "policy-gap";
    explanation = `Approved and the outcome was ${outcome.kind}, which no policy in the pack caught. A rule may be missing.`;
  } else if (decision.missing.some((m) => m.penalty >= 0.15)) {
    errorClass = "missing-information";
    explanation = `Approved while ${decision.missing.map((m) => m.field).join(", ")} was missing; the gap hid the risk.`;
  } else if (warnings.length) {
    errorClass = "model-underweighted";
    explanation = `The warning was in the evidence (${warnings.map((w) => w.id).join(", ")}) but the model gave it too little weight.`;
  } else {
    errorClass = "evidence-misled";
    explanation = `The evidence itself pointed to approval; the sources that misled it are now trusted less.`;
  }

  return {
    decisionId: decision.decisionId,
    predictedRisk: decision.model.riskCalibrated,
    actualBad: bad,
    wasError,
    errorClass,
    blamedEvidence: wasError ? misleading.slice(0, 4) : [],
    blamedFeatures: wasError ? blamedFeatures : [],
    explanation,
  };
}

export function applyOutcome(decision: Decision, outcome: Outcome, state: LearnerState): FeedbackResult {
  const attribution = attribute(decision, outcome, state);
  const next = cloneState(state);
  const bad = attribution.actualBad;
  const vendorId = decision.request.vendorId;

  const asOf = decision.request.date;
  const before = vendorPosteriorBad(state, vendorId, asOf).mean;
  next.vendors[vendorId] = addOutcome(next.vendors[vendorId], asOf, bad);

  // Only evidence about what the outcome speaks to is graded: a late delivery
  // says nothing about whether the budget figure was right.
  const relevant = RELEVANT[outcome.kind];
  const sources: StateChange["sources"] = [];
  const touched = new Set<string>();
  for (const e of decision.evidence) {
    if (e.stance === "neutral" || !relevant.includes(e.subject)) continue;
    const key = sourceKey(e);
    const agreed = (e.stance === "opposes") === bad;
    const c = next.sources[key] ?? { alpha: 8, beta: 2 };
    if (!touched.has(key)) sources.push({ key, before: round(sourceReliability(state, key)), after: 0 });
    touched.add(key);
    if (agreed) c.alpha += e.strength;
    else c.beta += e.strength;
    next.sources[key] = c;
  }
  for (const s of sources) s.after = round(sourceReliability(next, s.key));

  const band = next.bands[bandIndex(decision.model.riskCalibrated)];
  if (band) {
    if (bad) band.alpha += 1;
    else band.beta += 1;
  }

  next.model = onlineUpdate(state.model, decision.features.values, bad ? 1 : 0);
  next.outcomesSeen += 1;

  const moves = FEATURE_NAMES.map((f) => ({ feature: f, before: round(state.model.weights[f], 4), after: round(next.model.weights[f], 4) }))
    .sort((a, b) => Math.abs(b.after - b.before) - Math.abs(a.after - a.before))
    .slice(0, 3);

  return {
    attribution,
    state: next,
    change: {
      vendor: { vendorId, badRateBefore: round(before), badRateAfter: round(vendorPosteriorBad(next, vendorId, asOf).mean) },
      sources,
      modelVersion: { before: state.model.version, after: next.model.version },
      biggestWeightMoves: moves,
    },
  };
}
