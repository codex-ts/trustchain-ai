// The decision pipeline. Order matters and is fixed:
//   notes -> evidence -> policies -> conflicts -> risk -> verdict/confidence
//   -> rationale -> self-audit -> (downgrade if audit fails)
// Each stage is timed and the whole run lands in one machine-readable trace.
import type { Decision, LlmUsage, PurchaseRequest, RationaleLine, Verdict, World } from "../domain/types.js";
import { round, sha256 } from "../domain/util.js";
import { gather, NOTES_WINDOW_DAYS } from "../evidence/collect.js";
import { daysBetween } from "../domain/util.js";
import { evaluatePolicies } from "../policy/evaluate.js";
import type { PolicyPack } from "../policy/pack.js";
import type { LlmClient } from "../llm/client.js";
import { extractNotes, narrateWithLlm } from "../llm/tasks.js";
import { conflictPenalty, detectConflicts } from "./conflicts.js";
import { bandUncertainty, buildConfidence, calibrate, margin, meanReliability } from "./confidence.js";
import { predict } from "./model.js";
import { pct, templateRationale, type NarrationInput } from "./narrate.js";
import { selfAudit } from "./audit.js";
import type { LearnerState } from "./state.js";

export interface EngineContext {
  world: World;
  state: LearnerState;
  pack: PolicyPack;
  llm: LlmClient | null;
  /** Use the LLM to narrate (slower); notes extraction uses it whenever llm is set. */
  llmNarrate?: boolean;
  now?: () => string;
}

export async function decide(req: PurchaseRequest, ctx: EngineContext): Promise<Decision> {
  const timings: Record<string, number> = {};
  const t = (name: string, start: number) => (timings[name] = round(performance.now() - start, 2));
  const llmUsage: LlmUsage[] = [];
  const tAll = performance.now();
  const { world, state, pack } = ctx;

  let t0 = performance.now();
  const vendorNotes = world.notes.filter((n) => n.vendorId === req.vendorId && daysBetween(n.date, world.asOf) <= NOTES_WINDOW_DAYS);
  const { extraction, usage } = await extractNotes(ctx.llm, vendorNotes);
  if (usage) llmUsage.push(usage);
  t("notes", t0);

  t0 = performance.now();
  const { evidence, features, missing } = gather(req, world, state, pack, extraction);
  t("evidence", t0);

  t0 = performance.now();
  const policies = evaluatePolicies(req, world, evidence, pack);
  const conflicts = detectConflicts(evidence);
  t("policies", t0);

  t0 = performance.now();
  const pred = predict(state.model, features.values);
  const risk = calibrate(state, pred.logit);
  t("model", t0);

  // Verdict.
  const th = pack.thresholds;
  const failedBlock = policies.filter((p) => !p.passed && p.severity === "block");
  const failedEscalate = policies.filter((p) => !p.passed && p.severity === "escalate");
  let modelVerdict: Verdict = risk < th.approveBelowRisk ? "APPROVE" : risk > th.rejectAboveRisk ? "REJECT" : "ESCALATE";
  const policyDriven = failedBlock.length > 0 || failedEscalate.length > 0;
  const confidence = buildConfidence({
    margin: policyDriven ? 1 : round(margin(modelVerdict, risk, th), 4),
    calibrationUncertainty: round(Math.min(0.25, bandUncertainty(state, risk) * 2.5), 4),
    missingPenalty: round(Math.min(0.45, missing.reduce((a, m) => a + m.penalty, 0)), 4),
    conflictPenalty: round(conflictPenalty(conflicts, evidence), 4),
    sourceReliability: round(meanReliability(state, evidence), 4),
  });

  let proposed: Verdict;
  let reason: string;
  if (failedBlock.length) {
    proposed = "REJECT";
    reason = `Hard policy ${failedBlock.map((p) => p.policyId).join(", ")} failed; the model cannot override it.`;
  } else if (failedEscalate.length) {
    proposed = "ESCALATE";
    reason = `Policy ${failedEscalate.map((p) => p.policyId).join(", ")} requires a person to review this.`;
  } else if (modelVerdict === "ESCALATE") {
    proposed = "ESCALATE";
    reason = `Estimated bad-outcome risk ${pct(risk)} is between the approve (${pct(th.approveBelowRisk)}) and reject (${pct(th.rejectAboveRisk)}) thresholds.`;
  } else if (confidence.value < th.minConfidence) {
    proposed = "ESCALATE";
    reason = `The model leaned ${modelVerdict} (risk ${pct(risk)}) but confidence ${pct(confidence.value)} is below the ${pct(th.minConfidence)} minimum.`;
    modelVerdict = "ESCALATE";
  } else {
    proposed = modelVerdict;
    reason =
      modelVerdict === "APPROVE"
        ? `Estimated bad-outcome risk ${pct(risk)} is below the ${pct(th.approveBelowRisk)} approval threshold.`
        : `Estimated bad-outcome risk ${pct(risk)} is above the ${pct(th.rejectAboveRisk)} rejection threshold.`;
  }

  // Rationale.
  t0 = performance.now();
  const narration: NarrationInput = {
    verdict: proposed,
    verdictReason: reason,
    risk,
    confidence: confidence.value,
    thresholds: th,
    evidence,
    policies,
    conflicts,
    missing,
    requestEvidenceId: `ev:request:${req.id}`,
    state,
  };
  const template = templateRationale(narration);
  let rationale: RationaleLine[] = template;
  const base = {
    evidence,
    policies,
    missing,
    conflicts,
    features,
    model: { name: state.model.name, version: state.model.version, riskRaw: round(pred.risk, 4), riskCalibrated: round(risk, 4), contributions: roundAll(pred.contributions) },
    confidence,
    verdictReason: reason,
    proposedVerdict: proposed,
    request: req,
  };
  let narrationNote: string | null = null;
  if (ctx.llm && ctx.llmNarrate) {
    const n = await narrateWithLlm(ctx.llm, narration, template);
    llmUsage.push(n.usage);
    if (n.usedModel) {
      const trial = selfAudit({ ...base, rationale: n.lines }, world, state);
      const failedProse = trial.filter((c) => (c.id === "A1-citations" || c.id === "A2-numbers-grounded") && !c.passed);
      if (failedProse.length === 0) rationale = n.lines;
      else narrationNote = `Model-written rationale rejected (${failedProse.map((c) => c.detail).join("; ")}); deterministic rationale used instead.`;
    }
  }
  t("narrate", t0);

  // Self-audit.
  t0 = performance.now();
  const checks = selfAudit({ ...base, rationale }, world, state);
  if (narrationNote) checks.push({ id: "A7-narration", passed: true, detail: narrationNote });
  const auditPassed = checks.every((c) => c.passed);
  t("audit", t0);

  let verdict = proposed;
  if (!auditPassed && proposed !== "ESCALATE") {
    verdict = "ESCALATE";
    rationale = [
      { text: `Self-audit failed (${checks.filter((c) => !c.passed).map((c) => c.id).join(", ")}), so ${proposed} was downgraded to ESCALATE.`, cites: [`ev:request:${req.id}`] },
      ...rationale,
    ];
  }
  timings.total = round(performance.now() - tAll, 2);

  const decidedAt = ctx.now ? ctx.now() : new Date().toISOString();
  return {
    schema: "trustchain.decision/v1",
    decisionId: "D-" + sha256(`${req.id}|${decidedAt}|${state.model.version}|${state.outcomesSeen}`).slice(0, 12),
    requestId: req.id,
    decidedAt,
    request: req,
    evidence,
    policies,
    missing,
    conflicts,
    features: { values: roundAll(features.values), sources: features.sources },
    model: base.model,
    confidence,
    verdict,
    proposedVerdict: proposed,
    verdictReason: reason,
    rationale,
    audit: { passed: auditPassed, checks },
    llm: llmUsage,
    timingsMs: timings,
  };
}

function roundAll<K extends string>(o: Record<K, number>): Record<K, number> {
  const out = {} as Record<K, number>;
  for (const k of Object.keys(o) as K[]) out[k] = round(o[k], 4);
  return out;
}
