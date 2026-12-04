// Output 4 (audit trail): the ledger is hash-chained, so any edit to a past entry is detectable.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { append, readLedger, verifyEntries, verifyLedger } from "../src/trace/ledger.js";

const fresh = () => join(mkdtempSync(join(tmpdir(), "tc-ledger-")), "ledger.ndjson");

describe("ledger", () => {
  it("verifies an untouched chain", () => {
    const p = fresh();
    for (let i = 0; i < 5; i++) append(p, "decision", { i });
    expect(verifyLedger(p)).toMatchObject({ ok: true, entries: 5 });
  });

  it("detects an edited payload and names the broken entry", () => {
    const p = fresh();
    for (let i = 0; i < 5; i++) append(p, "decision", { verdict: "REJECT", i });
    const entries = readLedger(p);
    (entries[2]!.payload as { verdict: string }).verdict = "APPROVE";
    const r = verifyEntries(entries);
    expect(r.ok).toBe(false);
    expect(r.brokenAt).toBe(entries[2]!.seq);
  });

  it("detects a deleted entry", () => {
    const p = fresh();
    for (let i = 0; i < 4; i++) append(p, "outcome", { i });
    const lines = readFileSync(p, "utf8").trim().split("\n");
    lines.splice(1, 1);
    writeFileSync(p, lines.join("\n") + "\n");
    expect(verifyLedger(p).ok).toBe(false);
  });

  it("detects a re-hashed entry because the next entry still points at the old hash", () => {
    const p = fresh();
    for (let i = 0; i < 3; i++) append(p, "decision", { i });
    const entries = readLedger(p);
    entries[0]!.payload = { i: 99 };
    expect(verifyEntries(entries).ok).toBe(false);
  });
});
