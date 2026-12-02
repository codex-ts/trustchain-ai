// Synthetic ERP world with a HIDDEN ground-truth process.
//
// Honesty note (also in README): every record here is generated. The engine
// never sees the latent vendor traits below; it sees only what a real ERP
// would hold (deliveries, notes, budgets, prices). The evaluation measures how
// well the engine recovers this known process from observable records, and
// how fast it adapts when we inject drift. It is not a claim about real-world
// purchase data.
import type {
  Budget,
  Contract,
  Delivery,
  OutcomeKind,
  PriceBenchmark,
  PurchaseRequest,
  Role,
  Vendor,
  VendorNote,
  World,
} from "../domain/types.js";
import { addDays, clamp, daysBetween, requestTotal, rng, sigmoid } from "../domain/util.js";

/** Hidden traits. Never exported to the engine. */
export interface LatentVendor {
  id: string;
  reliability: number;
  quality: number;
  priceBias: number;
  fraudProne: boolean;
  /** If set, reliability and quality fall to `driftTo` from this date. */
  driftFrom: string | null;
  driftTo: number;
  /** Whether site staff gossip about trouble before the drift shows in deliveries. */
  chatter: boolean;
}

export interface LabelledRequest {
  request: PurchaseRequest;
  /** What really happens if the purchase goes ahead. Hidden from the engine. */
  outcome: OutcomeKind;
}

export interface GeneratedWorld {
  /** Everything up to the end of the generated timeline. Slice with worldAsOf. */
  full: World;
  latent: LatentVendor[];
  history: LabelledRequest[];
  test: LabelledRequest[];
}

const CATALOG: Record<string, { sku: string; description: string; median: number; qty: [number, number] }[]> = {
  steel: [
    { sku: "STL-TMT-12", description: "TMT rebar 12mm (tonne)", median: 58000, qty: [2, 30] },
    { sku: "STL-ISMB-200", description: "ISMB 200 beam (tonne)", median: 64000, qty: [1, 15] },
  ],
  cement: [
    { sku: "CEM-OPC-53", description: "OPC 53 cement (bag)", median: 390, qty: [200, 3000] },
    { sku: "CEM-PPC", description: "PPC cement (bag)", median: 360, qty: [200, 3000] },
  ],
  electrical: [
    { sku: "ELE-CBL-4", description: "4 sq mm copper cable (100 m)", median: 5400, qty: [5, 80] },
    { sku: "ELE-MCB-32", description: "32A MCB", median: 420, qty: [20, 400] },
  ],
  it: [
    { sku: "IT-LAP-14", description: "14in business laptop", median: 72000, qty: [1, 25] },
    { sku: "IT-SW-24", description: "24-port managed switch", median: 31000, qty: [1, 8] },
  ],
  office: [
    { sku: "OFF-CHR", description: "Ergonomic chair", median: 9800, qty: [2, 40] },
    { sku: "OFF-A4", description: "A4 paper (box)", median: 1450, qty: [5, 120] },
  ],
  logistics: [
    { sku: "LOG-TRK-DAY", description: "16T truck hire (day)", median: 11500, qty: [1, 30] },
    { sku: "LOG-CRN-DAY", description: "25T crane hire (day)", median: 28000, qty: [1, 12] },
  ],
};

const CATEGORY_CC: Record<string, string> = {
  steel: "CC-SITE-A",
  cement: "CC-SITE-B",
  electrical: "CC-SITE-A",
  it: "CC-IT",
  office: "CC-ADMIN",
  logistics: "CC-LOG",
};

/** Named vendors. Scenario vendors have fixed traits so the demo is stable. */
const VENDOR_SEEDS: { name: string; category: string; fixed?: Partial<LatentVendor> & { sanctioned?: boolean; bankChangedDaysAgo?: number; tenureDays?: number } }[] = [
  { name: "Apex Steel Traders", category: "steel", fixed: { reliability: 0.96, quality: 0.97, priceBias: 1.0, driftFrom: "2026-11-24", driftTo: 0.45 } },
  { name: "Bharat Ispat Supply", category: "steel", fixed: { reliability: 0.9, quality: 0.93, priceBias: 1.02 } },
  { name: "Kaveri Metals", category: "steel" },
  { name: "Deccan Cement Co", category: "cement", fixed: { reliability: 0.94, quality: 0.95, priceBias: 0.98 } },
  { name: "Sahyadri Building Materials", category: "cement", fixed: { reliability: 0.93, quality: 0.94, priceBias: 1.01, driftFrom: "2026-10-12", driftTo: 0.4, chatter: true } },
  { name: "Ganga Cement Depot", category: "cement", fixed: { reliability: 0.62, quality: 0.7, priceBias: 1.05 } },
  { name: "Voltline Electricals", category: "electrical", fixed: { reliability: 0.93, quality: 0.94, priceBias: 1.0 } },
  { name: "Surya Power Systems", category: "electrical" },
  { name: "Lumen Wire Works", category: "electrical", fixed: { reliability: 0.88, quality: 0.6, priceBias: 0.93 } },
  { name: "Nimbus IT Solutions", category: "it", fixed: { reliability: 0.92, quality: 0.95, priceBias: 1.04, fraudProne: true, bankChangedDaysAgo: 6 } },
  { name: "Quantum Systems India", category: "it", fixed: { reliability: 0.95, quality: 0.96, priceBias: 1.01 } },
  { name: "Orion Tech Imports", category: "it", fixed: { sanctioned: true } },
  { name: "Comfort Office Furnishers", category: "office", fixed: { reliability: 0.93, quality: 0.92, priceBias: 1.0 } },
  { name: "Paperline Stationers", category: "office" },
  { name: "Meridian Freight", category: "logistics", fixed: { reliability: 0.9, quality: 0.96, priceBias: 1.0 } },
  { name: "Highway Haulers", category: "logistics" },
  { name: "Liftwell Cranes", category: "logistics", fixed: { reliability: 0.94, quality: 0.97, priceBias: 1.32 } },
  { name: "Fresh Start Supplies", category: "office", fixed: { tenureDays: 9, reliability: 0.75, quality: 0.8, priceBias: 1.1 } },
];

const NAMES = ["Asha Rao", "Vikram Shah", "Neha Iyer", "Rohan Das", "Priya Menon", "Arjun Nair", "Kavya Reddy", "Imran Khan"];
const ROLES: Role[] = ["staff", "staff", "staff", "manager", "manager", "director"];

const START = "2026-01-05";
export const TEST_START = "2026-10-01";
const END = "2026-11-28";
export const AS_OF = "2026-12-01";

function slug(name: string): string {
  return "V-" + name.split(" ").map((w) => w[0]).join("").toUpperCase() + "-" + name.length;
}

/** Latent reliability on a given date, after any drift. */
export function latentAt(v: LatentVendor, date: string): { reliability: number; quality: number } {
  if (v.driftFrom && date >= v.driftFrom) return { reliability: v.driftTo, quality: Math.min(v.quality, v.driftTo + 0.2) };
  return { reliability: v.reliability, quality: v.quality };
}

/** The hidden outcome process. */
function drawOutcome(r: () => number, v: LatentVendor, req: PurchaseRequest, benchmarkMedian: number, bankChangedAt: string | null): OutcomeKind {
  const { reliability, quality } = latentAt(v, req.date);
  const recentBank = bankChangedAt !== null && daysBetween(bankChangedAt, req.date) <= 30 && daysBetween(bankChangedAt, req.date) >= 0;
  if (v.fraudProne && recentBank && r() < 0.7) return "fraud";
  if (r() < (1 - quality) * 0.7) return "defective";
  const urgencyStress = req.urgency === "urgent" ? 0.05 : 0;
  if (r() < (1 - reliability) * 0.8 + urgencyStress) return "late";
  const unit = req.items[0]!.unitPrice;
  const dev = unit / benchmarkMedian - 1;
  if (dev > 0.18 && r() < sigmoid((dev - 0.18) * 20)) return "overpriced";
  return "good";
}

function noteFor(r: () => number, kind: "good" | "late" | "defective" | "drift"): string {
  const pick = (xs: string[]) => xs[Math.floor(r() * xs.length)]!;
  switch (kind) {
    case "good":
      return pick([
        "Delivery arrived on schedule and matched the PO.",
        "Material quality checked at site, no issues found.",
        "Responsive on calls, invoice matched the quote.",
        "Delivered a day early, site team happy.",
      ]);
    case "late":
      return pick([
        "Truck arrived two days after the promised date, site work held up.",
        "Supplier kept pushing the dispatch date, delivery was late again.",
        "Delay of almost a week, had to rearrange the pour schedule.",
      ]);
    case "defective":
      return pick([
        "Several units arrived damaged, raised a return.",
        "Quality inspection failed on part of the lot, rejected 12 pieces.",
        "Material did not meet spec, test certificate missing.",
      ]);
    case "drift":
      return pick([
        "Heard their main plant had a shutdown, dispatches may slip.",
        "Their account manager left, follow-ups are going unanswered.",
        "Last two dispatches were partial, they say stock is short.",
      ]);
  }
}

export function generateWorld(seed = 7): GeneratedWorld {
  const r = rng(seed);
  const between = (lo: number, hi: number) => lo + r() * (hi - lo);
  const int = (lo: number, hi: number) => Math.floor(between(lo, hi + 1));

  const vendors: Vendor[] = [];
  const latent: LatentVendor[] = [];
  for (const vs of VENDOR_SEEDS) {
    const id = slug(vs.name);
    const f = vs.fixed ?? {};
    const tenure = f.tenureDays ?? int(250, 1400);
    vendors.push({
      id,
      name: vs.name,
      category: vs.category,
      onboardedAt: addDays(AS_OF, -tenure),
      bankChangedAt: f.bankChangedDaysAgo !== undefined ? addDays(AS_OF, -f.bankChangedDaysAgo) : r() < 0.15 ? addDays(AS_OF, -int(120, 600)) : null,
      sanctioned: f.sanctioned ?? false,
    });
    latent.push({
      id,
      reliability: f.reliability ?? between(0.7, 0.97),
      quality: f.quality ?? between(0.75, 0.98),
      priceBias: f.priceBias ?? between(0.94, 1.15),
      fraudProne: f.fraudProne ?? false,
      driftFrom: f.driftFrom ?? null,
      driftTo: f.driftTo ?? 0,
      chatter: f.chatter ?? false,
    });
  }

  const benchmarks: PriceBenchmark[] = Object.values(CATALOG)
    .flat()
    .map((c) => ({ sku: c.sku, median: c.median, p90: Math.round(c.median * 1.14), samples: int(40, 300) }));

  const contracts: Contract[] = [];
  vendors.forEach((v, i) => {
    if (i % 3 === 0 && !v.sanctioned) {
      contracts.push({
        id: `CT-${String(contracts.length + 1).padStart(3, "0")}`,
        vendorId: v.id,
        ceiling: Math.round(between(15, 60)) * 100000,
        drawn: Math.round(between(2, 12)) * 100000,
        expires: i % 6 === 0 ? addDays(AS_OF, -int(5, 40)) : addDays(AS_OF, int(60, 400)),
      });
    }
  });

  const budgets: Budget[] = [
    { costCenter: "CC-SITE-A", owner: "Site A Projects", allocated: 42000000, spent: 25100000, committed: 6200000 },
    { costCenter: "CC-SITE-B", owner: "Site B Projects", allocated: 18000000, spent: 15900000, committed: 1500000 },
    { costCenter: "CC-IT", owner: "Information Technology", allocated: 9000000, spent: 4100000, committed: 900000 },
    { costCenter: "CC-ADMIN", owner: "Administration", allocated: 2500000, spent: 1350000, committed: 150000 },
    { costCenter: "CC-LOG", owner: "Logistics", allocated: 12000000, spent: 6800000, committed: 1100000 },
  ];

  // Requests across the timeline, each with its hidden outcome.
  const all: LabelledRequest[] = [];
  const deliveries: Delivery[] = [];
  const notes: VendorNote[] = [];
  const total = 1700;
  const span = daysBetween(START, END);
  const sortedDates = Array.from({ length: total }, () => addDays(START, int(0, span))).sort();
  const buyable = vendors.filter((v) => !v.sanctioned);

  sortedDates.forEach((date, n) => {
    const vendor = buyable[int(0, buyable.length - 1)]!;
    const lv = latent.find((l) => l.id === vendor.id)!;
    const items = CATALOG[vendor.category]!;
    const item = items[int(0, items.length - 1)]!;
    const unitPrice = Math.round(item.median * lv.priceBias * between(0.92, 1.1));
    const qty = int(item.qty[0], item.qty[1]);
    const name = NAMES[int(0, NAMES.length - 1)]!;
    const contract = contracts.find((c) => c.vendorId === vendor.id) ?? null;
    const request: PurchaseRequest = {
      id: `PR-${String(n + 1).padStart(5, "0")}`,
      date,
      requester: { id: `U-${NAMES.indexOf(name) + 1}`, name, role: ROLES[int(0, ROLES.length - 1)]! },
      vendorId: vendor.id,
      costCenter: CATEGORY_CC[vendor.category]!,
      category: vendor.category,
      items: [{ sku: item.sku, description: item.description, qty, unitPrice }],
      urgency: r() < 0.18 ? "urgent" : "normal",
      justification: `Replenishment for ${CATEGORY_CC[vendor.category]} as per plan.`,
      contractId: contract && r() < 0.6 ? contract.id : null,
      quoteAttached: r() < 0.88 ? true : r() < 0.5 ? false : null,
    };
    const outcome = drawOutcome(r, lv, request, item.median, vendor.bankChangedAt);
    all.push({ request, outcome });

    // Observable trail: deliveries and site notes, as an ERP would log them.
    const leadTime = int(4, 14);
    const promised = addDays(date, leadTime);
    const late = outcome === "late";
    const delivered = addDays(promised, late ? int(2, 9) : -int(0, 1));
    deliveries.push({ id: `DL-${request.id}`, poId: request.id, vendorId: vendor.id, promised, delivered, defective: outcome === "defective" });
    const noteKind = outcome === "late" ? "late" : outcome === "defective" ? "defective" : "good";
    if (r() < (noteKind === "good" ? 0.06 : 0.4)) {
      notes.push({ id: `NT-${notes.length + 1}`, vendorId: vendor.id, date: delivered, author: name, text: noteFor(r, noteKind) });
    }
    // Early-warning chatter before a drift shows up in delivery stats.
    if (lv.chatter && lv.driftFrom && date >= addDays(lv.driftFrom, -12) && date < addDays(lv.driftFrom, 20) && r() < 0.35) {
      notes.push({ id: `NT-${notes.length + 1}`, vendorId: vendor.id, date, author: name, text: noteFor(r, "drift") });
    }
  });

  const history = all.filter((x) => x.request.date < TEST_START);
  const test = all.filter((x) => x.request.date >= TEST_START);

  return {
    full: { seed, asOf: AS_OF, vendors, deliveries, budgets, benchmarks, contracts, notes },
    latent,
    history,
    test,
  };
}

/**
 * What the ERP knew on `date`: deliveries that had arrived and notes that had
 * been written by then. Budgets and contracts are snapshot values.
 */
export function worldAsOf(full: World, date: string): World {
  return {
    ...full,
    asOf: date,
    deliveries: full.deliveries.filter((d) => d.delivered < date),
    notes: full.notes.filter((n) => n.date < date),
  };
}

export function vendorByName(world: World, name: string) {
  const v = world.vendors.find((x) => x.name === name);
  if (!v) throw new Error(`vendor not found: ${name}`);
  return v;
}

export { requestTotal, clamp };
