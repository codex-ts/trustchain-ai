// Deterministic guardrails. A failed "block" policy forces REJECT; a failed
// "escalate" policy forces ESCALATE. The model's risk score cannot override
// either (checked again, independently, by the self-audit).
import type { Evidence, PolicyResult, PurchaseRequest, World } from "../domain/types.js";
import { daysBetween, formatInr, requestTotal } from "../domain/util.js";
import type { PolicyPack } from "./pack.js";

export function evaluatePolicies(req: PurchaseRequest, world: World, evidence: Evidence[], pack: PolicyPack): PolicyResult[] {
  const total = requestTotal(req.items);
  const vendor = world.vendors.find((v) => v.id === req.vendorId);
  const has = (id: string) => (evidence.some((e) => e.id === id) ? [id] : []);
  const results: PolicyResult[] = [];

  results.push({
    policyId: "P1-sanctioned-vendor",
    title: "Vendor must not be sanctioned",
    severity: "block",
    passed: !(vendor?.sanctioned ?? false),
    detail: vendor?.sanctioned ? `${vendor.name} is sanctioned.` : "Vendor is not on the sanctioned list.",
    evidenceIds: has(`ev:vendor:${req.vendorId}`),
  });

  const budget = world.budgets.find((b) => b.costCenter === req.costCenter);
  const util = budget ? (budget.spent + budget.committed + total) / budget.allocated : 0;
  results.push({
    policyId: "P2-budget",
    title: `Purchase must fit the cost centre budget (up to ${Math.round(pack.budgetBlockAbove * 100)}%)`,
    severity: "block",
    passed: util <= pack.budgetBlockAbove,
    detail: budget ? `Budget use after this request: ${Math.round(util * 100)}%.` : "No budget on file.",
    evidenceIds: has(`ev:budget:${req.costCenter}`),
  });

  results.push({
    policyId: "P3-auto-approve-limit",
    title: `Automatic approval only up to ${formatInr(pack.autoApproveLimit)}`,
    severity: "escalate",
    passed: total <= pack.autoApproveLimit,
    detail: `Request total ${formatInr(total)}.`,
    evidenceIds: has(`ev:request:${req.id}`),
  });

  results.push({
    policyId: "P4-quotation",
    title: `Written quotation required above ${formatInr(pack.quoteRequiredAbove)}`,
    severity: "escalate",
    passed: total <= pack.quoteRequiredAbove || req.quoteAttached === true,
    detail: req.quoteAttached === true ? "Quotation attached." : req.quoteAttached === false ? "No quotation attached." : "Quotation field blank.",
    evidenceIds: has(`ev:quote:${req.id}`),
  });

  const bankDays = vendor?.bankChangedAt ? daysBetween(vendor.bankChangedAt, world.asOf) : null;
  const bankRecent = bankDays !== null && bankDays >= 0 && bankDays <= pack.bankChangeDays;
  results.push({
    policyId: "P5-bank-change",
    title: `Bank details changed in the last ${pack.bankChangeDays} days need a call-back check`,
    severity: "escalate",
    passed: !bankRecent,
    detail: bankRecent ? `Bank details changed ${bankDays} days ago.` : "No recent bank detail change.",
    evidenceIds: has(`ev:bank:${req.vendorId}`),
  });

  if (req.contractId) {
    const c = world.contracts.find((x) => x.id === req.contractId);
    const ok = !!c && c.vendorId === req.vendorId && c.expires >= req.date && c.drawn + total <= c.ceiling;
    results.push({
      policyId: "P6-contract",
      title: "A referenced contract must be valid and have headroom",
      severity: "escalate",
      passed: ok,
      detail: !c ? "Contract not found." : c.expires < req.date ? `Contract expired ${c.expires}.` : c.drawn + total > c.ceiling ? "Contract ceiling exceeded." : "Contract valid with headroom.",
      evidenceIds: has(`ev:contract:${req.contractId}`),
    });
  }

  const tenure = vendor ? daysBetween(vendor.onboardedAt, world.asOf) : 0;
  results.push({
    policyId: "P7-new-vendor",
    title: `Vendors newer than ${pack.newVendorDays} days need review above ${formatInr(pack.newVendorEscalateAbove)}`,
    severity: "escalate",
    passed: !(tenure < pack.newVendorDays && total > pack.newVendorEscalateAbove),
    detail: `Vendor tenure ${tenure} days, request ${formatInr(total)}.`,
    evidenceIds: has(`ev:vendor:${req.vendorId}`),
  });

  const line = req.items[0]!;
  const bench = world.benchmarks.find((b) => b.sku === line.sku);
  const dev = bench ? line.unitPrice / bench.median - 1 : 0;
  results.push({
    policyId: "P8-price-ceiling",
    title: `Unit price more than ${Math.round(pack.priceDeviationEscalate * 100)}% above benchmark needs review`,
    severity: "escalate",
    passed: dev <= pack.priceDeviationEscalate,
    detail: bench ? `Unit price is ${Math.round(dev * 100)}% versus the benchmark median.` : "No benchmark.",
    evidenceIds: has(`ev:price:${line.sku}`),
  });

  return results;
}
