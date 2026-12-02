// The rationale: short lines, each citing the evidence ids it rests on. The
// template narrator is deterministic; an LLM narrator (src/llm/narrate.ts) may
// rewrite it, and the self-audit rejects any line that cites nothing, cites an
// unknown id, or states a number that is not in what it cites.
import type { Conflict, Evidence, MissingInfo, PolicyResult, RationaleLine, Verdict } from "../domain/types.js";
import { sourceReliability, type LearnerState } from "./state.js";
import { sourceKey } from "./confidence.js";

export interface NarrationInput {
  verdict: Verdict;
  verdictReason: string;
  risk: number;
  confidence: number;
  thresholds: { approveBelowRisk: number; rejectAboveRisk: number; minConfidence: number };
  evidence: Evidence[];
  policies: PolicyResult[];
  conflicts: Conflict[];
  missing: MissingInfo[];
  requestEvidenceId: string;
  state: LearnerState;
}

export function pct(x: number): string {
  return `${Math.round(x * 100)}%`;
}

export function templateRationale(n: NarrationInput): RationaleLine[] {
  const lines: RationaleLine[] = [];
  const weight = (e: Evidence) => e.strength * sourceReliability(n.state, sourceKey(e));
  const ranked = [...n.evidence].sort((a, b) => weight(b) - weight(a));
  const opposing = ranked.filter((e) => e.stance === "opposes").slice(0, 3);
  const supporting = ranked.filter((e) => e.stance === "supports").slice(0, 3);

  lines.push({
    text: `${n.verdict} at ${pct(n.confidence)} confidence. ${n.verdictReason}`,
    cites: [n.requestEvidenceId, ...(n.verdict === "APPROVE" ? supporting : opposing).slice(0, 2).map((e) => e.id)],
  });
  for (const p of n.policies.filter((x) => !x.passed)) {
    lines.push({ text: `Policy ${p.policyId} (${p.severity}) failed: ${p.detail}`, cites: p.evidenceIds.length ? p.evidenceIds : [n.requestEvidenceId] });
  }
  for (const e of opposing) lines.push({ text: `Against: ${e.claim}`, cites: [e.id] });
  for (const e of supporting) lines.push({ text: `For: ${e.claim}`, cites: [e.id] });
  for (const c of n.conflicts) lines.push({ text: `Conflict: ${c.summary}`, cites: [...c.supporting, ...c.opposing] });
  for (const m of n.missing) lines.push({ text: `Missing: ${m.field}. ${m.why}`, cites: [n.requestEvidenceId] });
  return lines;
}
