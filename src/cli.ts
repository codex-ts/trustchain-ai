#!/usr/bin/env node
// TrustChain AI command line.
//   demo              run every scenario, record an outcome, re-decide a similar case
//   decide <S1..S6>   decide one scenario
//   outcome <decisionId> <good|late|defective|overpriced|fraud> [note]
//   verify            check the hash chain of the audit ledger
//   tamper-test       copy the ledger, edit one past decision, show verify catching it
//   train             retrain from scratch and print training stats
//   eval [--seeds N] [--llm-sample N]   run the evaluation and write docs/eval-report.{json,md}
//   serve [--port N]  start the web dashboard
//   reset             delete .trustchain/
// Flags: --no-llm (skip the language model), --no-narrate (model only reads notes)
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { TrustChain } from "./app.js";
import type { Decision } from "./domain/types.js";
import { formatInr, requestTotal } from "./domain/util.js";
import { verifyLedger } from "./trace/ledger.js";

const args = process.argv.slice(2);
const cmd = args[0] ?? "help";
const flag = (name: string) => args.includes(name);
const opt = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

const C = {
  bold: (s: string) => `\x1b[1m${s}\x1b[0m`,
  dim: (s: string) => `\x1b[2m${s}\x1b[0m`,
  green: (s: string) => `\x1b[32m${s}\x1b[0m`,
  red: (s: string) => `\x1b[31m${s}\x1b[0m`,
  yellow: (s: string) => `\x1b[33m${s}\x1b[0m`,
  cyan: (s: string) => `\x1b[36m${s}\x1b[0m`,
};

function verdictColor(v: string) {
  return v === "APPROVE" ? C.green(v) : v === "REJECT" ? C.red(v) : C.yellow(v);
}

export function printDecision(d: Decision) {
  const total = requestTotal(d.request.items);
  console.log(`\n${C.bold(d.requestId)}  ${formatInr(total)}  ${C.dim(d.decisionId)}`);
  console.log(`  ${verdictColor(d.verdict)}  confidence ${Math.round(d.confidence.value * 100)}%  risk ${Math.round(d.model.riskCalibrated * 100)}%${d.verdict !== d.proposedVerdict ? C.red(`  (downgraded from ${d.proposedVerdict} by self-audit)`) : ""}`);
  for (const l of d.rationale) console.log(`  - ${l.text} ${C.dim("[" + l.cites.join(", ") + "]")}`);
  const c = d.confidence;
  console.log(C.dim(`  confidence parts: margin ${c.margin}, calibration -${c.calibrationUncertainty}, missing -${c.missingPenalty}, conflicts -${c.conflictPenalty}, source reliability ${c.sourceReliability}`));
  console.log(`  self-audit: ${d.audit.passed ? C.green("passed") : C.red("FAILED")} ${C.dim(d.audit.checks.map((x) => `${x.id}:${x.passed ? "ok" : "FAIL"}`).join(" "))}`);
  if (d.llm.length) for (const u of d.llm) console.log(C.dim(`  llm ${u.task}: ${u.provider}/${u.model} ${u.promptTokens}+${u.completionTokens} tokens, ${u.latencyMs} ms${u.ok ? "" : " (fallback: " + u.error + ")"}`));
  console.log(C.dim(`  timings ms: ${Object.entries(d.timingsMs).map(([k, v]) => `${k} ${v}`).join(", ")}`));
}

async function open() {
  return TrustChain.open({ llm: flag("--no-llm") ? "off" : "auto", llmNarrate: !flag("--no-narrate") });
}

async function main() {
  switch (cmd) {
    case "demo": {
      const tc = await open();
      console.log(C.bold("TrustChain AI demo") + C.dim(`  model ${tc.state.model.name} v${tc.state.model.version}, llm ${tc.llm ? tc.llm.provider + "/" + tc.llm.model : "off (deterministic fallbacks)"}`));
      let s6: Decision | null = null;
      for (const s of tc.scenarios) {
        console.log(`\n${C.cyan("== " + s.id + ": " + s.title)}  ${C.dim(s.shows)}`);
        const d = await tc.decide(s.request);
        printDecision(d);
        if (s.id === "S6") s6 = d;
      }
      if (s6) {
        const s = tc.scenario("S6");
        console.log(`\n${C.cyan("== Outcome feedback")}  ${C.dim("recording what really happened to " + s6.requestId)}`);
        const r = tc.recordOutcome(s6.decisionId, s.outcomeToRecord!.kind, s.outcomeToRecord!.note);
        console.log(`  outcome: ${s.outcomeToRecord!.kind}. ${r.attribution.explanation}`);
        console.log(`  error class: ${C.bold(r.attribution.errorClass)}`);
        for (const b of r.attribution.blamedEvidence) console.log(`  blamed evidence: ${b.evidenceId} (weight ${b.weight}) ${C.dim(b.claim)}`);
        for (const f of r.attribution.blamedFeatures) console.log(`  blamed feature: ${f.feature} (${f.contribution.toFixed(3)} log-odds)`);
        console.log(`  vendor bad-rate estimate: ${Math.round(r.change.vendor.badRateBefore * 100)}% -> ${Math.round(r.change.vendor.badRateAfter * 100)}%`);
        for (const x of r.change.sources) console.log(C.dim(`  source reliability ${x.key}: ${x.before} -> ${x.after}`));
        console.log(`\n${C.cyan("== Similar order after feedback")}`);
        const d2 = await tc.decide(tc.followUpRequest());
        printDecision(d2);
        console.log(`\n  confidence on this vendor's orders: ${Math.round(s6.confidence.value * 100)}% (${s6.verdict}) -> ${Math.round(d2.confidence.value * 100)}% (${d2.verdict})`);
      }
      const v = tc.verify();
      console.log(`\n${C.cyan("== Audit ledger")}  ${v.ok ? C.green("verified") : C.red("BROKEN")}: ${v.reason}  ${C.dim(tc.store.ledgerPath)}`);
      break;
    }
    case "decide": {
      const tc = await open();
      printDecision(await tc.decide(tc.scenario(args[1] ?? "S1").request));
      break;
    }
    case "outcome": {
      const tc = await open();
      const r = tc.recordOutcome(args[1] ?? "", args[2] ?? "", args.slice(3).join(" "));
      console.log(JSON.stringify(r, null, 2));
      break;
    }
    case "verify": {
      const tc = await open();
      const v = tc.verify();
      console.log(v.ok ? C.green(v.reason) : C.red(`broken at entry ${v.brokenAt}: ${v.reason}`));
      process.exitCode = v.ok ? 0 : 1;
      break;
    }
    case "tamper-test": {
      const tc = await open();
      const copy = join(tc.store.dir, "ledger.tampered.ndjson");
      copyFileSync(tc.store.ledgerPath, copy);
      const lines = readFileSync(copy, "utf8").split("\n").filter(Boolean);
      const idx = lines.findIndex((l) => l.includes('"type":"decision"') && l.includes('"verdict":"REJECT"'));
      if (idx < 0) {
        console.log("no REJECT decision in the ledger yet; run `pnpm demo` first");
        break;
      }
      lines[idx] = lines[idx]!.replace(/"verdict":"REJECT"/g, '"verdict":"APPROVE"');
      writeFileSync(copy, lines.join("\n") + "\n");
      console.log(`Edited entry ${idx + 1} of a copy: changed a REJECT to APPROVE.`);
      const v = verifyLedger(copy);
      console.log(v.ok ? C.red("verify did not notice (this is a bug)") : C.green(`verify caught it: ${v.reason}`));
      break;
    }
    case "train": {
      TrustChain.reset();
      const tc = await open();
      const m = tc.state.model;
      console.log(`trained ${m.name} on ${m.trainN} historical requests, ${m.trainEpochs} epochs, ${m.trainMs} ms (CPU), log loss ${tc.trainInfo?.logLoss.toFixed(4)}`);
      for (const [f, w] of Object.entries(m.weights).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]))) console.log(`  ${f.padEnd(20)} ${w.toFixed(3)}`);
      break;
    }
    case "eval": {
      const { runEval } = await import("./eval/run.js");
      await runEval({ seeds: Number(opt("--seeds") ?? 5), llmSample: Number(opt("--llm-sample") ?? 0) });
      break;
    }
    case "serve": {
      const { serve } = await import("./server/server.js");
      await serve(Number(opt("--port") ?? 4173), { llm: flag("--no-llm") ? "off" : "auto", llmNarrate: !flag("--no-narrate") });
      break;
    }
    case "reset": {
      TrustChain.reset();
      console.log("deleted .trustchain/");
      break;
    }
    default:
      console.log(readFileSync(new URL(import.meta.url), "utf8").split("\n").slice(1, 13).join("\n").replace(/^\/\/ ?/gm, ""));
  }
}

main().catch((e) => {
  console.error(C.red(e instanceof Error ? e.message : String(e)));
  process.exitCode = 1;
});
