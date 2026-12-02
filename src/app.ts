// The thin shell around the pure engine: loads or trains state, decides,
// records outcomes, and persists everything to the store and the ledger.
// The CLI and the HTTP server both go through this one class.
import { rmSync } from "node:fs";
import type { Decision, Outcome, OutcomeKind, PurchaseRequest } from "./domain/types.js";
import { generateWorld, TEST_START } from "./data/generate.js";
import { buildScenarios, followUp, type Scenario } from "./data/scenarios.js";
import { bootstrap } from "./engine/bootstrap.js";
import { decide } from "./engine/decide.js";
import { logLoss } from "./engine/model.js";
import type { LearnerState } from "./engine/state.js";
import { applyOutcome, type FeedbackResult } from "./feedback/outcome.js";
import { resolveLlm, type LlmClient } from "./llm/client.js";
import { loadPack, type PolicyPack } from "./policy/pack.js";
import { emit, loadState, openStore, saveState, type Store } from "./store/store.js";
import { append, readLedger, verifyLedger, type LedgerEntry } from "./trace/ledger.js";
import type { World } from "./domain/types.js";

export const DEMO_SEED = 7;
const OUTCOME_KINDS: OutcomeKind[] = ["good", "late", "defective", "overpriced", "fraud"];

export interface OpenOptions {
  dir?: string;
  llm?: "auto" | "off";
  llmNarrate?: boolean;
}

export class TrustChain {
  private constructor(
    readonly store: Store,
    readonly world: World,
    readonly scenarios: Scenario[],
    readonly pack: PolicyPack,
    public state: LearnerState,
    readonly llm: LlmClient | null,
    readonly llmNarrate: boolean,
    readonly trainInfo: { rows: number; logLoss: number } | null,
  ) {}

  static async open(opts: OpenOptions = {}): Promise<TrustChain> {
    const store = openStore(opts.dir);
    const pack = loadPack();
    const gen = generateWorld(DEMO_SEED);
    const { world, scenarios } = buildScenarios(gen.full);
    let state = loadState(store);
    let trainInfo: { rows: number; logLoss: number } | null = null;
    if (!state) {
      const b = bootstrap(gen, pack, TEST_START);
      state = b.state;
      // The live demo knows every outcome up to its as-of date.
      const { countsKnownBy } = await import("./engine/bootstrap.js");
      state.vendors = countsKnownBy(gen.full, [...gen.history, ...gen.test], gen.full.asOf);
      trainInfo = { rows: b.rows.length, logLoss: logLoss(state.model, b.rows) };
      saveState(store, state);
      append(store.ledgerPath, "model-update", { reason: "trained", model: state.model.name, version: state.model.version, trainN: state.model.trainN, trainMs: state.model.trainMs });
      emit(store, "model.trained", { trainN: state.model.trainN, trainMs: state.model.trainMs });
    }
    const llm = opts.llm === "off" ? null : await resolveLlm();
    return new TrustChain(store, world, scenarios, pack, state, llm, opts.llmNarrate ?? true, trainInfo);
  }

  scenario(id: string): Scenario {
    const s = this.scenarios.find((x) => x.id.toLowerCase() === id.toLowerCase());
    if (!s) throw new Error(`no scenario ${id}; known: ${this.scenarios.map((x) => x.id).join(", ")}`);
    return s;
  }

  followUpRequest(): PurchaseRequest {
    return followUp(this.world);
  }

  async decide(request: PurchaseRequest): Promise<Decision> {
    const d = await decide(request, { world: this.world, state: this.state, pack: this.pack, llm: this.llm, llmNarrate: this.llmNarrate });
    append(this.store.ledgerPath, "decision", d, d.decidedAt);
    emit(this.store, "decision.made", { decisionId: d.decisionId, requestId: d.requestId, verdict: d.verdict, confidence: d.confidence.value });
    if (!d.audit.passed) emit(this.store, "audit.failed", { decisionId: d.decisionId, checks: d.audit.checks.filter((c) => !c.passed).map((c) => c.id) });
    return d;
  }

  decisions(): Decision[] {
    return readLedger(this.store.ledgerPath)
      .filter((e) => e.type === "decision")
      .map((e) => e.payload as Decision);
  }

  outcomes(): { decisionId: string; outcome: Outcome; result: Omit<FeedbackResult, "state"> }[] {
    return readLedger(this.store.ledgerPath)
      .filter((e) => e.type === "outcome")
      .map((e) => e.payload as { decisionId: string; outcome: Outcome; result: Omit<FeedbackResult, "state"> });
  }

  recordOutcome(decisionId: string, kind: string, note = ""): Omit<FeedbackResult, "state"> {
    if (!OUTCOME_KINDS.includes(kind as OutcomeKind)) throw new Error(`outcome kind ${kind} is not one of ${OUTCOME_KINDS.join(", ")}`);
    const d = this.decisions().find((x) => x.decisionId === decisionId);
    if (!d) throw new Error(`decision ${decisionId} not found in the ledger`);
    if (this.outcomes().some((o) => o.decisionId === decisionId)) throw new Error(`decision ${decisionId} already has an outcome`);
    const outcome: Outcome = { decisionId, kind: kind as OutcomeKind, note, recordedAt: new Date().toISOString() };
    const r = applyOutcome(d, outcome, this.state);
    this.state = r.state;
    saveState(this.store, this.state);
    const result = { attribution: r.attribution, change: r.change };
    append(this.store.ledgerPath, "outcome", { decisionId, outcome, result });
    emit(this.store, "outcome.recorded", { decisionId, kind, errorClass: r.attribution.errorClass });
    return result;
  }

  verify() {
    return verifyLedger(this.store.ledgerPath);
  }

  ledger(): LedgerEntry[] {
    return readLedger(this.store.ledgerPath);
  }

  static reset(dir?: string): void {
    const store = openStore(dir);
    rmSync(store.dir, { recursive: true, force: true });
  }
}
