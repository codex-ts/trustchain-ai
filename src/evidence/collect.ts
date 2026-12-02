// Evidence collectors: each reads specific ERP records and states one claim
// with its provenance (the exact record ids and a hash of those records).
// Pure functions: same request + world + state => same evidence.
import type {
  Evidence,
  EvidenceSource,
  EvidenceSubject,
  FeatureName,
  FeatureVector,
  MissingInfo,
  PurchaseRequest,
  Stance,
  World,
} from "../domain/types.js";
import { FEATURE_NAMES } from "../domain/types.js";
import { clamp, daysBetween, formatInr, hashRecords, requestTotal, round } from "../domain/util.js";
import type { PolicyPack } from "../policy/pack.js";
import { decayed, vendorPosteriorBad, type LearnerState } from "../engine/state.js";
import type { NoteExtraction } from "./notes.js";

export const DELIVERY_WINDOW_DAYS = 120;
export const NOTES_WINDOW_DAYS = 45;

export interface Gathered {
  evidence: Evidence[];
  features: FeatureVector;
  missing: MissingInfo[];
}

function ev(
  id: string,
  subject: EvidenceSubject,
  claim: string,
  stance: Stance,
  strength: number,
  source: EvidenceSource,
  records: { id: string }[] | unknown[],
  recordIds: string[],
  observedAt: string,
  extractor = "rule:collector-v1",
): Evidence {
  return {
    id,
    subject,
    claim,
    stance,
    strength: round(clamp(strength, 0, 1)),
    provenance: { source, recordIds, observedAt, extractor, recordHash: hashRecords(records as unknown[]) },
  };
}

/** Records a collector read, looked up again by the auditor to re-check hashes. */
export function recordsFor(world: World, req: PurchaseRequest, source: EvidenceSource, ids: string[]): unknown[] {
  const pick = <T,>(xs: T[], key: (x: T) => string) => ids.map((id) => xs.find((x) => key(x) === id)).filter((x) => x !== undefined);
  switch (source) {
    case "erp.budgets":
      return pick(world.budgets, (b) => b.costCenter);
    case "erp.vendors":
      return pick(world.vendors, (v) => v.id);
    case "erp.deliveries":
      return pick(world.deliveries, (d) => d.id);
    case "erp.benchmarks":
      return pick(world.benchmarks, (b) => b.sku);
    case "erp.contracts":
      return pick(world.contracts, (c) => c.id);
    case "erp.notes":
      return pick(world.notes, (n) => n.id);
    case "request":
      return ids.includes(req.id) ? [req] : [];
    case "trustchain.ledger":
      return [];
  }
}

export function gather(req: PurchaseRequest, world: World, state: LearnerState, pack: PolicyPack, notes: NoteExtraction): Gathered {
  const evidence: Evidence[] = [];
  const missing: MissingInfo[] = [];
  const values = Object.fromEntries(FEATURE_NAMES.map((f) => [f, 0])) as Record<FeatureName, number>;
  const sources = Object.fromEntries(FEATURE_NAMES.map((f) => [f, [] as string[]])) as Record<FeatureName, string[]>;
  const total = requestTotal(req.items);
  const asOf = world.asOf;
  const vendor = world.vendors.find((v) => v.id === req.vendorId);
  const reqEvidenceId = `ev:request:${req.id}`;

  // The request itself is evidence for amount and urgency.
  evidence.push(
    ev(reqEvidenceId, "documentation", `Request ${req.id} asks for ${formatInr(total)} from ${vendor?.name ?? req.vendorId} (${req.urgency}).`, "neutral", 0.1, "request", [req], [req.id], req.date),
  );
  values.amountLog = Math.log10(Math.max(1, total)) / 7;
  sources.amountLog.push(reqEvidenceId);
  values.urgent = req.urgency === "urgent" ? 1 : 0;
  sources.urgent.push(reqEvidenceId);

  // Budget.
  const budget = world.budgets.find((b) => b.costCenter === req.costCenter);
  if (budget) {
    const util = (budget.spent + budget.committed + total) / budget.allocated;
    const left = budget.allocated - budget.spent - budget.committed;
    const id = `ev:budget:${budget.costCenter}`;
    const stance: Stance = util > 1 ? "opposes" : util > 0.9 ? "neutral" : "supports";
    evidence.push(
      ev(id, "budget", `${budget.costCenter} has ${formatInr(left)} left; this request would take it to ${Math.round(util * 100)}% of budget.`, stance, util > 1 ? 1 : util > 0.9 ? 0.4 : 0.6, "erp.budgets", [budget], [budget.costCenter], asOf),
    );
    values.budgetUtilisation = util;
    sources.budgetUtilisation.push(id);
  } else {
    missing.push({ field: "budget", why: `No budget found for cost centre ${req.costCenter}.`, penalty: 0.2 });
  }

  // Vendor identity.
  if (vendor) {
    const tenure = daysBetween(vendor.onboardedAt, asOf);
    const id = `ev:vendor:${vendor.id}`;
    if (vendor.sanctioned) {
      evidence.push(ev(id, "vendor.identity", `${vendor.name} is on the sanctioned-vendor list.`, "opposes", 1, "erp.vendors", [vendor], [vendor.id], asOf));
    } else if (tenure < pack.newVendorDays) {
      evidence.push(ev(id, "vendor.identity", `${vendor.name} was onboarded ${tenure} days ago.`, "opposes", 0.5, "erp.vendors", [vendor], [vendor.id], asOf));
    } else {
      evidence.push(ev(id, "vendor.identity", `${vendor.name} has been an approved vendor for ${tenure} days.`, "supports", 0.3, "erp.vendors", [vendor], [vendor.id], asOf));
    }
    values.vendorTenure = Math.log10(Math.max(1, tenure)) / 3;
    sources.vendorTenure.push(id);
    if (vendor.bankChangedAt) {
      const since = daysBetween(vendor.bankChangedAt, asOf);
      if (since >= 0 && since <= pack.bankChangeDays) {
        const bid = `ev:bank:${vendor.id}`;
        evidence.push(ev(bid, "vendor.identity", `${vendor.name} changed bank details ${since} days ago.`, "opposes", 0.8, "erp.vendors", [vendor], [vendor.id], asOf));
        values.bankChangeRecent = 1;
        sources.bankChangeRecent.push(bid);
      }
    }
    if (!sources.bankChangeRecent.length) sources.bankChangeRecent.push(id);
  } else {
    missing.push({ field: "vendor", why: `Vendor ${req.vendorId} is not in the vendor master.`, penalty: 0.3 });
  }

  // Delivery and quality record.
  const recent = world.deliveries.filter((d) => d.vendorId === req.vendorId && daysBetween(d.delivered, asOf) <= DELIVERY_WINDOW_DAYS);
  if (recent.length >= 3) {
    const onTime = recent.filter((d) => d.delivered <= d.promised).length / recent.length;
    const defects = recent.filter((d) => d.defective).length / recent.length;
    const did = `ev:delivery:${req.vendorId}`;
    const qid = `ev:quality:${req.vendorId}`;
    const ids = recent.map((d) => d.id);
    evidence.push(
      ev(did, "vendor.delivery", `${Math.round(onTime * 100)}% of ${recent.length} deliveries in the last ${DELIVERY_WINDOW_DAYS} days were on time.`, onTime >= 0.88 ? "supports" : onTime < 0.78 ? "opposes" : "neutral", Math.abs(onTime - 0.83) * 3, "erp.deliveries", recent, ids, asOf),
    );
    evidence.push(
      ev(qid, "vendor.quality", `${Math.round(defects * 100)}% of ${recent.length} recent deliveries had defects.`, defects <= 0.06 ? "supports" : defects >= 0.15 ? "opposes" : "neutral", Math.abs(defects - 0.1) * 4, "erp.deliveries", recent, ids, asOf),
    );
    values.onTimeRate = onTime;
    values.defectRate = defects;
    sources.onTimeRate.push(did);
    sources.defectRate.push(qid);
  } else {
    values.onTimeRate = 0.85;
    values.defectRate = 0.1;
    sources.onTimeRate.push("prior");
    sources.defectRate.push("prior");
    missing.push({ field: "delivery history", why: `Only ${recent.length} deliveries from this vendor in the last ${DELIVERY_WINDOW_DAYS} days; using a prior.`, penalty: 0.15 });
  }

  // Price against benchmark (first line item drives the deviation).
  const line = req.items[0]!;
  const bench = world.benchmarks.find((b) => b.sku === line.sku);
  if (bench) {
    const dev = line.unitPrice / bench.median - 1;
    const id = `ev:price:${line.sku}`;
    const stance: Stance = dev <= 0.06 ? "supports" : dev > 0.15 ? "opposes" : "neutral";
    evidence.push(
      ev(id, "price", `Unit price ${formatInr(line.unitPrice)} is ${dev >= 0 ? Math.round(dev * 100) + "% above" : Math.round(-dev * 100) + "% below"} the ${line.sku} median of ${formatInr(bench.median)}.`, stance, Math.min(1, Math.abs(dev) * 3 + 0.2), "erp.benchmarks", [bench], [bench.sku], asOf),
    );
    values.priceDeviation = dev;
    sources.priceDeviation.push(id);
  } else {
    sources.priceDeviation.push("prior");
    missing.push({ field: "price benchmark", why: `No benchmark for ${line.sku}; price cannot be checked.`, penalty: 0.1 });
  }

  // Contract.
  if (req.contractId) {
    const c = world.contracts.find((x) => x.id === req.contractId);
    const id = `ev:contract:${req.contractId}`;
    if (!c || c.vendorId !== req.vendorId) {
      missing.push({ field: "contract", why: `Contract ${req.contractId} is not on file for this vendor.`, penalty: 0.1 });
    } else if (c.expires < req.date) {
      evidence.push(ev(id, "contract", `Contract ${c.id} expired on ${c.expires}.`, "opposes", 0.7, "erp.contracts", [c], [c.id], asOf));
    } else if (c.drawn + total > c.ceiling) {
      evidence.push(ev(id, "contract", `Contract ${c.id} has ${formatInr(c.ceiling - c.drawn)} headroom, less than this request.`, "opposes", 0.7, "erp.contracts", [c], [c.id], asOf));
    } else {
      evidence.push(ev(id, "contract", `Contract ${c.id} covers this purchase with ${formatInr(c.ceiling - c.drawn - total)} headroom left after it.`, "supports", 0.5, "erp.contracts", [c], [c.id], asOf));
    }
  }

  // Documentation.
  if (req.quoteAttached === null) {
    missing.push({ field: "quotation", why: "The quotation field was left blank, so it is unknown whether a quote exists.", penalty: 0.15 });
  } else {
    evidence.push(
      ev(
        `ev:quote:${req.id}`,
        "documentation",
        req.quoteAttached ? "A written quotation is attached." : "No written quotation is attached.",
        req.quoteAttached ? "supports" : total > pack.quoteRequiredAbove ? "opposes" : "neutral",
        req.quoteAttached ? 0.3 : 0.5,
        "request",
        [req],
        [req.id],
        req.date,
      ),
    );
  }

  // Site notes, read by the configured extractor.
  const recentNotes = world.notes.filter((n) => n.vendorId === req.vendorId && daysBetween(n.date, asOf) <= NOTES_WINDOW_DAYS);
  const signals = notes.signals.filter((s) => recentNotes.some((n) => n.id === s.noteId));
  // One net reading per subject: recent warnings count most (half-life 15 days),
  // praise counts half. Only a clear net signal becomes evidence.
  const recency = (noteId: string) => {
    const n = recentNotes.find((x) => x.id === noteId);
    return n ? 0.5 ** (Math.max(0, daysBetween(n.date, asOf)) / 15) : 0;
  };
  let net = 0;
  for (const subject of ["vendor.delivery", "vendor.quality"] as const) {
    const group = signals.filter((s) => s.subject === subject && s.stance !== "neutral");
    if (!group.length) continue;
    const score = group.reduce((a, s) => a + (s.stance === "opposes" ? 1 : -0.5) * s.strength * recency(s.noteId), 0);
    net += score;
    const stance: Stance = score >= 0.45 ? "opposes" : score <= -0.25 ? "supports" : "neutral";
    if (stance === "neutral") continue;
    const used = group.filter((s) => s.stance === stance);
    const ids = used.map((s) => s.noteId);
    const records = recentNotes.filter((n) => ids.includes(n.id)).sort((a, b) => (a.date < b.date ? 1 : -1));
    const what = subject === "vendor.delivery" ? "delivery" : "quality";
    const id = `ev:notes:${req.vendorId}:${what}`;
    evidence.push(
      ev(
        id,
        subject,
        `${used.length} recent site note${used.length > 1 ? "s" : ""} ${stance === "opposes" ? "warn about" : "praise"} ${what}; latest (${records[0]?.date ?? ""}): "${records[0]?.text ?? ""}"`,
        stance,
        stance === "opposes" ? Math.min(1, score / 1.2) : 0.3,
        "erp.notes",
        records,
        ids,
        asOf,
        notes.extractor,
      ),
    );
    sources.notesNegativity.push(id);
  }
  values.notesNegativity = clamp(net, -0.5, 2);
  if (!sources.notesNegativity.length) sources.notesNegativity.push("prior");

  // The engine's own track record with this vendor (feedback loop).
  const post = vendorPosteriorBad(state, req.vendorId, asOf);
  const tid = `ev:track:${req.vendorId}`;
  const counts = state.vendors[req.vendorId] ?? { alpha: 0, beta: 0 };
  const now = decayed(counts, asOf);
  evidence.push({
    id: tid,
    subject: "track-record",
    claim: `Recency-weighted known outcomes for this vendor: ${now.alpha.toFixed(1)} bad vs ${now.beta.toFixed(1)} good; estimated bad-outcome rate ${Math.round(post.mean * 100)}% (base rate ${Math.round(state.priorBadRate * 100)}%).`,
    stance: post.mean > state.priorBadRate * 1.5 ? "opposes" : post.mean < state.priorBadRate * 0.75 ? "supports" : "neutral",
    strength: round(clamp(Math.abs(post.mean - state.priorBadRate) * 4, 0.05, 1)),
    provenance: { source: "trustchain.ledger", recordIds: [req.vendorId], observedAt: asOf, extractor: "rule:beta-posterior-v1", recordHash: hashRecords([counts]) },
  });
  values.vendorPosteriorBad = post.mean;
  sources.vendorPosteriorBad.push(tid);

  return { evidence, features: { values, sources }, missing };
}
