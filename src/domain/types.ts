// The domain model. Every other file speaks these types; raw JSON is parsed
// into them at the boundary (src/domain/parse.ts) and trusted inside.
//
// The world is a small, synthetic ERP: vendors, budgets, price benchmarks,
// contracts, deliveries and free-text notes. A PurchaseRequest is the thing
// the engine decides on.

export type Verdict = "APPROVE" | "REJECT" | "ESCALATE";
export type Stance = "supports" | "opposes" | "neutral";
export type Role = "staff" | "manager" | "director" | "cfo";
export type Urgency = "normal" | "urgent";

export interface LineItem {
  sku: string;
  description: string;
  qty: number;
  unitPrice: number;
}

export interface PurchaseRequest {
  id: string;
  /** ISO date (yyyy-mm-dd) the request was raised. */
  date: string;
  requester: { id: string; name: string; role: Role };
  vendorId: string;
  costCenter: string;
  category: string;
  items: LineItem[];
  urgency: Urgency;
  justification: string;
  /** Contract the request draws on, if any. */
  contractId: string | null;
  /** Whether a written quotation is attached. Null = the field was not filled in. */
  quoteAttached: boolean | null;
}

export interface Vendor {
  id: string;
  name: string;
  category: string;
  /** ISO date the vendor was onboarded. */
  onboardedAt: string;
  /** ISO date the vendor's bank details last changed, or null. */
  bankChangedAt: string | null;
  sanctioned: boolean;
}

export interface Delivery {
  id: string;
  poId: string;
  vendorId: string;
  /** ISO date the delivery was promised. */
  promised: string;
  /** ISO date the delivery arrived. */
  delivered: string;
  defective: boolean;
}

export interface Budget {
  costCenter: string;
  owner: string;
  allocated: number;
  spent: number;
  committed: number;
}

export interface PriceBenchmark {
  sku: string;
  median: number;
  p90: number;
  samples: number;
}

export interface Contract {
  id: string;
  vendorId: string;
  ceiling: number;
  drawn: number;
  /** ISO date the contract expires. */
  expires: string;
}

export interface VendorNote {
  id: string;
  vendorId: string;
  date: string;
  author: string;
  text: string;
}

/** The ERP snapshot the engine reads from. Read-only to the engine. */
export interface World {
  seed: number;
  /** "Today" for this snapshot (ISO date). */
  asOf: string;
  vendors: Vendor[];
  deliveries: Delivery[];
  budgets: Budget[];
  benchmarks: PriceBenchmark[];
  contracts: Contract[];
  notes: VendorNote[];
}

/** Where a piece of evidence came from. Every claim the engine makes points here. */
export interface Provenance {
  /** The ERP table or service the evidence was read from. */
  source: EvidenceSource;
  /** The exact record ids read. */
  recordIds: string[];
  /** As-of date of the data. */
  observedAt: string;
  /** Which extractor produced the claim: deterministic code or a named model. */
  extractor: string;
  /** sha256 of the canonical JSON of the records read, so the claim can be re-checked. */
  recordHash: string;
}

export type EvidenceSource =
  | "erp.budgets"
  | "erp.vendors"
  | "erp.deliveries"
  | "erp.benchmarks"
  | "erp.contracts"
  | "erp.notes"
  | "request"
  /** The engine's own record of outcomes for past decisions. */
  | "trustchain.ledger";

export interface Evidence {
  id: string;
  /** What the evidence is about: groups evidence for conflict detection. */
  subject: EvidenceSubject;
  claim: string;
  stance: Stance;
  /** 0..1, how strongly the evidence points its way before source reliability. */
  strength: number;
  provenance: Provenance;
}

export type EvidenceSubject =
  | "budget"
  | "vendor.delivery"
  | "vendor.quality"
  | "vendor.identity"
  | "price"
  | "contract"
  | "documentation"
  | "authority"
  | "track-record";

export type PolicySeverity = "block" | "escalate";

export interface PolicyResult {
  policyId: string;
  title: string;
  severity: PolicySeverity;
  passed: boolean;
  detail: string;
  evidenceIds: string[];
}

export interface MissingInfo {
  field: string;
  why: string;
  /** How much confidence the gap costs (0..1). */
  penalty: number;
}

export interface Conflict {
  subject: EvidenceSubject;
  supporting: string[];
  opposing: string[];
  summary: string;
}

/** Numeric features the risk model reads, each traceable to evidence. */
export interface FeatureVector {
  values: Record<FeatureName, number>;
  /** Evidence ids each feature was computed from. */
  sources: Record<FeatureName, string[]>;
}

export const FEATURE_NAMES = [
  "onTimeRate",
  "defectRate",
  "priceDeviation",
  "budgetUtilisation",
  "vendorTenure",
  "notesNegativity",
  "urgent",
  "bankChangeRecent",
  "amountLog",
  "vendorPosteriorBad",
] as const;
export type FeatureName = (typeof FEATURE_NAMES)[number];

export interface RationaleLine {
  text: string;
  cites: string[];
}

export interface AuditCheck {
  id: string;
  passed: boolean;
  detail: string;
}

export interface LlmUsage {
  provider: string;
  model: string;
  task: string;
  promptTokens: number;
  completionTokens: number;
  latencyMs: number;
  ok: boolean;
  error?: string;
}

export interface ConfidenceBreakdown {
  /** Certainty from the calibrated risk's distance to the decision threshold. */
  margin: number;
  /** Penalty from the calibration posterior's uncertainty in this risk band. */
  calibrationUncertainty: number;
  missingPenalty: number;
  conflictPenalty: number;
  /** Mean reliability of the sources the decision leans on (0..1). */
  sourceReliability: number;
  value: number;
}

export interface Decision {
  schema: "trustchain.decision/v1";
  decisionId: string;
  requestId: string;
  decidedAt: string;
  request: PurchaseRequest;
  evidence: Evidence[];
  policies: PolicyResult[];
  missing: MissingInfo[];
  conflicts: Conflict[];
  features: FeatureVector;
  model: {
    name: string;
    version: number;
    riskRaw: number;
    riskCalibrated: number;
    /** Per-feature contribution to the log-odds of a bad outcome. */
    contributions: Record<FeatureName, number>;
  };
  confidence: ConfidenceBreakdown;
  verdict: Verdict;
  /** Verdict before the self-audit; differs only when the audit downgraded it. */
  proposedVerdict: Verdict;
  verdictReason: string;
  rationale: RationaleLine[];
  audit: { passed: boolean; checks: AuditCheck[] };
  llm: LlmUsage[];
  timingsMs: Record<string, number>;
}

export type OutcomeKind = "good" | "late" | "defective" | "overpriced" | "fraud";

export interface Outcome {
  decisionId: string;
  kind: OutcomeKind;
  note: string;
  recordedAt: string;
}

export type ErrorClass =
  | "correct"
  | "evidence-misled"
  | "model-underweighted"
  | "missing-information"
  | "policy-gap"
  | "over-cautious";

export interface Attribution {
  decisionId: string;
  predictedRisk: number;
  actualBad: boolean;
  wasError: boolean;
  errorClass: ErrorClass;
  /** Evidence that pointed the wrong way, strongest first. */
  blamedEvidence: { evidenceId: string; claim: string; weight: number }[];
  /** Features that pushed toward the wrong call, largest first. */
  blamedFeatures: { feature: FeatureName; contribution: number }[];
  explanation: string;
}
