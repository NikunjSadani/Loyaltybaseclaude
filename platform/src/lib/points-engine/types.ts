/**
 * Points Compute Engine — FRONTEND type mirror of the backend contract.
 *
 * Mirrors api/src/points-engine/points-engine.types.ts (the rule/node grammar) + the compute/commit/
 * settings response shapes. The BACKEND is the single source of truth + the real validator (validateRule);
 * these types are for the authoring/compute UI only. Keep in sync with the backend contract.
 */

// ── Inputs & null policy ────────────────────────────────────────────────────────
export type NullPolicy = 'reject' | 'zero' | 'skipRule';

export interface RuleInput {
  ref: string;
  kpiCode?: string;
  source?: string; // 'target:<kpi>' | 'achievement:<kpi>' | 'pct:<kpi>' | 'segment:<field>' | 'visibility:<key>'
  type: 'number' | 'enum';
  nullAs: NullPolicy;
  values?: string[];
  /** QUARTERLY rules only: read month 1 / 2 / 3 of the quarter; omitted = the quarter total (sum of the 3 months). */
  month?: 1 | 2 | 3;
}

/** PERIOD_AGGREGATE = monthly rule (YYYY-MM runs); QUARTER = quarterly rule (YYYY-Qn FY-quarter runs only). */
export type EvaluationBasis = 'PERIOD_AGGREGATE' | 'QUARTER';

const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * FY quarter key `YYYY-Qn` (YYYY = FY start year) → its months + labels. Mirrors api/src/points-engine/points-engine.quarter.ts:
 * Q1 Apr–Jun · Q2 Jul–Sep · Q3 Oct–Dec (same year) · Q4 Jan–Mar of the NEXT calendar year. Null when not a quarter key.
 */
export function parseQuarterKey(key: string): { months: string[]; monthLabels: string[]; label: string; fyLabel: string } | null {
  const m = /^(\d{4})-Q([1-4])$/.exec(key);
  if (!m) return null;
  const fy = Number(m[1]);
  const q = Number(m[2]);
  const first = q === 4 ? 1 : 1 + q * 3;
  const year = q === 4 ? fy + 1 : fy;
  const months = [0, 1, 2].map((i) => `${year}-${String(first + i).padStart(2, '0')}`);
  return {
    months,
    monthLabels: months.map((_, i) => `${MONTH_SHORT[first - 1 + i]} ${year}`),
    label: `${MONTH_SHORT[first - 1]}–${MONTH_SHORT[first + 1]} ${year}`,
    fyLabel: `Q${q} FY${fy}-${String((fy + 1) % 100).padStart(2, '0')}`,
  };
}

/** The FY quarter key before `key` ("2026-Q1" → "2025-Q4"). */
export function previousQuarterKey(key: string): string {
  const y = Number(key.slice(0, 4));
  const q = Number(key.slice(6));
  return q === 1 ? `${y - 1}-Q4` : `${y}-Q${q - 1}`;
}

/** The latest FY quarter whose 3 months have all ENDED (the quarter holding `currentMonth` has not). */
export function latestEndedQuarterKey(currentMonth: string): string {
  return previousQuarterKey(quarterKeyForMonth(currentMonth));
}

/** The FY quarter key a YYYY-MM month falls in ("2026-11" → "2026-Q3"; "2027-02" → "2026-Q4"). */
export function quarterKeyForMonth(ym: string): string {
  const [y, mo] = ym.split('-').map(Number);
  return mo >= 4 ? `${y}-Q${Math.floor((mo - 4) / 3) + 1}` : `${y - 1}-Q4`;
}

// ── Operands & predicates ───────────────────────────────────────────────────────
export type Operand = { var: string } | { lit: number | string };
export type CompareOp = 'gte' | 'lte' | 'gt' | 'lt' | 'eq' | 'neq';
export interface Condition {
  op: CompareOp;
  left: Operand;
  right: Operand;
}
export type Predicate =
  | Condition
  | { all: Predicate[] }
  | { any: Predicate[] }
  | { not: Predicate };
export type OnFail = 'zero' | 'skipNode' | 'passthrough';

// ── Pipeline nodes ──────────────────────────────────────────────────────────────
export interface RateNode { type: 'rate'; id: string; measure: Operand; rate: number }
export interface SlabBand { from: number; to: number | null; rate?: number; flat?: number }
export interface SlabNode {
  type: 'slab';
  id: string;
  basis: 'absolute' | 'pct_of_target';
  measure: Operand;
  target?: Operand;
  apply: 'marginal' | 'whole';
  bands: SlabBand[];
}
export interface GateNode {
  type: 'gate';
  id: string;
  when: Predicate;
  onFail: OnFail;
  /** Opt-in: the reason shown on the row when the gate fails (e.g. "Target is 0"). */
  failReason?: string;
  /** Opt-in: 'zero' = pay 0 with the reason; 'skip' = skip + flag the row. Absent = onFail decides (today). */
  failAs?: 'zero' | 'skip';
}
export interface SegmentFilterNode {
  type: 'segmentFilter'; id: string; field: string; allow: string[]; onFail: OnFail;
  /** Quarterly rules only (onFail zero): the plain reason on a row the filter zeroed ("Not a wholesaler outlet"). */
  failReason?: string;
}
export interface MilestoneNode { type: 'milestone'; id: string; when: Predicate; flat: number }
export interface FloorNode { type: 'floor'; id: string; min: number }
export interface CapNode { type: 'cap'; id: string; max: number }
export interface FormulaNode { type: 'formula'; id: string; expr: string; output: 'add' | 'multiply' | 'set' }

export type PipelineNode =
  | RateNode | SlabNode | GateNode | SegmentFilterNode | MilestoneNode | FloorNode | CapNode | FormulaNode;
export type NodeType = PipelineNode['type'];

// ── Rule object ─────────────────────────────────────────────────────────────────
export type RuleStatus = 'draft' | 'published' | 'archived';
export type AwardType = 'POINTS' | 'PAYOUT';
export interface RoundingSpec { mode: 'half_up' | 'half_even' | 'floor' | 'ceil'; scale: number }
export interface RuleAttachment {
  scope: 'program_kpi';
  program?: string | null;
  programCategory?: string | null;
  kpiCode: string;
}
/** `narration` (quarterly rules only): credit narration prefix — the quarter is appended ("Consistency bonus Oct–Dec 2026"). */
export interface RuleOutput { awardType: AwardType; fieldId: string; narration?: string }

/** The authoring fields a draft create/update sends (server owns identity/version/status). */
export interface RuleConfigDraft {
  ruleId?: string;
  /** Display name (display-only; never affects compute). '' in the builder = not set. */
  name?: string | null;
  effectiveFrom: string; // YYYY-MM-DD
  effectiveTo?: string | null;
  evaluationBasis?: EvaluationBasis;
  attachsTo: RuleAttachment;
  output: RuleOutput;
  rounding: RoundingSpec;
  inputs: RuleInput[];
  pipeline: PipelineNode[];
}

/** A stored PointsRule row as returned by the CRUD API. */
export interface PointsRuleRow {
  id: string;
  ruleId: string;
  /** Display name — null/absent = "Unnamed rule" (show the ruleId instead). */
  name?: string | null;
  clientId: string;
  version: number;
  status: RuleStatus;
  effectiveFrom: string;
  effectiveTo: string | null;
  evaluationBasis: EvaluationBasis;
  attachsTo: RuleAttachment;
  output: RuleOutput;
  rounding: RoundingSpec;
  inputs: RuleInput[];
  pipeline: PipelineNode[];
  kpiCode: string;
  program: string | null;
  programCategory: string | null;
  createdAt: string;
  updatedAt: string;
}

// ── Evaluation context + outcome (for the simulator) ─────────────────────────────
export interface EvalContext {
  achievements: Record<string, number | null>;
  targets: Record<string, number | null>;
  segment: { program?: string | null; programCategory?: string | null; outletType?: string | null; metro?: string | null };
  /** Test values for `visibility:*` inputs (a missing key = absent → the input's null policy). */
  visibility?: { approvedWindows?: number | null; approved?: number | null; windows?: number | null; inScope?: number | null };
}

/** The `visibility:<key>` input sources (design §3a) — keys + the plain labels the builder shows. */
export const VISIBILITY_SOURCES: ReadonlyArray<{ key: 'approved' | 'approvedWindows' | 'windows' | 'inScope'; label: string; hint: string }> = [
  { key: 'approved', label: 'Visibility approved this month (1/0)', hint: '1 when at least one visibility window of the month is approved, else 0.' },
  { key: 'approvedWindows', label: 'Approved visibility windows this month', hint: 'How many of the month’s visibility windows are approved.' },
  { key: 'windows', label: 'Visibility windows in the month', hint: 'How many of the month’s windows this outlet was in the visibility programme for (for “every window approved” rules). An outlet outside the programme reads the month’s window count, with in programme = 0 and approved = 0.' },
  { key: 'inScope', label: 'Outlet in the visibility programme (1/0)', hint: '1 when visibility applies to this outlet this month, 0 when it does not (e.g. a wholesaler — it then reads approved 0 and the month’s window count) — tells “not applicable” apart from “not approved”.' },
];
export interface TraceStep {
  nodeId: string;
  type: NodeType;
  detail: string;
  pointsBefore: number;
  delta: number;
  pointsAfter: number;
}
/**
 * Returns made the measure negative (owner 2026-12-21): `applied` = the negative points were kept (a POINTS rate rule
 * with the tenant's allowNegativeRatePoints ON — `points` is then negative); else the result was held at 0 and
 * `wouldBe` is what it would have been (absent when a gate stopped the rule).
 */
export interface NegativeFromReturns { applied: boolean; wouldBe?: number }
export type EvalOutcome =
  | { status: 'OK'; points: number; trace: TraceStep[]; reason?: string; negativeFromReturns?: NegativeFromReturns }
  | { status: 'SKIP'; reason: string; trace: TraceStep[] }
  | { status: 'ERROR'; errors: string[]; trace: TraceStep[] };

export interface SimulateResult {
  valid: boolean;
  errors: string[];
  outcome?: EvalOutcome;
  /** The test visibility values the rule read (one per visibility input; null = blank → null policy). */
  visibilityUsed?: Array<{ ref: string; source: string; value: number | null }>;
  /** Non-blocking authoring warnings from the backend. */
  warnings?: string[];
}

// ── Compute preview + commit (Waves 1–2) ─────────────────────────────────────────
export type PreviewRowStatus = 'OK' | 'SKIP' | 'ERROR' | 'NO_RULE';
export interface ComputePreviewRow {
  outletCode: string;
  outletName?: string | null;
  program?: string | null;
  programCategory?: string | null;
  kpiCode: string;
  ruleId?: string;
  ruleVersion?: number;
  /** The rule's display name (absent when the rule is unnamed). */
  ruleName?: string;
  awardType?: AwardType;
  fieldId?: string;
  fieldName?: string;
  status: PreviewRowStatus;
  /** May be NEGATIVE on a `returns: 'DEDUCTION'` row (allowNegativeRatePoints ON, POINTS rate rule). */
  points?: number;
  /**
   * Returns exceeded sales (owner 2026-12-21) — consumers use THIS, never the reason text.
   * 'DEDUCTION' = an OK POINTS row with NEGATIVE points (reason "Deduction — returns exceeded sales");
   * 'HELD_AT_ZERO' = held at 0 (points 0 / payoutRupees 0; reason contains "Held at 0 — returns exceeded sales").
   */
  returns?: 'DEDUCTION' | 'HELD_AT_ZERO';
  /** Negative: what the row would have been (points, or whole ₹ on PAYOUT rows). Absent when a gate stopped the rule. */
  returnsWouldBe?: number;
  /** Whole INR — present ONLY on OK PAYOUT rows (awardType === 'PAYOUT'); `points` is undefined on these. */
  payoutRupees?: number;
  achievement?: number | null;
  target?: number | null;
  reason?: string;
  /**
   * Structured skip category (never match the reason text) — 'KPI_SCOPE' = outside the KPI's scope; 'KYC_NOT_APPROVED'
   * = the rule would have paid, but the outlet's KYC is not approved / its owner account is inactive (owner 2026-12-02).
   */
  skipKind?: 'KPI_SCOPE' | 'KYC_NOT_APPROVED';
  /** KYC_NOT_APPROVED rows only: what was NOT paid (whole points for POINTS rows, whole INR for PAYOUT rows). */
  withheldAmount?: number;
  explanation?: string;
  /** Quarter runs only: the credit narration naming the quarter ("Consistency bonus Oct–Dec 2026"). */
  narration?: string;
  /** The outlet's visibility values the rule read (only when the rule has a visibility input). */
  visibility?: {
    approvedWindows: number;
    approved: 0 | 1;
    windows: number;
    inScope: 0 | 1;
    scope: 'IN_SCOPE' | 'NOT_IN_SCOPE' | 'NO_RECORD';
    waitingWindows: number;
    openWindows: number;
    excludedApprovals: { olderFrequency: number; notInProgramme: number; notLive: number };
    note: string;
  };
}
export interface ComputePreview {
  clientId: string;
  /** YYYY-MM, or YYYY-Qn for a quarter run (see `quarter`). */
  period: string;
  /** Quarter runs only. `creditPeriod` = the last month — the month a direct-credit batch is filed under. */
  quarter?: {
    key: string; label: string; fyLabel: string; months: string[]; monthLabels: string[]; creditPeriod: string;
    /** Months not ended yet — export / credit refused while any. */
    openMonths: string[];
  };
  /** Months before the tenant's first live month (imported from the old system) — red banner + Gifsy confirmation. */
  importedMonths?: { firstLiveMonth: string; months: string[]; monthLabels: string[]; confirmKey: string };
  /** Quarter runs with nothing to compute: why. */
  emptyReason?: string;
  filter?: { program?: string | null; kpiCode?: string | null };
  counts: { total: number; ok: number; skip: number; error: number; noRule: number };
  /** The POSITIVE credited total (deductions are NOT netted in — see `deductions`). */
  totalPoints: number;
  /** Σ whole-INR over OK PAYOUT rows. */
  totalPayoutRupees: number;
  /** Only when the run has DEDUCTION rows. `points` = magnitude (positive); `netPoints` = totalPoints − points. */
  deductions?: { rows: number; outlets: number; points: number; netPoints: number };
  /** Only when rows were held at 0 because returns exceeded sales. */
  heldAtZero?: { rows: number; outlets: number; pointsNotDeducted: number; payoutRupeesNotDeducted: number };
  /** True only when the tenant's allowNegativeRatePoints setting is ON. */
  allowNegativeRatePoints?: boolean;
  /**
   * The setting is ON but the client's credit-upload deduction switch is OFF — the server REFUSES the credit-file download
   * (the deductions would be lost). In-portal credit is refused for any run with deductions (one credit file per month).
   */
  deductionsNotExportable?: true;
  rows: ComputePreviewRow[];
  engineDisabled: boolean;
  /** Gifsy-enabled in-portal direct crediting — lets the UI offer/hide "Credit in portal" pre-click. */
  directCreditEnabled: boolean;
  ruleVersionsUsed: Array<{ ruleId: string; version: number }>;
  /** ruleId → display name for the named rules this run used (display-only). */
  ruleNames?: Record<string, string>;
  /** Content hash of this run — pass back as `expectedKey` on commit to guard the review→commit TOCTOU. */
  sourceKey: string;
  /** Content hash of the run's PAYOUT rows — pass back as `expectedKey` on the payout-report download. */
  payoutKey: string;
  /** Only when a rule read visibility this run: the month's visibility setup + headline counts. */
  visibility?: {
    month: string;
    mode: 'PHOTO_APPROVAL' | 'AMOUNT_UPLOAD';
    available: boolean;
    unavailableReason?: string;
    windows: number;
    /** Windows of the month still open at compute time. */
    openWindowsInMonth: number;
    outletsApproved: number;
    outletsWithData: number;
    outletsWaitingReview: number;
    outletsOpenWindow: number;
    /** Outlets reading "not approved" because a review is pending / a window is open — must be accepted to export / credit. */
    outletsPending: number;
    /** Approved captures counted although the outlet was outside the dated window scope (loaded late). */
    countedOutsideDatedScope: number;
    /** Approved captures NOT counted, by reason. */
    excluded: { olderFrequency: number; notInProgramme: number; notLive: number };
    /** The pending outlets (sorted, capped at 200 per list — the counts are complete). */
    waitingOutletCodes: string[];
    openOutletCodes: string[];
    /** Hash of the exact pending outlet set — sent back as acceptVisibilityPendingKey. */
    pendingKey: string;
  };
  /** KYC gate (owner 2026-12-02): present only when rows were withheld because outlets are not KYC-approved. */
  kycExcluded?: {
    outlets: number;
    rows: number;
    /** Sorted, capped (the counts are complete). */
    codes: string[];
    byReason: Array<{ reason: string; outlets: number }>;
    withheldPoints: number;
    withheldPayoutRupees: number;
    /** Non-KYC outlets' deduction rows NOT applied (excluded from rows/outlets/codes/byReason above). */
    withheldDeductionRows?: number;
    /** Magnitude of the non-KYC outlets' deductions that are NOT applied. */
    withheldDeductionPoints?: number;
  };
  /**
   * Pay a period once (owner 2026-12-02): the period's earlier releases (credit-upload file / payout report / in-portal
   * credit batch) + the exact message each money path would be refused with for THIS run (absent = allowed).
   */
  releases?: {
    items: Array<{
      id: string;
      route: ReleaseRoute;
      what: string;
      at: string;
      paidOutlets: number;
      withheldOutlets: number;
      /** LIVE / PENDING lock the period; PENDING = the file is still being prepared; FAILED = its build failed. */
      state: 'LIVE' | 'PENDING' | 'VOIDED' | 'REVERSED' | 'FAILED';
      voidable: boolean;
      voidReason?: string;
      formatName?: string;
    }>;
    refused: Partial<Record<ReleaseRoute, string>>;
    /** Loud warnings — e.g. an uploaded batch of the month lacks deduction rows a credit file carried (round-6 audit). */
    warnings?: string[];
  };
  /** 'CLIENT_TRACKER' = the payout report is the client's own workbook (the tracker email's file); absent = standard. */
  payoutReportFormat?: PayoutReportFormat;
  /** With payoutReportFormat: the client's format name from the server ("Bajaj") — label + file name. */
  payoutReportFormatName?: string;
}

/** The client-format payment file pre-check (nothing recorded, no file). */
export interface TrackerPaymentCheck {
  formatName: string;
  period: string;
  /** Plain reason the file cannot be made at all (month not closed, engine off, …). */
  refusal?: string;
  /** Outlets held back / on the Exceptions sheet — the payment file is refused while any (owner D1). */
  blockers: Array<{ code: string; name: string | null; programme: string | null; reasons: string[]; kind: 'HELD_BACK' | 'EXCEPTION' }>;
  /** The pay-once refusal for this exact file (null = allowed). */
  alreadyPaid: string | null;
  reconciliation?: {
    previewPayout: number;
    filePayout: number;
    kycWithheld: { amount: number; outlets: number };
    notOnFile: Array<{ code: string; amount: number; why: string }>;
    other: number;
  };
  fileTotals?: { retailPayout: number; wsPoints: number; retailOutlets: number; wsOutlets: number };
  notes: { client: string[]; ops: string[] };
}
/** Set only for a tenant whose MONTH payout report is its own format (Bajaj — the payout-tracker workbook). */
export type PayoutReportFormat = 'CLIENT_TRACKER';
/** The three engine money paths. */
export type ReleaseRoute = 'creditUpload' | 'payoutReport' | 'directCredit';
export interface ComputeCommitResult {
  batchId: string;
  batchCode: string;
  status: string;
  period: string;
  totalPoints: number;
  totalOutlets: number;
  counts: { total: number; ok: number; skip: number; error: number; noRule: number };
  sourceKey: string;
  idempotentHit: boolean;
  /** Count of OTHER credit batches (engine OR manual) already in this period — the UI warns (Option A). */
  priorBatchesThisPeriod: number;
  /** The other batches of the period, named; `likelyDuplicate` = same kind of engine run crediting a same field. */
  priorBatches?: Array<{ batchCode: string; kind: 'QUARTER_ENGINE' | 'MONTHLY_ENGINE' | 'UPLOAD' | 'OTHER'; quarter?: string; likelyDuplicate: boolean }>;
  quarter?: { key: string; label: string };
}

// ── Settings ─────────────────────────────────────────────────────────────────────
export interface PointsEngineSettings {
  clientId: string;
  enabled: boolean;
  directCreditEnabled: boolean;
  /** Gifsy-set "points engine first live month" (YYYY-MM) — earlier months were imported; null = no guard. */
  firstLiveMonth?: string | null;
  /**
   * Gifsy-set: POINTS rate rules may give NEGATIVE points when returns exceed sales (default OFF). On PUT, OMITTED = the
   * server keeps the stored value — the settings page sends it only when changed there.
   */
  allowNegativeRatePoints?: boolean;
  /**
   * READ-ONLY here: the client's credit-upload deduction switch (set elsewhere). PUT allowNegativeRatePoints:true is refused
   * (400) while it is OFF. Never sent on PUT by this page.
   */
  creditUploadNegativeDeductions?: boolean;
}

/** Node-type UI metadata (label + the disclosure level, for the "Add step" menu). */
export const NODE_META: Record<NodeType, { label: string; level: string; blurb: string }> = {
  rate: { label: 'Rate', level: 'Basic', blurb: 'points += measure × rate' },
  slab: { label: 'Slab / tiers', level: 'Tiered', blurb: 'piecewise rate by band (marginal or cliff)' },
  gate: { label: 'Gate', level: 'Conditional', blurb: 'pay nothing / skip unless a condition holds' },
  segmentFilter: { label: 'Segment filter', level: 'Conditional', blurb: 'restrict to program / category / outlet type' },
  milestone: { label: 'Milestone', level: 'Conditional', blurb: 'a flat bonus when a threshold is reached' },
  floor: { label: 'Floor', level: 'Clamp', blurb: 'clamp the total to a minimum' },
  cap: { label: 'Cap', level: 'Clamp', blurb: 'clamp the total to a maximum' },
  formula: { label: 'Formula', level: 'Advanced', blurb: 'cross-parameter arithmetic (power users)' },
};
