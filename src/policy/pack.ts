// Policy packs are data, not code (the "skills as the extension point" idea
// from noodle): a company changes its rules by editing policies/*.json, and
// the pack is parsed and checked here, at the boundary.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

export interface PolicyPack {
  id: string;
  version: number;
  description: string;
  autoApproveLimit: number;
  quoteRequiredAbove: number;
  priceDeviationEscalate: number;
  newVendorDays: number;
  newVendorEscalateAbove: number;
  bankChangeDays: number;
  budgetBlockAbove: number;
  thresholds: { approveBelowRisk: number; rejectAboveRisk: number; minConfidence: number };
}

const here = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_PACK_PATH = join(here, "..", "..", "policies", "default.json");

function num(obj: Record<string, unknown>, key: string, lo: number, hi: number): number {
  const v = obj[key];
  if (typeof v !== "number" || !Number.isFinite(v) || v < lo || v > hi) {
    throw new Error(`policy pack field ${key} is ${JSON.stringify(v)}, outside ${lo}..${hi}`);
  }
  return v;
}

export function parsePack(raw: unknown): PolicyPack {
  if (!raw || typeof raw !== "object") throw new Error("policy pack is not an object");
  const o = raw as Record<string, unknown>;
  const t = o.thresholds as Record<string, unknown> | undefined;
  if (!t || typeof t !== "object") throw new Error("policy pack has no thresholds object");
  const pack: PolicyPack = {
    id: String(o.id ?? ""),
    version: num(o, "version", 1, 1e6),
    description: String(o.description ?? ""),
    autoApproveLimit: num(o, "autoApproveLimit", 0, 1e12),
    quoteRequiredAbove: num(o, "quoteRequiredAbove", 0, 1e12),
    priceDeviationEscalate: num(o, "priceDeviationEscalate", 0, 10),
    newVendorDays: num(o, "newVendorDays", 0, 3650),
    newVendorEscalateAbove: num(o, "newVendorEscalateAbove", 0, 1e12),
    bankChangeDays: num(o, "bankChangeDays", 0, 3650),
    budgetBlockAbove: num(o, "budgetBlockAbove", 0, 10),
    thresholds: {
      approveBelowRisk: num(t, "approveBelowRisk", 0, 1),
      rejectAboveRisk: num(t, "rejectAboveRisk", 0, 1),
      minConfidence: num(t, "minConfidence", 0, 1),
    },
  };
  if (!pack.id) throw new Error("policy pack has no id");
  if (pack.thresholds.approveBelowRisk >= pack.thresholds.rejectAboveRisk) {
    throw new Error("policy pack approveBelowRisk must be below rejectAboveRisk");
  }
  return pack;
}

export function loadPack(path = DEFAULT_PACK_PATH): PolicyPack {
  return parsePack(JSON.parse(readFileSync(path, "utf8")));
}
