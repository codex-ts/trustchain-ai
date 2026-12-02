// The second chair. After the engine proposes a verdict, this auditor
// re-checks the whole trace from scratch, without trusting the engine's own
// intermediate values. Any failed check downgrades the verdict to ESCALATE.
// (Idea from gstack's review roles and pstack's "self-review from another
// chair": the author of a decision is the worst judge of it.)
import type { AuditCheck, Decision, PurchaseRequest, World } from "../domain/types.js";
import { FEATURE_NAMES } from "../domain/types.js";
import { hashRecords } from "../domain/util.js";
import { recordsFor } from "../evidence/collect.js";
import { confidenceValue } from "./confidence.js";
import type { LearnerState } from "./state.js";

/** Numbers as written in text: 1,20,000 / 4.5 / 92% / ₹58,000 -> "120000", "4.5", "92". */
export function numbersIn(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/\d[\d,]*(?:\.\d+)?/g)) {
    const n = m[0].replace(/,/g, "").replace(/\.0+$/, "");
    out.push(n);
  }
  return out;
}

type AuditInput = Pick<Decision, "evidence" | "policies" | "missing" | "conflicts" | "features" | "model" | "confidence" | "rationale" | "verdictReason"> & {
  proposedVerdict: Decision["verdict"];
  request: PurchaseRequest;
};

export function selfAudit(d: AuditInput, world: World, state: LearnerState): AuditCheck[] {
  const checks: AuditCheck[] = [];
  const ids = new Set(d.evidence.map((e) => e.id));

  // A1: every rationale line cites at least one real evidence id.
  const badCites = d.rationale.filter((l) => l.cites.length === 0 || l.cites.some((c) => !ids.has(c)));
  checks.push({
    id: "A1-citations",
    passed: badCites.length === 0,
    detail: badCites.length === 0 ? `All ${d.rationale.length} rationale lines cite known evidence.` : `${badCites.length} line(s) cite nothing or unknown ids: "${badCites[0]!.text.slice(0, 80)}"`,
  });

  // A2: every number in the rationale appears in what the trace actually holds.
  const traceText = [
    ...d.policies.flatMap((p) => [p.title, p.detail, p.policyId]),
    ...d.missing.map((m) => m.why),
    ...d.conflicts.map((c) => c.summary),
    d.verdictReason,
    `${Math.round(d.confidence.value * 100)} ${Math.round(d.model.riskCalibrated * 100)}`,
  ].join(" ");
  const ungrounded: string[] = [];
  for (const line of d.rationale) {
    const cited = line.cites.map((c) => d.evidence.find((e) => e.id === c)?.claim ?? "").join(" ");
    const allowed = new Set([...numbersIn(cited), ...numbersIn(traceText), ...numbersIn(line.cites.join(" "))]);
    for (const n of numbersIn(line.text)) if (!allowed.has(n)) ungrounded.push(n);
  }
  checks.push({
    id: "A2-numbers-grounded",
    passed: ungrounded.length === 0,
    detail: ungrounded.length === 0 ? "Every number in the rationale is found in the cited evidence or the trace." : `Numbers not found in any cited evidence: ${[...new Set(ungrounded)].slice(0, 5).join(", ")}`,
  });

  // A3: the verdict respects every deterministic policy.
  const blocked = d.policies.some((p) => !p.passed && p.severity === "block");
  const escalated = d.policies.some((p) => !p.passed && p.severity === "escalate");
  const consistent = blocked ? d.proposedVerdict === "REJECT" : escalated ? d.proposedVerdict !== "APPROVE" : true;
  checks.push({
    id: "A3-policy-consistency",
    passed: consistent,
    detail: consistent ? "Verdict is consistent with every hard policy." : `Verdict ${d.proposedVerdict} contradicts a failed ${blocked ? "block" : "escalate"} policy.`,
  });

  // A4: confidence recomputes from its own components.
  const { value, ...parts } = d.confidence;
  const recomputed = confidenceValue(parts);
  checks.push({
    id: "A4-confidence-recompute",
    passed: Math.abs(recomputed - value) < 1e-9,
    detail: `Stated ${value}, recomputed ${recomputed}.`,
  });

  // A5: every evidence item's records still hash to what the claim was built on.
  const stale: string[] = [];
  for (const e of d.evidence) {
    const records =
      e.provenance.source === "trustchain.ledger"
        ? [state.vendors[e.provenance.recordIds[0]!] ?? { alpha: 0, beta: 0 }]
        : recordsFor(world, d.request, e.provenance.source, e.provenance.recordIds);
    if (records.length === 0 || hashRecords(records) !== e.provenance.recordHash) stale.push(e.id);
  }
  checks.push({
    id: "A5-provenance",
    passed: stale.length === 0,
    detail: stale.length === 0 ? `All ${d.evidence.length} evidence items re-hash to their source records.` : `Records changed or missing for: ${stale.join(", ")}`,
  });

  // A6: every feature the model used traces back to evidence (or a declared prior).
  const orphan = FEATURE_NAMES.filter((f) => {
    const src = d.features.sources[f] ?? [];
    return src.length === 0 || src.some((s) => s !== "prior" && !ids.has(s));
  });
  checks.push({
    id: "A6-feature-lineage",
    passed: orphan.length === 0,
    detail: orphan.length === 0 ? "Every model feature traces to evidence or a declared prior." : `Features without lineage: ${orphan.join(", ")}`,
  });

  return checks;
}
