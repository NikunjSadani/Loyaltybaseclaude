/**
 * Points Compute Engine — Wave 1 compute/preview CONTRACT (read-only route).
 *
 * The compute service loads raw achievements + targets + segment per outlet, resolves the effective
 * published rule (getActiveForAttachment), runs the PURE evaluator (points-engine.helper), and produces
 * a PREVIEW: one row per (outlet × resolved rule) with status + points + an explanation. The preview is
 * read-only (NO wallet write in Wave 1); its OK rows map 1:1 to the existing credits `UploadRowDto` shape
 * so the export plugs straight into the existing credits-upload flow after offline approval.
 *
 * See POINTS-COMPUTE-ENGINE-DESIGN.md §6 (integration) + §11 (Wave 1).
 */

import type { VisibilityPreviewSummary } from './points-engine-visibility.loader';

export type PreviewRowStatus = 'OK' | 'SKIP' | 'ERROR' | 'NO_RULE';

/** One computed line for one outlet under its resolved rule (or a skip/no-rule marker). */
export interface ComputePreviewRow {
  outletCode: string;
  outletName?: string | null;
  program?: string | null;
  programCategory?: string | null;
  kpiCode: string;
  /** Resolved rule identity (absent when NO_RULE). */
  ruleId?: string;
  ruleVersion?: number;
  /** The rule's display name (absent when unnamed / NO_RULE). DISPLAY-ONLY — never part of a hash or key. */
  ruleName?: string;
  /** The credit bucket the points would land in (from rule.output) — for the upload/export. */
  awardType?: 'POINTS' | 'PAYOUT';
  fieldId?: string;
  /**
   * Resolved CreditField NAME for `fieldId`. REQUIRED for the credit-upload export to round-trip:
   * the existing credits upload parser (platform/src/lib/credits-payouts-parser.ts) matches each
   * value column by the CreditField's NAME (headerRow.indexOf(field.name)), NOT by fieldId — so the
   * exported sheet's value-column headers must be the field names. The compute service resolves this
   * from the rule's output CreditField when it builds the preview. (Optional in the type so a NO_RULE
   * row need not carry it; buildCreditUploadXlsx falls back to fieldId only as a last resort.)
   */
  fieldName?: string;
  status: PreviewRowStatus;
  /**
   * Present only when status === 'OK' AND awardType === 'POINTS' — whole, safe integer; NON-NEGATIVE unless
   * `returns === 'DEDUCTION'` (tenant opt-in `pointsEngine.allowNegativeRatePoints`, owner 2026-12-21).
   */
  points?: number;
  /**
   * Returns exceeded sales on a rate / formula rule (owner 2026-12-21). Consumers use THIS, never the reason text:
   *  - 'DEDUCTION'    — OK POINTS row whose `points` is NEGATIVE. Applied ONLY when the admin uploads the credit-upload
   *                     file (the credits upload's deduction switch must be on); direct credit never deducts.
   *  - 'HELD_AT_ZERO' — the rule's maths went below 0 because of returns but the row is held at 0 (setting off, a ₹
   *                     payout rule, a floor, or a failed gate). `returnsWouldBe` = the negative amount (points, or
   *                     whole ₹ for a PAYOUT row) when the maths ran; reason "Held at 0 — returns exceeded sales".
   */
  returns?: 'DEDUCTION' | 'HELD_AT_ZERO';
  /** With `returns`: what the maths gave (< 0, rounded toward zero). Absent when a gate stopped the rule first. */
  returnsWouldBe?: number;
  /**
   * Present only when status === 'OK' AND awardType === 'PAYOUT' — the computed payout in WHOLE INR
   * (rupees, rounded off; never paise). PAYOUT is COMPUTE-TO-REPORT only: the engine never credits or
   * pays it (owner directive 2026-10-21 — see PAYOUT-COMPUTE-REPORT.md). It is kept OUT of `points`,
   * `totalPoints`, the credit-upload export, and the direct-credit path, so a payout amount can never
   * leak into crediting or a wallet. It flows only into the downloadable payout report.
   */
  payoutRupees?: number;
  /** Raw inputs echoed for the preview report (achievement + target for the primary KPI). */
  achievement?: number | null;
  target?: number | null;
  /**
   * Why a row did not produce points (SKIP reason / ERROR messages / 'no active rule'), or — on an OK row that paid 0
   * — why it paid 0 (an opt-in gate `failReason`, or "No <KPI> target" for a missing skipRule input).
   */
  reason?: string;
  /**
   * Structured skip category — 'KPI_SCOPE' = the (outlet, KPI) pair is outside the KPI's APPLIES-TO scope (expected,
   * nothing to fix). 'KYC_NOT_APPROVED' = the rule WOULD have paid this row, but the outlet's owner is not payable
   * (KYC not APPROVED, or the owner account is inactive / removed — `isPartnerPayable`; owner 2026-12-02): points /
   * payoutRupees are cleared, awardType / fieldId / rule identity are KEPT (so the row stays in its points / payout
   * report with the reason). Consumers MUST use this, never match the reason text (a gate failReason can say anything).
   */
  skipKind?: 'KPI_SCOPE' | 'KYC_NOT_APPROVED';
  /**
   * KYC_NOT_APPROVED rows only: what the rule would have paid and was NOT paid (whole points for a POINTS row, whole INR
   * for a PAYOUT row). Never credited / reported as payable — shown and summed as "not paid (KYC)".
   */
  withheldAmount?: number;
  /** One-line human explanation of the math (from the evaluator trace) for the preview report. */
  explanation?: string;
  /**
   * QUARTER runs only: the credit narration naming the quarter ("Consistency bonus Oct–Dec 2026") — carried into the
   * credit-upload file's narration cell and the direct-credit batch row. Absent on monthly rows (unchanged).
   */
  narration?: string;
  /**
   * The outlet's visibility (POSM) values the rule read (design §3a) — present only when the rule declares a
   * `visibility:*` input AND the tenant has usable visibility data. `scope` tells a real "0 approved" (IN_SCOPE)
   * apart from an outlet outside the visibility programme (NOT_IN_SCOPE) or with no uploaded status (NO_RECORD).
   */
  visibility?: {
    approvedWindows: number;
    approved: 0 | 1;
    windows: number;
    inScope: 0 | 1;
    scope: 'IN_SCOPE' | 'NOT_IN_SCOPE' | 'NO_RECORD';
    waitingWindows: number;
    /** In-scope windows still open with no approval (the rep can still capture). */
    openWindows: number;
    /** APPROVED captures of this outlet NOT counted, by reason (older frequency / outlet not in the programme). */
    excludedApprovals: { olderFrequency: number; notInProgramme: number };
    note: string;
  };
}

/**
 * The result of a Wave 2 direct-credit COMMIT: the PENDING_CONFIRM CreditBatch created from the run's
 * OK rows (through the existing credits rail — the operator still confirms it to move money), plus the
 * run's counts for the UI. `idempotentHit` is true when the identical run already had a batch (the
 * existing one is returned, nothing re-created). `priorPointsEngineBatchesThisPeriod` surfaces other
 * engine batches for the same period so the UI can warn about double-sourcing (non-blocking — a
 * correction run is legitimate, mirroring how manual uploads allow multiple batches per period).
 */
export interface ComputeCommitResult {
  batchId: string;
  batchCode: string;
  status: string;
  period: string;
  totalPoints: number;
  totalOutlets: number;
  counts: { total: number; ok: number; skip: number; error: number; noRule: number };
  /** The run's content hash — the UI stores it and passes it back as `expectedKey` on confirm/re-commit. */
  sourceKey: string;
  idempotentHit: boolean;
  /** Count of OTHER credit batches (ANY source — engine or manual upload) already existing for this
   *  (clientId, period). Surfaced so the UI warns about possible double-crediting (Option A). Non-blocking. */
  priorBatchesThisPeriod: number;
  /**
   * The other batches of the period, named and classified (present only when there are any). `likelyDuplicate` = the
   * SAME kind of engine run (same quarter / monthly) crediting at least one of the same credit fields.
   */
  priorBatches?: Array<{
    batchCode: string;
    kind: 'QUARTER_ENGINE' | 'MONTHLY_ENGINE' | 'UPLOAD' | 'OTHER';
    quarter?: string;
    likelyDuplicate: boolean;
  }>;
  /** Quarter commits: which quarter the batch credits (it is filed under the quarter's last month). */
  quarter?: { key: string; label: string };
  /**
   * Present ONLY when the run had deduction rows: direct credit NEVER deducts, so they were left out of the batch.
   * `message` = "N deduction rows not applied — download the credit file and upload it to deduct".
   */
  deductionsNotApplied?: { rows: number; outlets: number; points: number; message: string };
}

/** A full compute run's preview for one (clientId × period), before any crediting. */
export interface ComputePreview {
  clientId: string;
  /** "YYYY-MM" period the achievements/targets were read for — or "YYYY-Qn" for a quarter run (see `quarter`). */
  period: string;
  /**
   * QUARTER runs only (owner-approved 2026-11-25): the FY quarter computed. `creditPeriod` = its LAST month — the
   * month a direct-credit batch is filed under (credit batches are month-keyed); the sourceKey still hashes the
   * `YYYY-Qn` period, so a quarter run never collides with that month's monthly run.
   */
  quarter?: {
    key: string;
    label: string;
    fyLabel: string;
    months: string[];
    monthLabels: string[];
    creditPeriod: string;
    /** Months of the quarter that have NOT ended yet ("Dec 2026") — export / credit is refused while non-empty. */
    openMonths: string[];
  };
  /**
   * Present ONLY when the tenant set a "points engine first live month" and this run covers months before it — data
   * imported from the old system. Red banner; export / credit refused unless a Gifsy admin sends `confirmKey` back
   * as `confirmImportedMonthsKey` (bound to these months + these rule versions; audited).
   */
  importedMonths?: { firstLiveMonth: string; months: string[]; monthLabels: string[]; confirmKey: string };
  /** Quarter runs with nothing to compute: why (no quarterly rule / windows that miss the quarter). */
  emptyReason?: string;
  /** Optional filters the run was scoped to. */
  filter?: { program?: string | null; kpiCode?: string | null };
  counts: { total: number; ok: number; skip: number; error: number; noRule: number };
  /** Σ points over OK POINTS rows with points > 0 (whole) — what is credited. Deductions are in `deductions`. */
  totalPoints: number;
  /**
   * Present ONLY when the run has deduction rows (`returns === 'DEDUCTION'`, tenant opt-in): `points` = Σ of their
   * magnitudes (a POSITIVE number), `netPoints` = totalPoints − points. Deducted only via the credit-upload file.
   */
  deductions?: { rows: number; outlets: number; points: number; netPoints: number };
  /**
   * Present ONLY when some rows were held at 0 because returns exceeded sales (`returns === 'HELD_AT_ZERO'`) — every
   * tenant, display only. `payoutRupeesNotDeducted` = Σ magnitudes of the would-be negative ₹ PAYOUT rows (not deducted:
   * ₹ payouts can't be negative); `pointsNotDeducted` = the same for POINTS rows held at 0.
   */
  heldAtZero?: { rows: number; outlets: number; pointsNotDeducted: number; payoutRupeesNotDeducted: number };
  /** True when the tenant setting `pointsEngine.allowNegativeRatePoints` is ON (present only then). */
  allowNegativeRatePoints?: boolean;
  /**
   * Audit I3: the setting is ON but the client's credit-upload deduction switch (`creditUploadNegativeDeductions`) is
   * OFF, and the run has deduction rows. They stay visible but are NOT exportable: left out of the credit file (listed
   * on its About sheet as "not exportable — upload switch is OFF"), its key and its release. Loud warning on the page.
   */
  deductionsNotExportable?: boolean;
  /**
   * INTERNAL (never on a preview response): set only on the derived preview a DEDUCTIONS-ONLY credit file is built from —
   * the period's credits were already released (`releasedBy`, plain words); the file carries only `rows` deduction pairs
   * no earlier release deducted (re-audit #2).
   */
  deductionsOnlyAfter?: { releasedBy: string[]; rows: number };
  /** Σ payoutRupees over OK PAYOUT rows (whole INR). Report-only — never credited (see payoutRupees). */
  totalPayoutRupees: number;
  rows: ComputePreviewRow[];
  /** True if the per-tenant engine flag is OFF (preview still allowed, but flagged — can't be credited). */
  engineDisabled: boolean;
  /** True when Gifsy has enabled in-portal direct crediting for this tenant — lets the UI offer/hide
   *  the "Credit in portal" action BEFORE a click (the commit route still enforces it server-side). */
  directCreditEnabled: boolean;
  /** Rule-version content-hash set used — frozen into a batch later (Wave 2). */
  ruleVersionsUsed: Array<{ ruleId: string; version: number }>;
  /** ruleId → display name for the rules this run resolved (named rules only). DISPLAY-ONLY — never in any key. */
  ruleNames?: Record<string, string>;
  /** Deterministic content hash of this run's creditable rows — the UI passes it back as `expectedKey`
   *  on commit so a run that changed since it was previewed is rejected (review→commit TOCTOU guard). */
  sourceKey: string;
  /** Content hash of the run's OK PAYOUT rows — passed back as `expectedKey` on the payout-report download. */
  payoutKey: string;
  /** Only when a rule read visibility (design §3a): the month's visibility setup + headline counts. */
  visibility?: VisibilityPreviewSummary;
  /**
   * KYC gate (owner 2026-12-02): present ONLY when at least one row the rule would have paid was withheld because the
   * outlet is not payable (KYC not APPROVED / owner inactive / removed). Shown loudly on the preview page.
   */
  kycExcluded?: KycExcludedSummary;
  /** Pay-a-period-once: the period's earlier releases (set by the preview route only; see ComputeReleasesView). */
  releases?: ComputeReleasesView;
  /**
   * Set by the preview route ONLY for a tenant whose MONTH payout report is its own format (payout-tracker config —
   * Bajaj): the payout report download is then the client's workbook; the standard layout is the internal working file.
   */
  payoutReportFormat?: 'CLIENT_TRACKER';
  /** With payoutReportFormat: the client's format name ("Bajaj") — the button label and the file name use it. */
  payoutReportFormatName?: string;
}

/** The three engine money paths (points-compute-releases.ts — a period is paid once). */
export type ReleaseRoute = 'creditUpload' | 'payoutReport' | 'directCredit';

/**
 * The period's earlier releases (pay-a-period-once, owner 2026-12-02) — added to the preview RESPONSE by the preview
 * route (not by previewCompute itself) when any exist. `refused[path]` = the exact message that path would be refused
 * with for THIS run (absent = allowed).
 */
export interface ComputeReleasesView {
  items: Array<{
    id: string;
    route: ReleaseRoute;
    /** Plain words: "the credit-upload file downloaded on 2 Dec 2026 by Priya" / "credit batch CB-… (…)". */
    what: string;
    at: string;
    paidOutlets: number;
    withheldOutlets: number;
    /**
     * LIVE = it paid (or will pay); PENDING = its file is still being prepared (already locks the period);
     * VOIDED = a Gifsy admin voided it; REVERSED = its batch was reversed in full; FAILED = its build failed (no file).
     */
    state: 'LIVE' | 'PENDING' | 'VOIDED' | 'REVERSED' | 'FAILED';
    /** The client's own format name when the file was the client-format payout report ("Bajaj"). */
    formatName?: string;
    /** A Gifsy admin may void it (credit-upload file / payout report only). */
    voidable: boolean;
    voidReason?: string;
  }>;
  refused: Partial<Record<ReleaseRoute, string>>;
}

/** The run's outlets whose awards were withheld by the KYC gate (counts complete; `codes` capped). */
export interface KycExcludedSummary {
  /** Distinct outlets with at least one withheld row. */
  outlets: number;
  /** Withheld rows (outlet × KPI). */
  rows: number;
  /** Outlet codes (sorted, capped at KYC_EXCLUDED_CODES_CAP). */
  codes: string[];
  /** Outlet count per plain-words reason (largest first). */
  byReason: Array<{ reason: string; outlets: number }>;
  /** What the withheld POINTS rows would have paid (whole points) — never credited. */
  withheldPoints: number;
  /** What the withheld PAYOUT rows would have paid (whole INR) — never reported as payable. */
  withheldPayoutRupees: number;
  /**
   * Present ONLY when deduction rows of non-payable outlets were withheld too: Σ their magnitudes (POSITIVE number) —
   * never deducted (an outlet that is not paid for the period is not charged for it either). Not in withheldPoints.
   */
  withheldDeductionPoints?: number;
  /** Deduction rows withheld (audit N3: NOT in `rows` / `outlets` / `codes` / `byReason`, which count credits only). */
  withheldDeductionRows?: number;
}
