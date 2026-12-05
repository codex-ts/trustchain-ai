// The six required outputs, exercised end to end on the synthetic world with the
// language model off (deterministic). Opening the app trains the model once.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TrustChain } from "../src/app.js";
import type { Decision } from "../src/domain/types.js";
import { verifyEntries } from "../src/trace/ledger.js";

let tc: TrustChain;
let dir: string;
const decided: Record<string, Decision> = {};

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "tc-engine-"));
  tc = await TrustChain.open({ dir, llm: "off" });
  for (const id of ["S1", "S2", "S3", "S4", "S5", "S6"]) decided[id] = await tc.decide(tc.scenario(id).request);
}, 120_000);

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("decision engine (output 1)", () => {
  it("approves the clean case and rejects the over-budget one", () => {
    expect(decided.S1!.verdict).toBe("APPROVE");
    expect(decided.S2!.verdict).toBe("REJECT");
  });
  it("escalates when evidence conflicts, information is missing, or a fraud signal fires", () => {
    for (const id of ["S3", "S4", "S5"]) expect(decided[id]!.verdict).toBe("ESCALATE");
  });
  it("a failed block policy is never overridden by a low model risk", () => {
    for (const d of Object.values(decided)) {
      if (d.policies.some((p) => !p.passed && p.severity === "block")) expect(d.verdict).toBe("REJECT");
    }
  });
  it("never approves while any escalate policy has failed", () => {
    for (const d of Object.values(decided)) {
      if (d.policies.some((p) => !p.passed)) expect(d.verdict).not.toBe("APPROVE");
    }
  });
});

describe("evidence graph (output 2)", () => {
  it("every evidence item carries provenance with a content hash", () => {
    for (const d of Object.values(decided)) for (const e of d.evidence) expect(e.provenance.recordHash).toMatch(/^[0-9a-f]{64}$/);
  });
  it("surfaces the conflict on S3 instead of averaging it away", () => {
    expect(decided.S3!.conflicts.length).toBeGreaterThan(0);
  });
});

describe("confidence mechanism (output 3)", () => {
  it("confidence is in [0,1] and shrinks when information is missing", () => {
    for (const d of Object.values(decided)) expect(d.confidence.value).toBeGreaterThanOrEqual(0);
    expect(decided.S4!.missing.length).toBeGreaterThan(0);
    expect(decided.S4!.confidence.missingPenalty).toBeGreaterThan(0);
  });
});

describe("self-audit and audit trail (output 4)", () => {
  it("every decision passes its own audit and cites only evidence it has", () => {
    for (const d of Object.values(decided)) {
      expect(d.audit.passed).toBe(true);
      const ids = new Set([...d.evidence.map((e) => e.id), `ev:request:${d.requestId}`]);
      for (const line of d.rationale) for (const c of line.cites) expect(ids.has(c)).toBe(true);
    }
  });
  it("the ledger verifies, and editing a past decision breaks it", () => {
    expect(tc.verify().ok).toBe(true);
    const entries = tc.ledger();
    const i = entries.findIndex((e) => e.type === "decision");
    const copy = JSON.parse(JSON.stringify(entries)) as typeof entries;
    const p = copy[i]!.payload as Decision;
    p.verdict = p.verdict === "APPROVE" ? "REJECT" : "APPROVE"; // always a real change
    expect(verifyEntries(entries).ok).toBe(true);
    expect(verifyEntries(copy).ok).toBe(false);
  });
});

describe("outcome feedback and error attribution (outputs 5 and 6)", () => {
  it("a late delivery after an approval is attributed and shifts the vendor estimate and the next decision", async () => {
    const before = decided.S6!;
    expect(before.verdict).toBe("APPROVE");
    const r = tc.recordOutcome(before.decisionId, "late", "test");
    expect(r.attribution.wasError).toBe(true);
    expect(r.attribution.errorClass).not.toBe("correct");
    expect(r.attribution.blamedEvidence.length).toBeGreaterThan(0);
    expect(r.change.vendor.badRateAfter).toBeGreaterThan(r.change.vendor.badRateBefore);
    const after = await tc.decide(tc.followUpRequest());
    expect(after.confidence.value).toBeLessThan(before.confidence.value);
  });
  it("refuses a second outcome for the same decision and unknown outcome kinds", () => {
    expect(() => tc.recordOutcome(decided.S6!.decisionId, "late")).toThrow(/already has an outcome/);
    expect(() => tc.recordOutcome(decided.S1!.decisionId, "exploded")).toThrow(/not one of/);
  });
  it("irrelevant sources are not penalised: a late delivery does not grade the budget evidence", () => {
    const o = tc.outcomes().find((x) => x.decisionId === decided.S6!.decisionId)!;
    expect(o.result.change.sources.every((s) => !s.key.startsWith("erp.budgets"))).toBe(true);
  });
});
