import { describe, expect, it } from "vitest";
import { canonicalJson, hashRecords, percentile, rng } from "../src/domain/util.js";
import { auc, brier, ece } from "../src/eval/run.js";

describe("util", () => {
  it("canonicalJson ignores key order at every depth", () => {
    expect(canonicalJson({ a: 1, b: { c: 2, d: 3 } })).toBe(canonicalJson({ b: { d: 3, c: 2 }, a: 1 }));
  });
  it("hashRecords does not depend on record order", () => {
    const a = [{ id: 1 }, { id: 2 }, { id: 3 }];
    expect(hashRecords(a)).toBe(hashRecords([...a].reverse()));
    expect(hashRecords(a)).not.toBe(hashRecords([{ id: 1 }, { id: 2 }]));
  });
  it("rng is deterministic per seed", () => {
    const x = rng(7), y = rng(7), z = rng(8);
    expect([x(), x(), x()]).toEqual([y(), y(), y()]);
    expect(rng(7)()).not.toBe(z());
  });
  it("percentile picks nearest rank", () => {
    expect(percentile([1, 2, 3, 4, 5], 50)).toBe(3);
    expect(percentile([], 95)).toBe(0);
  });
});

describe("eval metrics", () => {
  it("auc is 1 for perfect ranking, 0.5 for ties, null without both classes", () => {
    expect(auc([{ risk: 0.9, bad: true }, { risk: 0.1, bad: false }])).toBe(1);
    expect(auc([{ risk: 0.5, bad: true }, { risk: 0.5, bad: false }])).toBe(0.5);
    expect(auc([{ risk: 0.5, bad: true }])).toBeNull();
  });
  it("brier is 0 for certain correct predictions", () => {
    expect(brier([{ risk: 1, bad: true }, { risk: 0, bad: false }])).toBe(0);
  });
  it("ece is 0 when stated risk equals observed rate", () => {
    const pairs = [...Array(5).fill({ risk: 0.2, bad: true }), ...Array(20).fill({ risk: 0.2, bad: false })];
    expect(ece(pairs)).toBeCloseTo(0, 5);
  });
});
