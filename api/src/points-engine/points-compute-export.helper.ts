/**
 * Points Compute Engine — EXPORT writers (PURE layouts; no Nest/Prisma/DB). They write a read-only
 * {@link ComputePreview} into the streaming xlsx writer; the 'points-*' export kinds
 * (exports/kinds/batch2/points-compute.kinds.ts) run the compute and call them — in the background worker.
 *
 *  1. writeCreditUploadXlsx — the machine file the operator re-uploads, UNCHANGED, through the
 *     EXISTING credits-upload flow after the client approves the preview offline. It therefore
 *     reproduces the EXACT sheet shape that `generateCreditTemplate` emits and
 *     `parseCreditUpload` reads (platform/src/lib/credits-payouts-template.ts +
 *     credits-payouts-parser.ts):
 *
 *        Sheet[0] (any name)
 *          Row 0: a TITLE cell          (the parser skips row 0)
 *          Row 1: HEADERS               → "Outlet ID" | "Outlet Name" | <field name>… | "<field name> Narration"…
 *          Row 2+: one DATA row per outlet; each <field name> cell holds the WHOLE points for that
 *                  (outlet × field); narration cells are present (blank) to mirror the template.
 *
 *     The parser keys value columns by the CreditField NAME (headerRow.indexOf(field.name)), keys data
 *     by "Outlet ID", treats a blank/0 cell as SKIP (so outlets missing a given field are fine), and
 *     derives POINTS-vs-PAYOUT per the LIVE field config at upload time (the file never states it). The
 *     engine computes WHOLE POINTS (no ×100) — so every value cell is a whole points count and the
 *     target CreditField must be POINTS-classified for the outlet types involved.
 *
 *  2. writePreviewReportXlsx — the full human review report (POINTS) the operator shares with the client
 *     offline: one row per preview row (every status, with the math explanation) + a summary.
 *
 *  3. writePayoutReportXlsx — the PAYOUT report (report-only; the engine never credits/pays a payout —
 *     owner directive 2026-10-21, PAYOUT-COMPUTE-REPORT.md): one row per PAYOUT row with the amount in
 *     WHOLE INR on OK rows + a payout summary. Shared with the client for offline approval; the final
 *     payment status is then uploaded through the existing payout flow, not through the engine.
 *
 * Sanitisation (cellSafe) is applied by the streaming writer to every string cell and header.
 */

import type { XlsxStreamWriter } from '../common/xlsx-stream';
import { JsonSheet } from '../exports/kinds/batch2/kind-support';
import type { ComputePreview, ComputePreviewRow } from './points-compute.types';

// ─── Headers the credits upload parser REQUIRES verbatim ───────────────────────
// Mirrors platform/src/lib/credits-payouts-template.ts (do not rename — the parser does an exact
// string match on these).
const OUTLET_ID_HEADER = 'Outlet ID';
const OUTLET_NAME_HEADER = 'Outlet Name';
/** Narration column suffix (`"<field name> Narration"`) the template/parser use. */
const NARRATION_SUFFIX = ' Narration';
/** The template's sheet name. The parser reads SheetNames[0] regardless, but we match for fidelity. */
const CREDIT_SHEET_NAME = 'Credits & Payouts';

/** Month label for the title row — mirrors generateCreditTemplate's `monthLabel` (display-only). */
function monthLabel(yyyyMm: string): string {
  const [y, m] = yyyyMm.split('-').map(Number);
  if (!y || !m) return yyyyMm;
  const d = new Date(y, m - 1, 1);
  return d.toLocaleDateString('en-IN', { month: 'short', year: 'numeric' });
}

/** Column header for a field — the CreditField NAME (what the parser matches). Falls back to the
 *  fieldId only if a name was not resolved (a non-round-tripping last resort — see fieldName docs). */
function fieldHeader(row: ComputePreviewRow): string {
  return (row.fieldName && row.fieldName.trim()) || row.fieldId || '';
}

/**
 * Write the operator-reuploadable credit-upload xlsx from the preview's OK rows ONLY.
 * Rows that are not OK, or carry no numeric points, or have no resolvable credit field, are excluded
 * (they can never credit). Multiple OK rows for the SAME (outlet × field) are SUMMED into the one cell
 * the wide template allows (which also side-steps the parser's in-file duplicate-row ERROR).
 * Returns the number of outlet rows written.
 */
export async function writeCreditUploadXlsx(preview: ComputePreview, out: XlsxStreamWriter): Promise<number> {
  const eligible = preview.rows.filter(
    (r) =>
      r.status === 'OK' &&
      typeof r.points === 'number' &&
      Number.isInteger(r.points) && // POINTS are a whole count; the parser rejects >1-decimal values
      fieldHeader(r) !== '',
  );
  // Audit I3: deductions the client's upload switch would refuse (setting ON, upload switch OFF) are NOT written —
  // the credit file carries the credits only; the About sheet lists them as not exportable.
  const notExportable = preview.deductionsNotExportable ? eligible.filter((r) => (r.points as number) < 0) : [];
  const okRows = preview.deductionsNotExportable ? eligible.filter((r) => (r.points as number) >= 0) : eligible;

  // Field columns: first-seen order, keyed by the resolved header (the CreditField name the parser
  // matches). Keyed by header rather than fieldId so a (missing-name) fallback can't collide.
  const fieldOrder: string[] = [];
  const seenField = new Set<string>();
  // Outlet rows: first-seen order; keep the first non-empty name seen for each outlet.
  const outletOrder: string[] = [];
  const outletName = new Map<string, string>();
  // (outletCode → header → summed whole points).
  const cell = new Map<string, Map<string, number>>();
  // (outletCode → header → Σ positive / Σ negative rows) — to name a cell where a credit and a deduction were netted.
  const parts = new Map<string, Map<string, { credit: number; deduction: number }>>();
  // (outletCode → header → narration) — quarter rows only; monthly narration cells stay blank (unchanged).
  const narr = new Map<string, Map<string, string>>();
  let deductionRowsIn = 0;

  for (const r of okRows) {
    const header = fieldHeader(r);
    if (!seenField.has(header)) {
      seenField.add(header);
      fieldOrder.push(header);
    }
    if (!outletName.has(r.outletCode)) {
      outletOrder.push(r.outletCode);
      outletName.set(r.outletCode, (r.outletName && r.outletName.trim()) || r.outletCode);
    } else if (
      (!outletName.get(r.outletCode) || outletName.get(r.outletCode) === r.outletCode) &&
      r.outletName &&
      r.outletName.trim()
    ) {
      outletName.set(r.outletCode, r.outletName.trim());
    }
    let byField = cell.get(r.outletCode);
    if (!byField) {
      byField = new Map<string, number>();
      cell.set(r.outletCode, byField);
    }
    const pts = r.points as number;
    byField.set(header, (byField.get(header) ?? 0) + pts);
    if (pts < 0) deductionRowsIn++;
    let byFieldP = parts.get(r.outletCode);
    if (!byFieldP) parts.set(r.outletCode, (byFieldP = new Map()));
    const pp = byFieldP.get(header) ?? { credit: 0, deduction: 0 };
    if (pts > 0) pp.credit += pts;
    else if (pts < 0) pp.deduction += -pts;
    byFieldP.set(header, pp);
    // Quarter rows carry a narration naming the quarter; the first one per (outlet × field) fills the cell.
    if (r.narration) {
      let byFieldN = narr.get(r.outletCode);
      if (!byFieldN) narr.set(r.outletCode, (byFieldN = new Map<string, string>()));
      if (!byFieldN.has(header)) byFieldN.set(header, r.narration);
    }
  }

  // Row 0 is the TITLE and row 1 the header — the exact layout parseCreditUpload expects (it reads headers at
  // index 1, data at index 2+). Header row: fixed cols + value cols + narration cols (value cols THEN narration).
  // A quarter file names the quarter AND the month to upload it under (credit batches are month-keyed).
  const title = preview.quarter
    ? `Credits & Payouts Data — ${preview.quarter.label} (${preview.quarter.fyLabel}) — upload under ${monthLabel(preview.quarter.creditPeriod)}`
    : `Credits & Payouts Data — ${monthLabel(preview.period)}`;
  const sheet = await out.addSheet(CREDIT_SHEET_NAME, [title]);
  await sheet.addRow([OUTLET_ID_HEADER, OUTLET_NAME_HEADER, ...fieldOrder, ...fieldOrder.map((f) => `${f}${NARRATION_SUFFIX}`)]);

  // Data rows: one per outlet. Value = whole points (blank when this outlet has no such field).
  // Narration cells are present but blank — the parser treats them as optional display text.
  // Returns (owner 2026-12-21): a NEGATIVE cell carries the narration "Deduction — returns exceeded sales", or — when a
  // credit and a deduction of the same (outlet × field) were netted into it — "Net of credit +X and deduction −Y
  // (returns)" (it reaches the passbook line when the file is uploaded).
  const totals = { creditedCells: 0, credited: 0, deductedCells: 0, deducted: 0 };
  const netted: NettedCell[] = [];
  for (const code of outletOrder) {
    const byField = cell.get(code) ?? new Map<string, number>();
    const row: (string | number)[] = [code, outletName.get(code) ?? code];
    for (const f of fieldOrder) {
      const v = byField.get(f);
      row.push(v === undefined ? '' : v);
      if (typeof v === 'number' && v > 0) {
        totals.creditedCells++;
        totals.credited += v;
      } else if (typeof v === 'number' && v < 0) {
        totals.deductedCells++;
        totals.deducted += -v;
      }
      const pp = parts.get(code)?.get(f);
      if (pp && pp.credit > 0 && pp.deduction > 0) netted.push({ outlet: code, field: f, credit: pp.credit, deduction: pp.deduction, net: v as number });
    }
    const byFieldN = narr.get(code);
    for (const f of fieldOrder) {
      const v = byField.get(f);
      const pp = parts.get(code)?.get(f);
      const own = byFieldN?.get(f);
      let n = own ?? '';
      if (typeof v === 'number' && v < 0) {
        const label = pp && pp.credit > 0 ? nettedNarration(pp.credit, pp.deduction) : DEDUCTION_NARRATION;
        n = own ? `${label} · ${own}` : label;
      }
      row.push(n);
    }
    await sheet.addRow(row);
  }
  // The About sheet is written ONLY when a deduction row went into the file (counted BEFORE netting — audit surfaces #1)
  // or deductions were left out (upload switch OFF); a file without deductions is byte-identical to before. It is the
  // SECOND sheet — the credits upload reads only the first.
  if (deductionRowsIn > 0 || notExportable.length > 0 || preview.deductionsOnlyAfter) {
    await writeDeductionAboutSheet(preview, out, totals, { deductionRowsIn, netted, notExportable });
  }
  return outletOrder.length;
}

/** Narration of a deduction cell in the credit-upload file. */
export const DEDUCTION_NARRATION = 'Deduction — returns exceeded sales';

interface NettedCell {
  outlet: string;
  field: string;
  credit: number;
  deduction: number;
  net: number;
}

const gIN = (n: number) => Math.round(n).toLocaleString('en-IN');

/** Narration of a cell where a credit and a deduction (returns) of the same outlet × field were netted. */
export function nettedNarration(credit: number, deduction: number): string {
  return `Net of credit +${gIN(credit)} and deduction −${gIN(deduction)} (returns)`;
}

/**
 * "About" sheet of a credit-upload file with deductions (owner 2026-12-21): what the negative cells are, the totals
 * (credited / deducted / net, by cell), every netted cell, deductions left out because the client's upload switch is
 * OFF, how to apply them and what the upload does when the switch is off. Plain words, one line per row.
 */
async function writeDeductionAboutSheet(
  preview: ComputePreview,
  out: XlsxStreamWriter,
  t: { creditedCells: number; credited: number; deductedCells: number; deducted: number },
  x: { deductionRowsIn: number; netted: NettedCell[]; notExportable: ComputePreview['rows'] },
): Promise<void> {
  const g = gIN;
  const about = await out.addSheet('About', ['About this file']);
  const lines: string[] = [];
  if (preview.deductionsOnlyAfter) {
    const d = preview.deductionsOnlyAfter;
    lines.push(
      `DEDUCTIONS ONLY — this period's credits were already released by ${d.releasedBy.join('; ') || 'an earlier release'}. ` +
        `This file carries only the ${g(d.rows)} deduction${d.rows === 1 ? '' : 's'} (outlet × field) no earlier file deducted — no credits. ` +
        'Upload it in Credits & Payouts → Upload to deduct them; it cannot be downloaded as a second deductions file for the same rows.',
    );
  }
  if (x.notExportable.length > 0) {
    const pts = x.notExportable.reduce((s, r) => s - (r.points as number), 0);
    lines.push(
      `NOT EXPORTABLE — this client's credit-upload deduction switch is OFF, so ${g(x.notExportable.length)} deduction row${
        x.notExportable.length === 1 ? '' : 's'
      } (−${g(pts)} pts, returns exceeded sales) are NOT in this file and cannot be applied. Ask Gifsy to turn deductions on, then re-run.`,
    );
    for (const r of x.notExportable) lines.push(`  Not exportable — upload switch is OFF: ${r.outletCode} · ${fieldHeader(r)} · −${g(-(r.points as number))} pts`);
  }
  if (x.deductionRowsIn > 0) {
    lines.push(
      `Negative values are DEDUCTIONS — sales returns exceeded sales on rate rules (narration "${DEDUCTION_NARRATION}"). ${g(x.deductionRowsIn)} deduction row${x.deductionRowsIn === 1 ? '' : 's'} went into this file.`,
      `Credited: ${g(t.creditedCells)} cell${t.creditedCells === 1 ? '' : 's'}, +${g(t.credited)} pts · Deducted: ${g(t.deductedCells)} cell${t.deductedCells === 1 ? '' : 's'}, −${g(t.deducted)} pts · Net: ${t.credited - t.deducted < 0 ? '−' : ''}${g(Math.abs(t.credited - t.deducted))} pts.`,
      'Rows of the same outlet and credit field are added into one cell, so a credit and a deduction on the same field show as their net value.',
    );
    if (x.netted.length > 0) {
      lines.push(`Netted cells (${g(x.netted.length)}) — outlet · field · credit · deduction · net in the file:`);
      for (const c of x.netted) {
        lines.push(`  ${c.outlet} · ${c.field} · +${g(c.credit)} · −${g(c.deduction)} · ${c.net < 0 ? '−' : ''}${g(Math.abs(c.net))}`);
      }
    }
    lines.push(
      'Nothing has been deducted yet. The points are deducted only when this file is uploaded in Credits & Payouts → Upload and the batch is confirmed.',
      "Deductions are applied only when this client's credit-upload deduction switch is ON. If it is OFF the upload refuses the negative rows (\"Amount cannot be negative\") — remove them or ask Gifsy to turn deductions on.",
      "A deduction can take an outlet's wallet below zero; it is then repaid from future points.",
    );
  }
  for (const line of lines) await about.addRow([line]);
}

// ─── Preview report (human review) ─────────────────────────────────────────────

/** Column headers of the "Preview Rows" sheet — stable, explicit order. */
export const PREVIEW_REPORT_COLUMNS = [
  'Outlet Code',
  'Outlet Name',
  'Program',
  'KPI Code',
  'Achievement',
  'Target',
  'Status',
  'Points',
  'Reason / Explanation',
  'Rule Name',
  'Rule ID',
  'Rule Version',
] as const;

/**
 * Summary columns (both reports, KYC gate — owner 2026-12-02): the distinct outlets of THIS report whose award was NOT
 * paid for the period (KYC not approved / owner account inactive — never paid later), and what they would have been
 * paid. Each such row is listed in the rows sheet as Skip with its reason.
 */
const KYC_EXCLUDED_COLUMN = 'Outlets Not Paid — KYC Not Approved or Owner Account Inactive';
const KYC_POINTS_COLUMN = 'Points Not Paid (KYC)';
const KYC_PAYOUT_COLUMN = 'Payout Not Paid (₹, KYC)';

/**
 * Distinct outlets of `rows` NOT PAID for KYC — outlets whose only withheld rows are DEDUCTIONS are not "not paid"
 * (re-audit #4, matches the page banner); they are counted by kycDeductionOutlets.
 */
function kycExcludedOutlets(rows: ComputePreviewRow[]): number {
  return new Set(rows.filter((r) => r.skipKind === 'KYC_NOT_APPROVED' && (r.withheldAmount ?? 0) >= 0).map((r) => r.outletCode)).size;
}

/** Distinct outlets of `rows` with a withheld DEDUCTION (negative points never charged to a non-payable outlet). */
function kycDeductionOutlets(rows: ComputePreviewRow[]): number {
  return new Set(rows.filter((r) => r.skipKind === 'KYC_NOT_APPROVED' && (r.withheldAmount ?? 0) < 0).map((r) => r.outletCode)).size;
}

/** Σ what the KYC-withheld rows of `rows` would have paid (credits only — a withheld deduction is summed apart). */
function kycWithheld(rows: ComputePreviewRow[]): number {
  return rows.reduce((s, r) => s + (r.skipKind === 'KYC_NOT_APPROVED' && (r.withheldAmount ?? 0) > 0 ? r.withheldAmount ?? 0 : 0), 0);
}

/** Σ magnitudes of the KYC-withheld DEDUCTION rows (negative points never charged to a non-payable outlet). */
function kycWithheldDeductions(rows: ComputePreviewRow[]): number {
  return rows.reduce((s, r) => s + (r.skipKind === 'KYC_NOT_APPROVED' && (r.withheldAmount ?? 0) < 0 ? -(r.withheldAmount as number) : 0), 0);
}

/** Summary columns added ONLY when the run has deduction / held-at-0 rows (owner 2026-12-21; else unchanged). */
export const DEDUCTION_SUMMARY_COLUMNS = {
  credited: 'Points Credited (positive rows)',
  deducted: 'Points Deducted (returns exceeded sales)',
  deductionRows: 'Deduction Rows',
  net: 'Net Points',
  kycDeductions: 'Deductions Not Applied (KYC)',
  kycDeductionOutlets: 'Outlets With Deductions Not Applied (KYC)',
  held: 'Rows Held at 0 (returns exceeded sales)',
  payoutNotDeducted: "Payout Not Deducted (₹) — ₹ payouts can't be negative",
} as const;

/** Column headers of the "Summary" sheet. */
export const PREVIEW_SUMMARY_COLUMNS = [
  'Client',
  'Period',
  'Total',
  'OK',
  'Skip',
  'Error',
  'No Rule',
  'Total Points',
  'Engine Disabled',
  KYC_EXCLUDED_COLUMN,
  KYC_POINTS_COLUMN,
] as const;

function num(v: number | null | undefined): number | string {
  return typeof v === 'number' && Number.isFinite(v) ? v : '';
}

/**
 * The "Reason / Explanation" cell: a non-OK row's reason, an OK row's explanation, and — when an OK row paid 0 for a
 * stated reason (an opt-in gate failReason, or "No <KPI> target") — "<reason> — <explanation>". A row with only one
 * of the two is byte-identical to before.
 */
function reasonCell(r: ComputePreviewRow): string {
  return [r.reason, r.explanation].filter((x): x is string => typeof x === 'string' && x !== '').join(' — ');
}

function statusCounts(rows: ComputePreviewRow[]) {
  const counts = { ok: 0, skip: 0, error: 0, noRule: 0 };
  for (const r of rows) {
    if (r.status === 'OK') counts.ok++;
    else if (r.status === 'SKIP') counts.skip++;
    else if (r.status === 'ERROR') counts.error++;
    else counts.noRule++;
  }
  return counts;
}

/**
 * Write the full human-readable preview report: a "Preview Rows" sheet (one row per preview row, EVERY
 * status, with the math explanation) + a "Summary" sheet (the run's counts + total points + the
 * engine-disabled flag). This is what the operator shares with the client offline for approval before
 * re-uploading the credit-upload file. Returns the number of preview rows written.
 */
export async function writePreviewReportXlsx(preview: ComputePreview, out: XlsxStreamWriter): Promise<number> {
  // POINTS report: exclude PAYOUT rows (they live in the payout report). NO_RULE rows carry no award type
  // and belong here (the primary view). Keeping this symmetric with the payout report means the counts
  // reconcile — a mixed run no longer shows PAYOUT outlets as OK/blank-points with a summary that counts
  // them in OK but not in Total Points.
  const pointsRows = preview.rows.filter((r) => r.awardType !== 'PAYOUT');

  const sheet = new JsonSheet(out, 'Preview Rows');
  for (const r of pointsRows) {
    await sheet.add({
      'Outlet Code': r.outletCode,
      'Outlet Name': (r.outletName && r.outletName.trim()) || '',
      Program: (r.program && r.program.trim()) || '',
      'KPI Code': r.kpiCode,
      Achievement: num(r.achievement),
      Target: num(r.target),
      Status: r.status,
      // Whole points only on OK rows; blank otherwise (no points to show).
      Points: r.status === 'OK' ? num(r.points) : '',
      // SKIP/ERROR/NO_RULE carry a `reason`; OK rows carry the trace `explanation` (+ a `reason` when they paid 0).
      'Reason / Explanation': reasonCell(r),
      // Display name (blank when the rule is unnamed or there is no rule) — the Rule ID stays the identity.
      'Rule Name': r.ruleName ?? '',
      'Rule ID': r.ruleId ?? '',
      'Rule Version': typeof r.ruleVersion === 'number' ? r.ruleVersion : '',
    });
  }
  const written = await sheet.end();

  // Points-only counts (the preview counts cover ALL rows, points + payout).
  const counts = statusCounts(pointsRows);
  const summary = new JsonSheet(out, 'Summary');
  await summary.add({
    Client: preview.clientId,
    Period: preview.period,
    Total: pointsRows.length,
    OK: counts.ok,
    Skip: counts.skip,
    Error: counts.error,
    'No Rule': counts.noRule,
    'Total Points': preview.totalPoints,
    'Engine Disabled': preview.engineDisabled,
    [KYC_EXCLUDED_COLUMN]: kycExcludedOutlets(pointsRows),
    [KYC_POINTS_COLUMN]: kycWithheld(pointsRows),
    // Returns (owner 2026-12-21): positive, negative and net shown separately — present only when there are any.
    ...(preview.deductions
      ? {
          [DEDUCTION_SUMMARY_COLUMNS.credited]: preview.totalPoints,
          [DEDUCTION_SUMMARY_COLUMNS.deducted]: -preview.deductions.points,
          [DEDUCTION_SUMMARY_COLUMNS.deductionRows]: preview.deductions.rows,
          [DEDUCTION_SUMMARY_COLUMNS.net]: preview.deductions.netPoints,
        }
      : {}),
    ...(kycWithheldDeductions(pointsRows) > 0
      ? {
          [DEDUCTION_SUMMARY_COLUMNS.kycDeductionOutlets]: kycDeductionOutlets(pointsRows),
          [DEDUCTION_SUMMARY_COLUMNS.kycDeductions]: -kycWithheldDeductions(pointsRows),
        }
      : {}),
    ...(pointsRows.some((r) => r.status === 'OK' && r.returns === 'HELD_AT_ZERO')
      ? { [DEDUCTION_SUMMARY_COLUMNS.held]: pointsRows.filter((r) => r.status === 'OK' && r.returns === 'HELD_AT_ZERO').length }
      : {}),
  });
  await summary.end();
  return written;
}

// ─── Payout report (report-only; NEVER credited) ─────────────────────────────────

/** Column headers of the "Payout Rows" sheet. */
export const PAYOUT_REPORT_COLUMNS = [
  'Outlet Code',
  'Outlet Name',
  'Program',
  'KPI Code',
  'Achievement',
  'Target',
  'Status',
  'Payout (INR)',
  'Reason / Explanation',
  'Rule Name',
  'Rule ID',
  'Rule Version',
] as const;

/** Column headers of the payout "Summary" sheet. */
export const PAYOUT_SUMMARY_COLUMNS = [
  'Client',
  'Period',
  'Payout Rows',
  'OK',
  'Skip',
  'Error',
  'No Rule',
  'Total Payout (INR)',
  KYC_EXCLUDED_COLUMN,
  KYC_PAYOUT_COLUMN,
] as const;

/**
 * Write the PAYOUT report the operator shares with the client offline.
 *
 * PAYOUT is COMPUTE-TO-REPORT only (owner directive 2026-10-21 — PAYOUT-COMPUTE-REPORT.md): the engine
 * never credits or pays it. This report lists every PAYOUT row (one per outlet × PAYOUT rule, every
 * status) with the computed amount in WHOLE INR on OK rows, plus a summary. After the client approves it
 * offline, the final payment status is uploaded through the existing payout flow — not here.
 *
 * Only rows whose resolved rule output is a PAYOUT award are included (the engine sets `payoutRupees` and
 * clears `points` for those). POINTS rows live in the credit-upload file + preview report, not here.
 * Returns the number of payout rows written.
 */
export async function writePayoutReportXlsx(preview: ComputePreview, out: XlsxStreamWriter): Promise<number> {
  const payoutRows = preview.rows.filter((r) => r.awardType === 'PAYOUT');

  const sheet = new JsonSheet(out, 'Payout Rows');
  for (const r of payoutRows) {
    await sheet.add({
      'Outlet Code': r.outletCode,
      'Outlet Name': (r.outletName && r.outletName.trim()) || '',
      Program: (r.program && r.program.trim()) || '',
      'KPI Code': r.kpiCode,
      Achievement: num(r.achievement),
      Target: num(r.target),
      Status: r.status,
      // Whole INR only on OK rows; blank otherwise (no amount to pay).
      'Payout (INR)': r.status === 'OK' ? num(r.payoutRupees) : '',
      // SKIP/ERROR/NO_RULE carry a `reason`; OK rows carry the trace `explanation` (+ a `reason` when they paid 0).
      'Reason / Explanation': reasonCell(r),
      // Display name (blank when the rule is unnamed or there is no rule) — the Rule ID stays the identity.
      'Rule Name': r.ruleName ?? '',
      'Rule ID': r.ruleId ?? '',
      'Rule Version': typeof r.ruleVersion === 'number' ? r.ruleVersion : '',
    });
  }
  const written = await sheet.end();

  // Payout-specific counts (the preview counts cover ALL rows, points + payout).
  const counts = statusCounts(payoutRows);
  const heldPayout = payoutRows.filter((r) => r.status === 'OK' && r.returns === 'HELD_AT_ZERO');
  const payoutNotDeducted = heldPayout.reduce((s, r) => s + Math.round(Math.abs(r.returnsWouldBe ?? 0)), 0);
  const summary = new JsonSheet(out, 'Summary');
  await summary.add({
    Client: preview.clientId,
    Period: preview.period,
    'Payout Rows': payoutRows.length,
    OK: counts.ok,
    Skip: counts.skip,
    Error: counts.error,
    'No Rule': counts.noRule,
    'Total Payout (INR)': preview.totalPayoutRupees,
    [KYC_EXCLUDED_COLUMN]: kycExcludedOutlets(payoutRows),
    [KYC_PAYOUT_COLUMN]: kycWithheld(payoutRows),
    // Returns (owner 2026-12-21): payout rows held at 0 and the ₹ the maths would have deducted (informational only).
    ...(heldPayout.length > 0 ? { [DEDUCTION_SUMMARY_COLUMNS.held]: heldPayout.length } : {}),
    // The ₹ would-be amount is carried only for tenants that allow negative rate points (returnsWouldBe on PAYOUT rows).
    ...(payoutNotDeducted > 0 ? { [DEDUCTION_SUMMARY_COLUMNS.payoutNotDeducted]: payoutNotDeducted } : {}),
  });
  await summary.end();
  return written;
}
