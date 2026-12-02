// Curated demo cases on top of the generated world. Each shows one capability.
// Records a scenario adds to the world (site notes) are marked "scenario" in
// their author field so nobody mistakes them for generated history.
import type { PurchaseRequest, VendorNote, World } from "../domain/types.js";
import { AS_OF, vendorByName } from "./generate.js";

export interface Scenario {
  id: string;
  title: string;
  shows: string;
  request: PurchaseRequest;
  /** For the learning demo: the outcome to record, and the follow-up case to re-decide. */
  outcomeToRecord?: { kind: "late" | "defective" | "fraud" | "overpriced" | "good"; note: string };
}

export interface ScenarioPack {
  world: World;
  scenarios: Scenario[];
}

function req(id: string, world: World, vendor: string, p: Partial<PurchaseRequest> & Pick<PurchaseRequest, "items">): PurchaseRequest {
  const v = vendorByName(world, vendor);
  const cc: Record<string, string> = { steel: "CC-SITE-A", cement: "CC-SITE-B", electrical: "CC-SITE-A", it: "CC-IT", office: "CC-ADMIN", logistics: "CC-LOG" };
  return {
    id,
    date: AS_OF,
    requester: { id: "U-2", name: "Vikram Shah", role: "manager" },
    vendorId: v.id,
    costCenter: cc[v.category]!,
    category: v.category,
    urgency: "normal",
    justification: "Planned purchase.",
    contractId: null,
    quoteAttached: true,
    ...p,
  };
}

export function buildScenarios(base: World): ScenarioPack {
  const bharat = vendorByName(base, "Bharat Ispat Supply");
  const injected: VendorNote[] = [
    { id: "NT-S1", vendorId: bharat.id, date: "2026-11-26", author: "scenario: Site A engineer", text: "Truck arrived two days after the promised date, site work held up." },
    { id: "NT-S2", vendorId: bharat.id, date: "2026-11-28", author: "scenario: Site A engineer", text: "Last two dispatches were partial, they say stock is short." },
    { id: "NT-S3", vendorId: bharat.id, date: "2026-11-29", author: "scenario: stores", text: "Supplier kept pushing the dispatch date, delivery was late again." },
  ];
  const world: World = { ...base, notes: [...base.notes, ...injected] };

  const scenarios: Scenario[] = [
    {
      id: "S1",
      title: "Routine purchase, clean record",
      shows: "A confident APPROVE with every claim traced to a record.",
      request: req("PR-DEMO-01", world, "Quantum Systems India", {
        items: [{ sku: "IT-SW-24", description: "24-port managed switch", qty: 3, unitPrice: 30800 }],
        justification: "Network refresh for the Site B office.",
      }),
    },
    {
      id: "S2",
      title: "Cost centre over budget",
      shows: "A deterministic guardrail: the hard budget rule forces REJECT whatever the model thinks.",
      request: req("PR-DEMO-02", world, "Deccan Cement Co", {
        items: [{ sku: "CEM-OPC-53", description: "OPC 53 cement (bag)", qty: 3000, unitPrice: 385 }],
        justification: "Slab casting, floors 7 to 9.",
      }),
    },
    {
      id: "S3",
      title: "Good statistics, worrying site notes",
      shows: "Conflicting evidence is surfaced, not averaged away, and lowers confidence.",
      request: req("PR-DEMO-03", world, "Bharat Ispat Supply", {
        items: [{ sku: "STL-TMT-12", description: "TMT rebar 12mm (tonne)", qty: 6, unitPrice: 59000 }],
        justification: "Column reinforcement, tower B.",
      }),
    },
    {
      id: "S4",
      title: "Quotation field left blank",
      shows: "Missing information is named, costs confidence, and triggers a policy.",
      request: req("PR-DEMO-04", world, "Comfort Office Furnishers", {
        items: [{ sku: "OFF-CHR", description: "Ergonomic chair", qty: 30, unitPrice: 9800 }],
        quoteAttached: null,
        justification: "Chairs for the new design team.",
      }),
    },
    {
      id: "S5",
      title: "Vendor changed bank details last week",
      shows: "A fraud pattern caught by policy, with the evidence that triggered it.",
      request: req("PR-DEMO-05", world, "Nimbus IT Solutions", {
        items: [{ sku: "IT-LAP-14", description: "14in business laptop", qty: 8, unitPrice: 74500 }],
        justification: "Laptops for new joiners.",
      }),
    },
    {
      id: "S6",
      title: "Trusted vendor, then a bad delivery",
      shows: "Outcome feedback: record what happened, see the error attributed, and watch the next similar case's confidence change.",
      request: req("PR-DEMO-06", world, "Apex Steel Traders", {
        items: [{ sku: "STL-TMT-12", description: "TMT rebar 12mm (tonne)", qty: 10, unitPrice: 57800 }],
        justification: "Raft foundation, tower C.",
      }),
      outcomeToRecord: { kind: "late", note: "Delivered 6 days late; the raft pour slipped a week." },
    },
  ];
  return { world, scenarios };
}

/** The follow-up to S6: a similar order from the same vendor a few days later. */
export function followUp(world: World): PurchaseRequest {
  return req("PR-DEMO-07", world, "Apex Steel Traders", {
    items: [{ sku: "STL-TMT-12", description: "TMT rebar 12mm (tonne)", qty: 9, unitPrice: 57900 }],
    justification: "Raft foundation, tower D.",
  });
}
