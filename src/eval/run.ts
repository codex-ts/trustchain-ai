// Evaluation harness. Replays the held-out test period (1 Oct to 28 Nov of the
// synthetic year) request by request, with only what was knowable on each day,
// and compares three systems against the hidden ground truth:
//
//   rules     policy pack only, no model. What a plain approval workflow does.
//   static    the trained model, frozen after training (no feedback).
//   adaptive  the same model plus outcome feedback (track records, source
//             reliability, online weight updates) as deliveries arrive.
//
// Honest limits, repeated in the report: the data is synthetic (the generator is
// ours, so absolute numbers say nothing about real ERPs); feedback only arrives
// for purchases that went ahead, so the adaptive system cannot learn from its own
// rejections (selection bias); five seeds give a mean and spread, not a proof.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Decision, OutcomeKind, Verdict } from "../domain/types.js";
import { mean, percentile, round, stdev } from "../domain/util.js";
import { gather, NOTES_WINDOW_DAYS } from "../evidence/collect.js";
import { extractNotesByRule } from "../evidence/notes.js";
import { generateWorld, TEST_START, vendorByName, worldAsOf, type LabelledRequest } from "../data/generate.js";
import { bootstrap, knownOn } from "../engine/bootstrap.js";
import { decide } from "../engine/decide.js";
import { cloneState, type LearnerState } from "../engine/state.js";
import { applyOutcome } from "../feedback/outcome.js";
import { resolveLlm } from "../llm/client.js";
import { loadPack, type PolicyPack } from "../policy/pack.js";
import { evaluatePolicies } from "../policy/evaluate.js";
import { daysBetween } from "../domain/util.js";

export const SYSTEMS = ["rules", "static", "adaptive"] as const;
export type SystemName = (typeof SYSTEMS)[number];

interface Scored {
  verdict: Verdict;
  /** Calibrated bad-outcome risk; null for the rules baseline, which has none. */
  risk: number | null;
  bad: boolean;
  date: string;
  vendorId: string;
  ms: number;
}

export interface SystemMetrics {
  n: number;
  badApprovalRate: number;
  badCaught: number;
  goodApproved: number;
  escalationRate: number;
  rejectRate: number;
  brier: number | null;
  ece: number | null;
  auc: number | null;
  latencyP50Ms: number;
  latencyP95Ms: number;
  drift: { n: number; approved: number; badApproved: number; badApprovalRate: number | null };
}

export function auc(pairs: { risk: number; bad: boolean }[]): number | null {
  const pos = pairs.filter((p) => p.bad);
  const neg = pairs.filter((p) => !p.bad);
  if (!pos.length || !neg.length) return null;
  let wins = 0;
  for (const p of pos) for (const q of neg) wins += p.risk > q.risk ? 1 : p.risk === q.risk ? 0.5 : 0;
  return wins / (pos.length * neg.length);
}

export function brier(pairs: { risk: number; bad: boolean }[]): number {
  return mean(pairs.map((p) => (p.risk - (p.bad ? 1 : 0)) ** 2));
}

/** Expected calibration error: weighted gap between stated risk and observed rate per 10% bin. */
export function ece(pairs: { risk: number; bad: boolean }[]): number {
  let total = 0;
  for (let b = 0; b < 10; b++) {
    const inBin = pairs.filter((p) => Math.min(9, Math.floor(p.risk * 10)) === b);
    if (!inBin.length) continue;
    const gap = Math.abs(mean(inBin.map((p) => p.risk)) - mean(inBin.map((p) => (p.bad ? 1 : 0))));
    total += (inBin.length / pairs.length) * gap;
  }
  return total;
}

export function summarise(rows: Scored[], driftWindows: { vendorId: string; from: string }[]): SystemMetrics {
  const approved = rows.filter((r) => r.verdict === "APPROVE");
  const bad = rows.filter((r) => r.bad);
  const good = rows.filter((r) => !r.bad);
  const withRisk = rows.filter((r) => r.risk !== null).map((r) => ({ risk: r.risk as number, bad: r.bad }));
  const inDrift = rows.filter((r) => driftWindows.some((w) => w.vendorId === r.vendorId && r.date >= w.from));
  const driftApproved = inDrift.filter((r) => r.verdict === "APPROVE");
  const driftBad = driftApproved.filter((r) => r.bad);
  const ms = rows.map((r) => r.ms);
  return {
    n: rows.length,
    badApprovalRate: approved.length ? approved.filter((r) => r.bad).length / approved.length : 0,
    badCaught: bad.length ? bad.filter((r) => r.verdict !== "APPROVE").length / bad.length : 0,
    goodApproved: good.length ? good.filter((r) => r.verdict === "APPROVE").length / good.length : 0,
    escalationRate: rows.filter((r) => r.verdict === "ESCALATE").length / Math.max(1, rows.length),
    rejectRate: rows.filter((r) => r.verdict === "REJECT").length / Math.max(1, rows.length),
    brier: withRisk.length ? brier(withRisk) : null,
    ece: withRisk.length ? ece(withRisk) : null,
    auc: withRisk.length ? auc(withRisk) : null,
    latencyP50Ms: percentile(ms, 50),
    latencyP95Ms: percentile(ms, 95),
    drift: {
      n: inDrift.length,
      approved: driftApproved.length,
      badApproved: driftBad.length,
      badApprovalRate: driftApproved.length ? driftBad.length / driftApproved.length : null,
    },
  };
}

function rulesVerdict(req: LabelledRequest["request"], world: ReturnType<typeof worldAsOf>, state: LearnerState, pack: PolicyPack): Verdict {
  const notes = world.notes.filter((n) => n.vendorId === req.vendorId && daysBetween(n.date, world.asOf) <= NOTES_WINDOW_DAYS);
  const { evidence } = gather(req, world, state, pack, extractNotesByRule(notes));
  const failed = evaluatePolicies(req, world, evidence, pack).filter((p) => !p.passed);
  if (failed.some((p) => p.severity === "block")) return "REJECT";
  if (failed.length) return "ESCALATE";
  return "APPROVE";
}

/** One seed: replay the test period for all three systems. */
export async function evalSeed(seed: number, pack: PolicyPack): Promise<Record<SystemName, SystemMetrics> & { trainMs: number; trainN: number; testN: number; baseBadRate: number }> {
  const gen = generateWorld(seed);
  const { state: trained } = bootstrap(gen, pack, TEST_START);
  const test = [...gen.test].sort((a, b) => (a.request.date < b.request.date ? -1 : a.request.date > b.request.date ? 1 : 0));
  const frozen = cloneState(trained);
  let live = cloneState(trained);
  const rows: Record<SystemName, Scored[]> = { rules: [], static: [], adaptive: [] };
  const pending: { known: string; decision: Decision; kind: OutcomeKind }[] = [];

  for (const item of test) {
    const date = item.request.date;
    // Feedback arrives only once the delivery has happened.
    for (let i = pending.length - 1; i >= 0; i--) {
      const p = pending[i]!;
      if (p.known < date) {
        live = applyOutcome(p.decision, { decisionId: p.decision.decisionId, kind: p.kind, note: "", recordedAt: p.known }, live).state;
        pending.splice(i, 1);
      }
    }
    const world = worldAsOf(gen.full, date);
    const bad = item.outcome !== "good";
    const base = { bad, date, vendorId: item.request.vendorId };
    const now = () => `${date}T09:00:00.000Z`;

    const t0 = performance.now();
    const rv = rulesVerdict(item.request, world, frozen, pack);
    rows.rules.push({ ...base, verdict: rv, risk: null, ms: performance.now() - t0 });

    const ds = await decide(item.request, { world, state: frozen, pack, llm: null, now });
    rows.static.push({ ...base, verdict: ds.verdict, risk: ds.model.riskCalibrated, ms: ds.timingsMs.total ?? 0 });

    const da = await decide(item.request, { world, state: live, pack, llm: null, now });
    rows.adaptive.push({ ...base, verdict: da.verdict, risk: da.model.riskCalibrated, ms: da.timingsMs.total ?? 0 });
    if (da.verdict === "APPROVE") pending.push({ known: knownOn(gen.full, item.request.id), decision: da, kind: item.outcome });
  }

  const windows = [
    { vendorId: vendorByName(gen.full, "Apex Steel Traders").id, from: "2026-11-24" },
    { vendorId: vendorByName(gen.full, "Sahyadri Building Materials").id, from: "2026-10-12" },
  ];
  const history = gen.history;
  return {
    rules: summarise(rows.rules, windows),
    static: summarise(rows.static, windows),
    adaptive: summarise(rows.adaptive, windows),
    trainMs: trained.model.trainMs,
    trainN: trained.model.trainN,
    testN: test.length,
    baseBadRate: history.filter((h) => h.outcome !== "good").length / Math.max(1, history.length),
  };
}

type Num = number | null;
function agg(values: Num[]): { mean: Num; sd: Num } {
  const v = values.filter((x): x is number => x !== null);
  return v.length ? { mean: mean(v), sd: stdev(v) } : { mean: null, sd: null };
}

export interface LlmSample {
  provider: string;
  model: string;
  decisions: number;
  promptTokensPerDecision: number;
  completionTokensPerDecision: number;
  llmCallsPerDecision: number;
  endToEndP50Ms: number;
  endToEndP95Ms: number;
  rationaleAccepted: number;
}

/** Runs real decisions through the local language model to measure tokens and latency. */
async function sampleLlm(pack: PolicyPack, n: number): Promise<LlmSample | null> {
  const llm = await resolveLlm();
  if (!llm || n <= 0) return null;
  const gen = generateWorld(7);
  const { state } = bootstrap(gen, pack, TEST_START);
  const picks = gen.test.filter((_, i) => i % Math.max(1, Math.floor(gen.test.length / n)) === 0).slice(0, n);
  const totals: number[] = [];
  let prompt = 0;
  let completion = 0;
  let calls = 0;
  let accepted = 0;
  for (const item of picks) {
    const world = worldAsOf(gen.full, item.request.date);
    const d = await decide(item.request, { world, state, pack, llm, llmNarrate: true });
    totals.push(d.timingsMs.total ?? 0);
    for (const u of d.llm) {
      prompt += u.promptTokens;
      completion += u.completionTokens;
      calls++;
    }
    if (!d.audit.checks.some((c) => c.id === "A7-narration")) accepted++;
  }
  const k = Math.max(1, picks.length);
  return {
    provider: llm.provider,
    model: llm.model,
    decisions: picks.length,
    promptTokensPerDecision: round(prompt / k, 1),
    completionTokensPerDecision: round(completion / k, 1),
    llmCallsPerDecision: round(calls / k, 2),
    endToEndP50Ms: percentile(totals, 50),
    endToEndP95Ms: percentile(totals, 95),
    rationaleAccepted: round(accepted / k, 3),
  };
}

const pc = (x: Num) => (x === null ? "n/a" : (x * 100).toFixed(1) + "%");
const pm = (a: { mean: Num; sd: Num }, pct = true) => (a.mean === null ? "n/a" : pct ? `${(a.mean * 100).toFixed(1)}% ± ${((a.sd ?? 0) * 100).toFixed(1)}` : `${a.mean.toFixed(3)} ± ${(a.sd ?? 0).toFixed(3)}`);

export async function runEval(opts: { seeds: number; llmSample: number; outDir?: string }) {
  const pack = loadPack();
  const seeds = Array.from({ length: Math.max(1, opts.seeds) }, (_, i) => 7 + i);
  const per: Awaited<ReturnType<typeof evalSeed>>[] = [];
  for (const s of seeds) {
    const r = await evalSeed(s, pack);
    per.push(r);
    console.log(`seed ${s}: ${r.testN} test requests, trained on ${r.trainN} in ${r.trainMs} ms`);
  }

  const table = {} as Record<SystemName, Record<string, { mean: Num; sd: Num }>>;
  for (const sys of SYSTEMS) {
    const g = (f: (m: SystemMetrics) => Num) => agg(per.map((p) => f(p[sys])));
    table[sys] = {
      badApprovalRate: g((m) => m.badApprovalRate),
      badCaught: g((m) => m.badCaught),
      goodApproved: g((m) => m.goodApproved),
      escalationRate: g((m) => m.escalationRate),
      rejectRate: g((m) => m.rejectRate),
      brier: g((m) => m.brier),
      ece: g((m) => m.ece),
      auc: g((m) => m.auc),
      latencyP50Ms: g((m) => m.latencyP50Ms),
      latencyP95Ms: g((m) => m.latencyP95Ms),
      driftBadApprovalRate: g((m) => m.drift.badApprovalRate),
      driftApproved: g((m) => m.drift.approved),
    };
  }
  const llmSample = await sampleLlm(pack, opts.llmSample);
  const report = {
    generatedAt: new Date().toISOString(),
    data: "synthetic ERP world (src/data/generate.ts); hidden ground-truth outcome process; not real company data",
    seeds,
    testPeriod: { from: TEST_START, to: "2026-11-28" },
    trainN: agg(per.map((p) => p.trainN)),
    testN: agg(per.map((p) => p.testN)),
    trainMs: agg(per.map((p) => p.trainMs)),
    baseBadRate: agg(per.map((p) => p.baseBadRate)),
    systems: table,
    perSeed: per,
    llmSample,
  };

  const outDir = opts.outDir ?? join(process.cwd(), "docs");
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "eval-report.json"), JSON.stringify(report, null, 2));
  writeFileSync(join(outDir, "eval-report.md"), markdown(report));
  console.log(markdown(report));
  console.log(`\nwritten to ${join(outDir, "eval-report.{json,md}")}`);
  return report;
}

function markdown(r: {
  seeds: number[];
  testPeriod: { from: string; to: string };
  trainN: { mean: Num };
  testN: { mean: Num };
  trainMs: { mean: Num };
  baseBadRate: { mean: Num };
  systems: Record<SystemName, Record<string, { mean: Num; sd: Num }>>;
  llmSample: LlmSample | null;
}): string {
  const rows: [string, string, boolean][] = [
    ["Bad-approval rate (lower is better)", "badApprovalRate", true],
    ["Bad requests not auto-approved (higher)", "badCaught", true],
    ["Good requests auto-approved (higher)", "goodApproved", true],
    ["Escalation rate", "escalationRate", true],
    ["Reject rate", "rejectRate", true],
    ["Brier score (lower)", "brier", false],
    ["Calibration error, ECE (lower)", "ece", false],
    ["AUC, ranking quality (higher)", "auc", false],
    ["Bad-approval rate on drifting vendors", "driftBadApprovalRate", true],
  ];
  const L: string[] = [];
  L.push("# TrustChain AI: evaluation report", "");
  L.push(`Synthetic data only. ${r.seeds.length} seeds (${r.seeds.join(", ")}); test period ${r.testPeriod.from} to ${r.testPeriod.to}; about ${Math.round(r.testN.mean ?? 0)} test requests and ${Math.round(r.trainN.mean ?? 0)} training requests per seed; base bad-outcome rate ${pc(r.baseBadRate.mean)}. Values are mean ± standard deviation across seeds.`, "");
  L.push("| Metric | Rules only | Static model | Adaptive (with feedback) |", "|---|---|---|---|");
  for (const [label, key, isPct] of rows) {
    L.push(`| ${label} | ${SYSTEMS.map((s) => pm(r.systems[s]![key]!, isPct)).join(" | ")} |`);
  }
  const lat = (s: SystemName) => `${(r.systems[s]!.latencyP50Ms!.mean ?? 0).toFixed(2)} / ${(r.systems[s]!.latencyP95Ms!.mean ?? 0).toFixed(2)} ms`;
  L.push(`| Decision latency p50 / p95 (CPU, no language model) | ${SYSTEMS.map(lat).join(" | ")} |`, "");
  L.push(`Model training: ${(r.trainMs.mean ?? 0).toFixed(0)} ms on CPU per seed.`, "");
  if (r.llmSample) {
    const s = r.llmSample;
    L.push("## Language model sample", "", `${s.decisions} decisions through ${s.provider} / ${s.model} (notes reading + rationale writing): ${s.promptTokensPerDecision} prompt and ${s.completionTokensPerDecision} completion tokens per decision over ${s.llmCallsPerDecision} calls; end-to-end p50 ${s.endToEndP50Ms} ms, p95 ${s.endToEndP95Ms} ms; ${(s.rationaleAccepted * 100).toFixed(0)}% of model-written rationales passed the self-audit.`, "");
  }
  L.push("## Reading this honestly", "");
  L.push("- The world is generated by this repository, so absolute numbers say nothing about real ERPs. What carries over is the comparison between systems under the same conditions.");
  L.push("- Feedback only arrives for purchases that went ahead. The adaptive system cannot learn from requests it rejected (selection bias).");
  L.push("- The drift row covers requests to vendors whose true quality changed during the test period; it is a small sample, so read its spread.");
  L.push("- Five seeds give a mean and a spread, not a significance test.");
  return L.join("\n") + "\n";
}
