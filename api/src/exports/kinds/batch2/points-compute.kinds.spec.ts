import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import * as XLSX from 'xlsx';
import { aoaToSheetSafe, buildXlsx } from '../../../common/xlsx';
import type { JwtPayload } from '../../../common/decorators/current-user.decorator';
import { ExportRefusedException } from '../../export-kinds';
import { PointsComputeService } from '../../../points-engine/points-compute.service';
import type { ComputePreview, ComputePreviewRow } from '../../../points-engine/points-compute.types';
import { TenantSettingsService } from '../../../tenant/tenant-settings.service';
import { SalesMonthClosedGuard } from '../../../sales-import/months/sales-month-closed.guard';
import {
  POINTS_CREDIT_UPLOAD_KIND,
  POINTS_ENGINE_DISABLED_MESSAGE,
  POINTS_PAYOUT_REPORT_KIND,
  POINTS_PREVIEW_REPORT_KIND,
} from './points-compute.kinds';
import { ctxFor, expectSameWorkbook, readBook, renderKind } from './parity.support-spec';

// ═══ REFERENCE COPY of the old in-memory builders (points-compute-export.helper.ts before the Downloads page) ═════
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
 * Build the operator-reuploadable credit-upload xlsx from the preview's OK rows ONLY.
 * Rows that are not OK, or carry no numeric points, or have no resolvable credit field, are excluded
 * (they can never credit). Multiple OK rows for the SAME (outlet × field) are SUMMED into the one cell
 * the wide template allows (which also side-steps the parser's in-file duplicate-row ERROR).
 */
function old_buildCreditUploadXlsx(preview: ComputePreview): Buffer {
  const okRows = preview.rows.filter(
    (r) =>
      r.status === 'OK' &&
      typeof r.points === 'number' &&
      Number.isInteger(r.points) && // POINTS are a whole count; the parser rejects >1-decimal values
      fieldHeader(r) !== '',
  );

  // Field columns: first-seen order, keyed by the resolved header (the CreditField name the parser
  // matches). Keyed by header rather than fieldId so a (missing-name) fallback can't collide.
  const fieldOrder: string[] = [];
  const seenField = new Set<string>();
  // Outlet rows: first-seen order; keep the first non-empty name seen for each outlet.
  const outletOrder: string[] = [];
  const outletName = new Map<string, string>();
  // (outletCode → header → summed whole points).
  const cell = new Map<string, Map<string, number>>();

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
    byField.set(header, (byField.get(header) ?? 0) + (r.points as number));
  }

  // Header row: fixed cols + value cols + narration cols (value cols THEN narration cols, as template).
  const headers: string[] = [
    OUTLET_ID_HEADER,
    OUTLET_NAME_HEADER,
    ...fieldOrder,
    ...fieldOrder.map((f) => `${f}${NARRATION_SUFFIX}`),
  ];

  // Data rows: one per outlet. Value = whole points (blank when this outlet has no such field).
  // Narration cells are present but blank — the parser treats them as optional display text.
  const dataRows: (string | number)[][] = outletOrder.map((code) => {
    const byField = cell.get(code) ?? new Map<string, number>();
    const row: (string | number)[] = [code, outletName.get(code) ?? code];
    for (const f of fieldOrder) {
      const v = byField.get(f);
      row.push(v === undefined ? '' : v);
    }
    for (let i = 0; i < fieldOrder.length; i++) row.push('');
    return row;
  });

  // aoa (NOT json_to_sheet) so row 0 is the TITLE and row 1 is the header — the exact layout
  // parseCreditUpload expects (it reads headers at index 1, data at index 2+).
  const wsData: (string | number)[][] = [
    [`Credits & Payouts Data — ${monthLabel(preview.period)}`],
    headers,
    ...dataRows,
  ];

  const ws = aoaToSheetSafe(wsData);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, CREDIT_SHEET_NAME);
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}

// ─── Preview report (human review) ─────────────────────────────────────────────

/** Column headers of the "Preview Rows" sheet — stable, explicit order. */
const PREVIEW_REPORT_COLUMNS = [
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
 * The ONE intentional addition since this reference was taken (KYC gate, owner 2026-12-02): both Summary sheets count
 * the distinct outlets of the report whose row was withheld (`skipKind: 'KYC_NOT_APPROVED'`).
 */
const KYC_COL = 'Outlets Not Paid — KYC Not Approved or Owner Account Inactive';
const kycOutlets = (rows: ComputePreviewRow[]) => new Set(rows.filter((r) => r.skipKind === 'KYC_NOT_APPROVED').map((r) => r.outletCode)).size;
const kycWithheld = (rows: ComputePreviewRow[]) => rows.reduce((s, r) => s + (r.skipKind === 'KYC_NOT_APPROVED' ? r.withheldAmount ?? 0 : 0), 0);

/** Column headers of the "Summary" sheet. */
const PREVIEW_SUMMARY_COLUMNS = [
  'Client',
  'Period',
  'Total',
  'OK',
  'Skip',
  'Error',
  'No Rule',
  'Total Points',
  'Engine Disabled',
  KYC_COL,
] as const;

function num(v: number | null | undefined): number | string {
  return typeof v === 'number' && Number.isFinite(v) ? v : '';
}

/**
 * Build the full human-readable preview report: a "Preview Rows" sheet (one row per preview row, EVERY
 * status, with the math explanation) + a "Summary" sheet (the run's counts + total points + the
 * engine-disabled flag). This is what the operator shares with the client offline for approval before
 * re-uploading the credit-upload file.
 */
function old_buildPreviewReportXlsx(preview: ComputePreview): Buffer {
  // POINTS report: exclude PAYOUT rows (they live in the payout report). NO_RULE rows carry no award type
  // and belong here (the primary view). Keeping this symmetric with buildPayoutReportXlsx means the counts
  // reconcile — a mixed run no longer shows PAYOUT outlets as OK/blank-points with a summary that counts
  // them in OK but not in Total Points.
  const pointsRows = preview.rows.filter((r) => r.awardType !== 'PAYOUT');

  const rows: Record<string, unknown>[] = pointsRows.map((r) => ({
    'Outlet Code': r.outletCode,
    'Outlet Name': (r.outletName && r.outletName.trim()) || '',
    Program: (r.program && r.program.trim()) || '',
    'KPI Code': r.kpiCode,
    Achievement: num(r.achievement),
    Target: num(r.target),
    Status: r.status,
    // Whole points only on OK rows; blank otherwise (no points to show).
    Points: r.status === 'OK' ? num(r.points) : '',
    // SKIP/ERROR/NO_RULE carry a `reason`; OK rows carry the trace `explanation`.
    'Reason / Explanation': r.reason ?? r.explanation ?? '',
    'Rule Name': r.ruleName ?? '',
    'Rule ID': r.ruleId ?? '',
    'Rule Version': typeof r.ruleVersion === 'number' ? r.ruleVersion : '',
  }));

  // Points-only counts (the preview counts cover ALL rows, points + payout).
  const counts = { ok: 0, skip: 0, error: 0, noRule: 0 };
  for (const r of pointsRows) {
    if (r.status === 'OK') counts.ok++;
    else if (r.status === 'SKIP') counts.skip++;
    else if (r.status === 'ERROR') counts.error++;
    else counts.noRule++;
  }

  const summary: Record<string, unknown>[] = [
    {
      Client: preview.clientId,
      Period: preview.period,
      Total: pointsRows.length,
      OK: counts.ok,
      Skip: counts.skip,
      Error: counts.error,
      'No Rule': counts.noRule,
      'Total Points': preview.totalPoints,
      'Engine Disabled': preview.engineDisabled,
      [KYC_COL]: kycOutlets(pointsRows),
      'Points Not Paid (KYC)': kycWithheld(pointsRows),
    },
  ];

  return buildXlsx([
    { name: 'Preview Rows', rows },
    { name: 'Summary', rows: summary },
  ]);
}

// ─── Payout report (report-only; NEVER credited) ─────────────────────────────────

/** Column headers of the "Payout Rows" sheet. */
const PAYOUT_REPORT_COLUMNS = [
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
const PAYOUT_SUMMARY_COLUMNS = [
  'Client',
  'Period',
  'Payout Rows',
  'OK',
  'Skip',
  'Error',
  'No Rule',
  'Total Payout (INR)',
  KYC_COL,
] as const;

/**
 * Build the PAYOUT report the operator shares with the client offline.
 *
 * PAYOUT is COMPUTE-TO-REPORT only (owner directive 2026-10-21 — PAYOUT-COMPUTE-REPORT.md): the engine
 * never credits or pays it. This report lists every PAYOUT row (one per outlet × PAYOUT rule, every
 * status) with the computed amount in WHOLE INR on OK rows, plus a summary. After the client approves it
 * offline, the final payment status is uploaded through the existing payout flow — not here.
 *
 * Only rows whose resolved rule output is a PAYOUT award are included (the engine sets `payoutRupees` and
 * clears `points` for those). POINTS rows live in the credit-upload file + preview report, not here.
 */
function old_buildPayoutReportXlsx(preview: ComputePreview): Buffer {
  const payoutRows = preview.rows.filter((r) => r.awardType === 'PAYOUT');

  const rows: Record<string, unknown>[] = payoutRows.map((r) => ({
    'Outlet Code': r.outletCode,
    'Outlet Name': (r.outletName && r.outletName.trim()) || '',
    Program: (r.program && r.program.trim()) || '',
    'KPI Code': r.kpiCode,
    Achievement: num(r.achievement),
    Target: num(r.target),
    Status: r.status,
    // Whole INR only on OK rows; blank otherwise (no amount to pay).
    'Payout (INR)': r.status === 'OK' ? num(r.payoutRupees) : '',
    // SKIP/ERROR/NO_RULE carry a `reason`; OK rows carry the trace `explanation`.
    'Reason / Explanation': r.reason ?? r.explanation ?? '',
    'Rule Name': r.ruleName ?? '',
    'Rule ID': r.ruleId ?? '',
    'Rule Version': typeof r.ruleVersion === 'number' ? r.ruleVersion : '',
  }));

  // Payout-specific counts (the preview counts cover ALL rows, points + payout).
  const counts = { ok: 0, skip: 0, error: 0, noRule: 0 };
  for (const r of payoutRows) {
    if (r.status === 'OK') counts.ok++;
    else if (r.status === 'SKIP') counts.skip++;
    else if (r.status === 'ERROR') counts.error++;
    else counts.noRule++;
  }

  const summary: Record<string, unknown>[] = [
    {
      Client: preview.clientId,
      Period: preview.period,
      'Payout Rows': payoutRows.length,
      OK: counts.ok,
      Skip: counts.skip,
      Error: counts.error,
      'No Rule': counts.noRule,
      'Total Payout (INR)': preview.totalPayoutRupees,
      [KYC_COL]: kycOutlets(payoutRows),
      'Payout Not Paid (₹, KYC)': kycWithheld(payoutRows),
    },
  ];

  return buildXlsx([
    { name: 'Payout Rows', rows },
    { name: 'Summary', rows: summary },
  ]);
}

// ═══ Fixture ═════════════════════════════════════════════════════════════════════════════════════════════════

/** Real exceljs build + SheetJS read-backs: explicit headroom for a loaded full-suite run (alone: well under 1 s). */
const XLSX_TIMEOUT = 30_000;

const ADMIN = { sub: 'u1', role: 'CLIENT_ADMIN', clientId: 'bajaj', phone: '', name: 'A' } as JwtPayload;

function row(i: number, over: Partial<ComputePreviewRow> = {}): ComputePreviewRow {
  const status = (['OK', 'OK', 'OK', 'SKIP', 'ERROR', 'NO_RULE'] as const)[i % 6];
  const payout = i % 7 === 0;
  return {
    outletCode: `O${String(i % 900).padStart(4, '0')}`,
    outletName: i % 11 ? ` Shop ${i % 900} ` : i === 11 ? '=evil()' : null,
    program: i % 2 ? 'Gold' : null,
    kpiCode: i % 3 ? 'VOL' : 'FOCUS',
    ruleId: status === 'NO_RULE' ? undefined : `rule-${i % 4}`,
    ruleVersion: status === 'NO_RULE' ? undefined : (i % 3) + 1,
    awardType: status === 'NO_RULE' ? undefined : payout ? 'PAYOUT' : 'POINTS',
    fieldId: `f${i % 3}`,
    fieldName: i % 13 ? ['Monthly Points', 'Focus Points', 'Bonus'][i % 3] : undefined,
    status,
    points: status === 'OK' && !payout ? (i % 17 === 0 ? 2.5 : i * 3) : undefined,
    payoutRupees: status === 'OK' && payout ? i * 10 : undefined,
    achievement: i % 5 ? i * 1.5 : null,
    target: i % 6 ? i * 2 : Number.NaN,
    reason: status === 'OK' ? undefined : `why ${i}`,
    explanation: status === 'OK' ? `@${i} = achieved × rate` : undefined,
    // KYC gate rows (owner 2026-12-02): some SKIP rows are withheld-for-KYC (award type + rule kept).
    ...(status === 'SKIP' && i % 4 === 1 ? { skipKind: 'KYC_NOT_APPROVED' as const, withheldAmount: i * 2 } : {}),
    ...over,
  };
}

function preview(n: number, over: Partial<ComputePreview> = {}): ComputePreview {
  return {
    clientId: 'bajaj',
    period: '2026-07',
    counts: { total: n, ok: 0, skip: 0, error: 0, noRule: 0 },
    totalPoints: 12345,
    totalPayoutRupees: 678,
    rows: Array.from({ length: n }, (_, i) => row(i)),
    engineDisabled: false,
    directCreditEnabled: false,
    ruleVersionsUsed: [],
    sourceKey: 'k',
    payoutKey: 'pk',
    ...over,
  };
}

function setup(p: ComputePreview, opts: { engineEnabled?: boolean } = {}) {
  const compute = { previewCompute: jest.fn().mockResolvedValue(p), refreshImportedMonths: jest.fn().mockResolvedValue(undefined) };
  const settings = { getPointsEngineFlagsUncached: jest.fn().mockResolvedValue({ enabled: opts.engineEnabled ?? true }) };
  const prisma = {
    client: { findUnique: jest.fn().mockResolvedValue({ features: {}, status: 'ACTIVE' }) },
    // Client-format payout report switch (owner 2026-12-02): no payoutTracker row → the standard payout report.
    programSetting: { findUnique: jest.fn().mockResolvedValue(null) },
    salesImportApply: { findFirst: jest.fn().mockResolvedValue(null) },
    salesMonthStatus: { findUnique: jest.fn().mockResolvedValue(null) },
    auditLog: { create: jest.fn().mockResolvedValue({}), findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn().mockResolvedValue(null) },
    // Pay-a-period-once ledger (owner 2026-12-02): earlier engine batches / reversals / actor names + the lock.
    creditBatch: { findMany: jest.fn().mockResolvedValue([]) },
    creditReversal: { findMany: jest.fn().mockResolvedValue([]) },
    user: { findMany: jest.fn().mockResolvedValue([]) },
    exportRequest: {
      findMany: jest.fn().mockResolvedValue([]),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      // Round 6 L-1: the build still owns its request (RUNNING) unless a test says otherwise.
      findFirst: jest.fn().mockResolvedValue({ status: 'RUNNING', claimToken: 'tok' }),
    },
    $executeRaw: jest.fn().mockResolvedValue(0),
    $transaction: jest.fn(),
  };
  prisma.$transaction.mockImplementation((fn: (tx: typeof prisma) => Promise<unknown>) => fn(prisma));
  const ctx = ctxFor(ADMIN, prisma, [
    [PointsComputeService, compute],
    [TenantSettingsService, settings],
  ]);
  return { ctx, compute, settings, prisma };
}

const params = (raw: Record<string, unknown> = { period: '2026-07' }) => POINTS_PREVIEW_REPORT_KIND.parseParams(raw, ADMIN);

describe('points-* export kinds', () => {
  it('parity: credit-upload file (title row, header row, OK rows summed per outlet × field, names) — and it re-reads like the parser', async () => {
    // 1,200 rows: outlet codes cycle every 900 rows (fieldId every 3), so 300 outlet × field pairs carry two OK/skip
    // rows each — the summing path — plus every status/award/name/NaN variant the generator cycles through.
    const p = preview(1200);
    const { ctx, compute } = setup(p);
    const { buffer, rowCount } = await renderKind(POINTS_CREDIT_UPLOAD_KIND, ctx, params({ period: '2026-07' })); // strict: a money file is built only from an unfiltered run
    expectSameWorkbook(buffer, old_buildCreditUploadXlsx(p));
    expect(compute.previewCompute).toHaveBeenCalledWith(ADMIN, { period: '2026-07', program: null, kpiCode: null });
    const aoa = XLSX.utils.sheet_to_json<unknown[]>(XLSX.read(buffer, { type: 'buffer' }).Sheets['Credits & Payouts'], { header: 1, defval: '' });
    expect(aoa[1].slice(0, 2)).toEqual(['Outlet ID', 'Outlet Name']);
    expect(rowCount).toBe(aoa.length - 2);
  }, XLSX_TIMEOUT);

  it('parity: preview report + payout report (Rows + Summary), formula guard, NaN/absent numbers blank', async () => {
    const p = preview(1000); // every generator variant (cycles ≤ 17 rows; '=evil()' at 11, '@12' at 12)
    const { ctx } = setup(p);
    const pr = await renderKind(POINTS_PREVIEW_REPORT_KIND, ctx, params());
    expectSameWorkbook(pr.buffer, old_buildPreviewReportXlsx(p));
    expect(readBook(pr.buffer).sheets['Preview Rows'].aoa.flat()).toContain("'@12 = achieved × rate");
    const po = await renderKind(POINTS_PAYOUT_REPORT_KIND, ctx, params());
    expectSameWorkbook(po.buffer, old_buildPayoutReportXlsx(p));
    expect(po.rowCount).toBe(p.rows.filter((r) => r.awardType === 'PAYOUT').length);
  }, XLSX_TIMEOUT);

  it('parity: empty preview → header-less row sheets + summary; empty credit file keeps title + header', async () => {
    const p = preview(0, { totalPoints: 0, totalPayoutRupees: 0, engineDisabled: true });
    const { ctx } = setup(p);
    expectSameWorkbook((await renderKind(POINTS_PREVIEW_REPORT_KIND, ctx, params())).buffer, old_buildPreviewReportXlsx(p));
    expectSameWorkbook((await renderKind(POINTS_PAYOUT_REPORT_KIND, ctx, params())).buffer, old_buildPayoutReportXlsx(p));
    expectSameWorkbook((await renderKind(POINTS_CREDIT_UPLOAD_KIND, ctx, params())).buffer, old_buildCreditUploadXlsx(p));
  }, XLSX_TIMEOUT);

  it('gates re-checked at build time: engine disabled → 403 (credit file only), OPEN Sales-Import month → 409; export recorded', async () => {
    const off = setup(preview(10), { engineEnabled: false });
    await expect(renderKind(POINTS_CREDIT_UPLOAD_KIND, off.ctx, params())).rejects.toThrow(new ForbiddenException(POINTS_ENGINE_DISABLED_MESSAGE));
    expect(off.compute.previewCompute).not.toHaveBeenCalled();
    await expect(renderKind(POINTS_PREVIEW_REPORT_KIND, off.ctx, params())).resolves.toBeDefined(); // report-only

    const open = setup(preview(10));
    open.prisma.client.findUnique.mockResolvedValue({ features: { salesImport: true }, status: 'ACTIVE' });
    const now = new Date();
    const current = `${now.getUTCFullYear() + 1}-01`; // a future month is OPEN (relative to now, never hardcoded)
    await expect(renderKind(POINTS_PAYOUT_REPORT_KIND, open.ctx, params({ period: current }))).rejects.toBeInstanceOf(ConflictException);
    expect(open.compute.previewCompute).not.toHaveBeenCalled();

    const ok = setup(preview(10));
    await renderKind(POINTS_PREVIEW_REPORT_KIND, ok.ctx, params());
    expect(ok.prisma.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ action: 'EXPORT', entityType: 'SALES_MONTH', actorId: 'u1', newValues: { route: 'previewReport', period: '2026-07' } }),
    });
    // Exactly ONE record per built file (the route's guard does not record the 202 that queued it).
    expect(ok.prisma.auditLog.create).toHaveBeenCalledTimes(1);
  }, XLSX_TIMEOUT);

  it('§3a pending visibility: credit file + payout report refused until the exact outlet set is accepted (then audited with the request id); review report never gated', async () => {
    const pending = preview(10, {
      visibility: {
        month: '2026-07', mode: 'PHOTO_APPROVAL', available: true, windows: 1, openWindowsInMonth: 0,
        outletsApproved: 5, outletsWithData: 8, outletsWaitingReview: 3, outletsOpenWindow: 0, outletsPending: 3,
        countedOutsideDatedScope: 0, excluded: { olderFrequency: 0, notInProgramme: 0, notLive: 0 },
        waitingOutletCodes: ['A', 'B', 'C'], openOutletCodes: [], pendingKey: 'vp_abc',
      },
    });
    const s = setup(pending);
    await expect(renderKind(POINTS_CREDIT_UPLOAD_KIND, s.ctx, params())).rejects.toThrow(/3 outlets will read visibility = NOT approved/);
    await expect(
      renderKind(POINTS_PAYOUT_REPORT_KIND, s.ctx, params({ period: '2026-07', acceptVisibilityPendingKey: 'vp_old' })),
    ).rejects.toBeInstanceOf(ExportRefusedException);
    await expect(renderKind(POINTS_PREVIEW_REPORT_KIND, s.ctx, params())).resolves.toBeDefined();

    const ok = setup(pending);
    await renderKind(POINTS_PAYOUT_REPORT_KIND, { ...ok.ctx, requestId: 'exp-9' }, params({ period: '2026-07', acceptVisibilityPendingKey: 'vp_abc' }));
    expect(ok.prisma.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: 'APPROVE',
        entityType: 'POINTS_ENGINE_VISIBILITY_PENDING_ACCEPTED',
        entityId: 'exp-9',
        metadata: expect.objectContaining({ outletsPending: 3, route: 'payoutReport', exportRequestId: 'exp-9', waitingOutletCodes: ['A', 'B', 'C'] }),
      }),
    });
  }, XLSX_TIMEOUT);

  it('expectedKey: a credit file / payout report built from a run that changed since review is refused (409)', async () => {
    const s = setup(preview(10, { sourceKey: 'pe_new', payoutKey: 'pp_new' }));
    await expect(renderKind(POINTS_CREDIT_UPLOAD_KIND, s.ctx, params({ period: '2026-07', expectedKey: 'pe_old' }))).rejects.toThrow(
      /computation changed since you last previewed it/,
    );
    await expect(renderKind(POINTS_PAYOUT_REPORT_KIND, s.ctx, params({ period: '2026-07', expectedKey: 'pp_old' }))).rejects.toBeInstanceOf(
      ExportRefusedException,
    );
    await expect(renderKind(POINTS_PAYOUT_REPORT_KIND, s.ctx, params({ period: '2026-07', expectedKey: 'pp_new' }))).resolves.toBeDefined();
    await expect(renderKind(POINTS_CREDIT_UPLOAD_KIND, s.ctx, params({ period: '2026-07', expectedKey: 'pe_new' }))).resolves.toBeDefined();
  }, XLSX_TIMEOUT);

  it('always heavy (whole-tenant compute in the worker); access, validation, names', () => {
    for (const k of [POINTS_CREDIT_UPLOAD_KIND, POINTS_PREVIEW_REPORT_KIND, POINTS_PAYOUT_REPORT_KIND]) {
      expect(k.isHeavy(params())).toBe(true);
      expect(k.access).toEqual({ roles: ['GIFSY_ADMIN', 'CLIENT_ADMIN'], permission: 'points_rules:read' });
      expect(() => k.parseParams({ period: '2026-13' }, ADMIN)).toThrow(BadRequestException);
      expect(() => k.parseParams({ period: '2026-07', other: 1 }, ADMIN)).toThrow(BadRequestException);
    }
    expect(POINTS_CREDIT_UPLOAD_KIND.fileName(params(), new Date())).toBe('points-credit-upload-2026-07.xlsx');
    expect(POINTS_PREVIEW_REPORT_KIND.fileName(params(), new Date())).toBe('points-preview-2026-07.xlsx');
    expect(POINTS_PAYOUT_REPORT_KIND.fileName(params(), new Date())).toBe('points-payout-report-2026-07.xlsx');
    expect(POINTS_PREVIEW_REPORT_KIND.describeParams(params({ period: '2026-07', program: 'Gold' }))).toBe('Jul 2026 · Gold');
    expect(SalesMonthClosedGuard).toBeDefined();
  });
  // ── Pay a period ONCE, STRICT (owner 2026-12-02): the credit file + payout report are money RELEASES ─────────────
  describe('pay a period once (strict)', () => {
    const okPts = (code: string, points: number): ComputePreviewRow => ({
      outletCode: code, kpiCode: 'VOL', status: 'OK', awardType: 'POINTS', fieldId: 'f0', fieldName: 'Monthly Points', points,
    });
    const okPay = (code: string, payoutRupees: number): ComputePreviewRow => ({
      outletCode: code, kpiCode: 'VIS', status: 'OK', awardType: 'PAYOUT', fieldId: 'fp', fieldName: 'Visibility', payoutRupees,
    });
    const withheldPay = (code: string): ComputePreviewRow => ({
      outletCode: code, kpiCode: 'VIS', status: 'SKIP', skipKind: 'KYC_NOT_APPROVED', awardType: 'PAYOUT', fieldId: 'fp', withheldAmount: 250,
    });
    const record = (id: string, metadata: Record<string, unknown>) => ({ id, actorId: 'u7', createdAt: new Date('2026-08-03T06:00:00Z'), metadata: { clientId: 'bajaj', ...metadata } });
    const wire = (s: ReturnType<typeof setup>, records: unknown[], voids: unknown[] = []) => {
      s.prisma.auditLog.findMany.mockImplementation((a: { where: { entityType: string } }) =>
        Promise.resolve(a.where.entityType === 'POINTS_ENGINE_RELEASE' ? records : voids),
      );
      s.prisma.user.findMany.mockResolvedValue([{ id: 'u7', name: 'Asha', role: 'CLIENT_ADMIN' }]);
    };
    const releaseCreates = (s: ReturnType<typeof setup>) =>
      s.prisma.auditLog.create.mock.calls.filter((c: [{ data: { entityType: string } }]) => c[0].data.entityType === 'POINTS_ENGINE_RELEASE');

    it.each([
      ['monthly', '2026-07', 'Jul 2026', 'POINTS_ENGINE', '2026-07'],
      ['quarterly', '2026-Q1', 'Apr–Jun 2026', 'POINTS_ENGINE_QUARTER:2026-Q1', '2026-06'],
    ])('%s: the first credit file is recorded under the lock; ANY later different run is refused (409, names the earlier file)', async (_k, period, label, kind, creditMonth) => {
      const s = setup(preview(0, { period, rows: [okPts('A', 100), okPts('B', 50)], sourceKey: 'pe_run1' }));
      await renderKind(POINTS_CREDIT_UPLOAD_KIND, s.ctx, params({ period }));
      expect(s.prisma.$executeRaw).toHaveBeenCalled(); // the per-(tenant, credit month) lock
      expect(s.prisma.creditBatch.findMany.mock.calls[0][0].where).toEqual({ clientId: 'bajaj', period: creditMonth, sourceKind: kind });
      const rec = releaseCreates(s);
      expect(rec).toHaveLength(1);
      expect(rec[0][0].data).toMatchObject({ entityId: `bajaj:${period}`, metadata: expect.objectContaining({ route: 'creditUpload', key: 'pe_run1', paid: { f0: ['A', 'B'] } }) });

      // STRICT: even a run that pays a NEW outlet only (top-up) is refused once the period is released.
      const s2 = setup(preview(0, { period, rows: [okPts('C', 120)], sourceKey: 'pe_run2' }));
      wire(s2, [record('r1', { route: 'creditUpload', key: 'pe_run1', paid: { f0: ['A', 'B'] } })]);
      const err = await renderKind(POINTS_CREDIT_UPLOAD_KIND, s2.ctx, params({ period })).catch((e) => e);
      expect(err).toBeInstanceOf(ExportRefusedException);
      expect(err.message).toBe(
        `${label} has already been paid by the credit-upload file prepared on 3 Aug 2026 by Asha. A period is paid only once, so this credit-upload file is refused. ` +
          'If that credit-upload file was not used to pay anyone, a Gifsy admin can void it on the Compute page (with a reason); then run the period again.',
      );
      expect(releaseCreates(s2)).toHaveLength(0);
    }, XLSX_TIMEOUT);

    it('a FILTERED run never builds a money file — 400 with the page words, before any compute; the review report still builds', async () => {
      const s = setup(preview(0, { rows: [okPts('A', 100)] }));
      for (const kind of [POINTS_CREDIT_UPLOAD_KIND, POINTS_PAYOUT_REPORT_KIND]) {
        const err = await renderKind(kind, s.ctx, params({ period: '2026-07', program: 'Gold' })).catch((e) => e);
        // The route answers 400; a queued build refuses with the SAME words as a Downloads-page refusal.
        expect(err).toBeInstanceOf(ExportRefusedException);
        expect(err.message).toBe('To pay a period, run it for all programmes and KPIs at once — a period is paid only once.');
      }
      expect(s.compute.previewCompute).not.toHaveBeenCalled();
      await expect(renderKind(POINTS_PREVIEW_REPORT_KIND, s.ctx, params({ period: '2026-07', kpiCode: 'VOL' }))).resolves.toBeDefined();
    }, XLSX_TIMEOUT);

    it('the identical file downloads again (same key) with no second record; once voided, a new run is allowed', async () => {
      const s = setup(preview(0, { rows: [okPts('A', 100)], sourceKey: 'pe_run1' }));
      wire(s, [record('r1', { route: 'creditUpload', key: 'pe_run1', paid: { f0: ['A'] } })]);
      await expect(renderKind(POINTS_CREDIT_UPLOAD_KIND, s.ctx, params())).resolves.toBeDefined();
      expect(releaseCreates(s)).toHaveLength(0);

      const s2 = setup(preview(0, { rows: [okPts('A', 120)], sourceKey: 'pe_run2' }));
      wire(s2, [record('r1', { route: 'creditUpload', key: 'pe_run1', paid: { f0: ['A'] } })], [{ entityId: 'r1', metadata: { reason: 'not used for payment' } }]);
      await expect(renderKind(POINTS_CREDIT_UPLOAD_KIND, s2.ctx, params())).resolves.toBeDefined();
      expect(releaseCreates(s2)).toHaveLength(1);
    }, XLSX_TIMEOUT);

    it('payout report: recorded; a later run is refused (and names outlets it held back for KYC)', async () => {
      const s = setup(preview(0, { rows: [okPay('A', 500), withheldPay('W')], payoutKey: 'pp_1' }));
      await renderKind(POINTS_PAYOUT_REPORT_KIND, s.ctx, params());
      expect(releaseCreates(s)[0][0].data.metadata).toEqual(expect.objectContaining({ route: 'payoutReport', key: 'pp_1', paid: { fp: ['A'] }, withheld: { fp: ['W'] } }));

      const s2 = setup(preview(0, { rows: [okPay('W', 250)], payoutKey: 'pp_2' }));
      wire(s2, [record('r1', { route: 'payoutReport', key: 'pp_1', paid: { fp: ['A'] }, withheld: { fp: ['W'] } })]);
      await expect(renderKind(POINTS_PAYOUT_REPORT_KIND, s2.ctx, params())).rejects.toThrow(
        /^Jul 2026 has already been paid by the payout report prepared on 3 Aug 2026 by Asha\. .* 1 outlet of this run \(W\) was held back for KYC by that release — not paid for Jul 2026, ever\.$/,
      );
    }, XLSX_TIMEOUT);

    it('payout report where EVERY payout row is withheld: downloads for reading, records nothing, locks nothing — even in a locked period', async () => {
      const s = setup(preview(0, { rows: [withheldPay('W1'), withheldPay('W2')], payoutKey: 'pp_r' }));
      wire(s, [record('r1', { route: 'payoutReport', key: 'pp_old', paid: { fp: ['A'] } })]);
      await expect(renderKind(POINTS_PAYOUT_REPORT_KIND, s.ctx, params())).resolves.toBeDefined();
      expect(releaseCreates(s)).toHaveLength(0);
    }, XLSX_TIMEOUT);

    it('a credit file after an in-portal credit batch of the same run (same key, other path) is refused — the paths are exclusive', async () => {
      const s = setup(preview(0, { rows: [okPts('A', 100)], sourceKey: 'pe_run1' }));
      s.prisma.creditBatch.findMany.mockResolvedValue([
        { id: 'b1', batchCode: 'CB-2026-07-001', status: 'PENDING_CONFIRM', uploadedBy: 'u7', createdAt: new Date('2026-08-03T06:00:00Z'), sourceKey: 'pe_run1', rows: [{ outletId: 'A', fieldId: 'f0', amount: 100 }] },
      ]);
      s.prisma.user.findMany.mockResolvedValue([{ id: 'u7', name: 'Asha', role: 'CLIENT_ADMIN' }]);
      await expect(renderKind(POINTS_CREDIT_UPLOAD_KIND, s.ctx, params())).rejects.toThrow(
        /credit batch CB-2026-07-001 \(in-portal credit, created on 3 Aug 2026 by Asha, awaiting confirmation\).*confirm it in Credits & Payouts to pay this period; a new run cannot replace it\./,
      );
    }, XLSX_TIMEOUT);

    it('returns (2026-12-21): a credit file after THIS run\'s in-portal batch is the DEDUCTIONS-ONLY file (recorded under "<key>#deductions")', async () => {
      const s = setup(preview(0, { rows: [okPts('A', 100), okPts('B', -40)], sourceKey: 'pe_run1' }));
      s.prisma.creditBatch.findMany.mockResolvedValue([
        { id: 'b1', batchCode: 'CB-2026-07-001', status: 'CONFIRMED', uploadedBy: 'u7', createdAt: new Date('2026-08-03T06:00:00Z'), sourceKey: 'pe_run1', rows: [{ outletId: 'A', fieldId: 'f0', amount: 100 }] },
      ]);
      s.prisma.user.findMany.mockResolvedValue([{ id: 'u7', name: 'Asha', role: 'CLIENT_ADMIN' }]);
      const { buffer } = await renderKind(POINTS_CREDIT_UPLOAD_KIND, s.ctx, params());
      const wb = XLSX.read(buffer, { type: 'buffer' });
      const aoa = XLSX.utils.sheet_to_json<(string | number)[]>(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: '' }) as (string | number)[][];
      expect(aoa.slice(2).map((r) => [r[0], r[2], r[3]])).toEqual([['B', -40, 'Deduction — returns exceeded sales']]);
      expect(wb.SheetNames).toEqual(['Credits & Payouts', 'About']);
      const rec = releaseCreates(s);
      expect(rec).toHaveLength(1);
      expect(rec[0][0].data.metadata).toEqual(expect.objectContaining({ route: 'creditUpload', key: 'pe_run1#deductions', paid: { f0: ['B'] } }));
      // a run WITHOUT deductions after the same batch is still refused (unchanged — the paths are exclusive)
      const s2 = setup(preview(0, { rows: [okPts('A', 100)], sourceKey: 'pe_run1' }));
      s2.prisma.creditBatch.findMany.mockResolvedValue([
        { id: 'b1', batchCode: 'CB-2026-07-001', status: 'CONFIRMED', uploadedBy: 'u7', createdAt: new Date('2026-08-03T06:00:00Z'), sourceKey: 'pe_run1', rows: [{ outletId: 'A', fieldId: 'f0', amount: 100 }] },
      ]);
      s2.prisma.user.findMany.mockResolvedValue([{ id: 'u7', name: 'Asha', role: 'CLIENT_ADMIN' }]);
      await expect(renderKind(POINTS_CREDIT_UPLOAD_KIND, s2.ctx, params())).rejects.toThrow(/credit batch CB-2026-07-001/);
    }, XLSX_TIMEOUT);

    it('re-audit #2: deductions held back while the upload switch was OFF are released later by a deductions-only file — credits never repeated, a second one refused', async () => {
      const readRows = (buf: Buffer) => {
        const wb = XLSX.read(buf, { type: 'buffer' });
        return (XLSX.utils.sheet_to_json<(string | number)[]>(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: '' }) as (string | number)[][])
          .slice(2)
          .map((r) => [r[0], r[2]]);
      };
      // 1. upload switch OFF: the file carries the credit only; its release records no deduction
      const s1 = setup(preview(0, { rows: [okPts('A', 100), okPts('B', -40)], sourceKey: 'pe_off', deductionsNotExportable: true }));
      expect(readRows((await renderKind(POINTS_CREDIT_UPLOAD_KIND, s1.ctx, params())).buffer)).toEqual([['A', 100]]);
      expect(releaseCreates(s1)[0][0].data.metadata).toEqual(expect.objectContaining({ key: 'pe_off', paid: { f0: ['A'] }, paidAmounts: { f0: { A: 100 } } }));
      expect(releaseCreates(s1)[0][0].data.metadata.deducted).toBeUndefined();
      // 2. switch ON, re-run (new key): the credit file is the deductions-only follow-up — B only, A not repeated
      const off = record('r1', { route: 'creditUpload', key: 'pe_off', paid: { f0: ['A'] }, paidAmounts: { f0: { A: 100 } } });
      const s2 = setup(preview(0, { rows: [okPts('A', 100), okPts('B', -40)], sourceKey: 'pe_on' }));
      wire(s2, [off]);
      expect(readRows((await renderKind(POINTS_CREDIT_UPLOAD_KIND, s2.ctx, params())).buffer)).toEqual([['B', -40]]);
      expect(releaseCreates(s2)[0][0].data.metadata).toEqual(
        expect.objectContaining({ route: 'creditUpload', key: 'pe_on#deductions', paid: { f0: ['B'] }, deducted: { f0: ['B'] }, deductedAmounts: { f0: { B: 40 } } }),
      );
      // 3. any later run with the same deduction: nothing left to deduct → refused
      const s3 = setup(preview(0, { rows: [okPts('A', 100), okPts('B', -40)], sourceKey: 'pe_on2' }));
      wire(s3, [off, record('r2', { route: 'creditUpload', key: 'pe_on#deductions', paid: { f0: ['B'] }, deducted: { f0: ['B'] }, deductedAmounts: { f0: { B: 40 } } })]);
      await expect(renderKind(POINTS_CREDIT_UPLOAD_KIND, s3.ctx, params())).rejects.toThrow(/^Nothing left to deduct for Jul 2026/);
      expect(releaseCreates(s3)).toHaveLength(0);
      // 4. audit 4ae46fa1 #2: the IDENTICAL re-download / a worker retry of the deductions-only file (its own release
      //    exists) rebuilds the same file — never "nothing left" — and records no second release
      const s4 = setup(preview(0, { rows: [okPts('A', 100), okPts('B', -40)], sourceKey: 'pe_on' }));
      wire(s4, [off, record('r2', { route: 'creditUpload', key: 'pe_on#deductions', paid: { f0: ['B'] }, deducted: { f0: ['B'] }, deductedAmounts: { f0: { B: 40 } } })]);
      expect(readRows((await renderKind(POINTS_CREDIT_UPLOAD_KIND, s4.ctx, params())).buffer)).toEqual([['B', -40]]);
      expect(releaseCreates(s4)).toHaveLength(0);
      // 5. audit 4ae46fa1 #3: F0 voided → the full file of the ON run credits A normally and leaves out B (already
      //    deducted by the deductions-only file) under its own "#excl:" key
      const s5 = setup(preview(0, { rows: [okPts('A', 100), okPts('B', -40)], sourceKey: 'pe_on' }));
      wire(
        s5,
        [off, record('r2', { route: 'creditUpload', key: 'pe_on#deductions', paid: { f0: ['B'] }, deducted: { f0: ['B'] }, deductedAmounts: { f0: { B: 40 } } })],
        [{ entityId: 'r1', metadata: { reason: 'not used for payment' } }],
      );
      expect(readRows((await renderKind(POINTS_CREDIT_UPLOAD_KIND, s5.ctx, params())).buffer)).toEqual([['A', 100]]);
      const rec5 = releaseCreates(s5)[0][0].data.metadata;
      expect(rec5).toEqual(expect.objectContaining({ paid: { f0: ['A'] }, paidAmounts: { f0: { A: 100 } } }));
      expect(rec5.key).toMatch(/^pe_on#excl:[0-9a-f]{16}$/);
      expect(rec5.deducted).toBeUndefined();
    }, XLSX_TIMEOUT);

    it('audit 4ae46fa1 #1: credits changed since the earlier release (new C, D now only a deduction) → REFUSED, never a deductions-only file dropping C', async () => {
      const s = setup(preview(0, { rows: [okPts('A', 100), okPts('C', 20), okPts('D', -5)], sourceKey: 'pe_k2' }));
      s.prisma.creditBatch.findMany.mockResolvedValue([
        { id: 'b1', batchCode: 'CB-2026-07-001', status: 'CONFIRMED', uploadedBy: 'u7', createdAt: new Date('2026-08-03T06:00:00Z'), sourceKey: 'pe_k1', rows: [{ outletId: 'A', fieldId: 'f0', amount: 100 }, { outletId: 'D', fieldId: 'f0', amount: 50 }] },
      ]);
      s.prisma.user.findMany.mockResolvedValue([{ id: 'u7', name: 'Asha', role: 'CLIENT_ADMIN' }]);
      const err = await renderKind(POINTS_CREDIT_UPLOAD_KIND, s.ctx, params()).catch((e) => e);
      expect(err).toBeInstanceOf(ExportRefusedException);
      expect(err.message).toMatch(/^Jul 2026's credits changed since credit batch CB-2026-07-001 .*\(C not credited before; D was credited by credit batch CB-2026-07-001 .* and now has only a deduction\)\. A deductions-only file is not possible/);
      expect(releaseCreates(s)).toHaveLength(0);
    }, XLSX_TIMEOUT);

    it('MED-2: a build that fails inside run() leaves its PENDING release alone; the worker FAILED hook voids it', async () => {
      const s = setup(preview(0, { rows: [okPts('A', 100)], sourceKey: 'pe_run1' }));
      const ctx = { ...s.ctx, requestId: 'exp-3' };
      s.prisma.auditLog.create.mockImplementation(async (a: { data: { entityType: string } }) => (a.data.entityType === 'POINTS_ENGINE_RELEASE' ? { id: 'rel_1' } : {}));
      const out = { addSheet: jest.fn().mockRejectedValue(new Error('storage down')) };
      await expect(POINTS_CREDIT_UPLOAD_KIND.run(ctx as never, params(), out as never)).rejects.toThrow('storage down');
      const voids = () => s.prisma.auditLog.create.mock.calls.filter((c: [{ data: { entityType: string } }]) => c[0].data.entityType === 'POINTS_ENGINE_RELEASE_VOID');
      expect(voids()).toHaveLength(0);
      const rec = { id: 'rel_1', metadata: { clientId: 'bajaj', period: '2026-07', route: 'creditUpload', key: 'pe_run1', paid: { f0: ['A'] }, pending: true, exportRequestId: 'exp-3' } };
      s.prisma.auditLog.findFirst
        .mockResolvedValueOnce(rec)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(rec)
        .mockResolvedValueOnce(null);
      await POINTS_CREDIT_UPLOAD_KIND.onFailed!(ctx as never, params(), 'storage down');
      expect(voids()).toHaveLength(1);
      expect(s.prisma.auditLog.findFirst.mock.calls[0][0].where).toEqual({
        entityType: 'POINTS_ENGINE_RELEASE', metadata: { path: ['exportRequestId'], equals: 'exp-3' },
      });
    }, XLSX_TIMEOUT);

    it('L-1: a build whose request was withdrawn / failed / reclaimed is refused under the lock and records NOTHING', async () => {
      for (const row of [{ status: 'FAILED', claimToken: 'tok' }, { status: 'RUNNING', claimToken: 'someone-else' }, null]) {
        const s = setup(preview(0, { rows: [okPts('A', 100)], sourceKey: 'pe_run1' }));
        s.prisma.exportRequest.findFirst.mockResolvedValue(row);
        const ctx = { ...s.ctx, requestId: 'exp-8', claimToken: 'tok' };
        await expect(renderKind(POINTS_CREDIT_UPLOAD_KIND, ctx, params())).rejects.toThrow(/withdrawn or taken over by another attempt — nothing was recorded/);
        expect(s.prisma.exportRequest.findFirst).toHaveBeenCalledWith({ where: { id: 'exp-8', clientId: 'bajaj' }, select: { status: true, claimToken: true } });
        expect(releaseCreates(s)).toHaveLength(0);
      }
      const ok = setup(preview(0, { rows: [okPts('A', 100)], sourceKey: 'pe_run1' }));
      await expect(renderKind(POINTS_CREDIT_UPLOAD_KIND, { ...ok.ctx, requestId: 'exp-8', claimToken: 'tok' }, params())).resolves.toBeDefined();
      expect(releaseCreates(ok)).toHaveLength(1);
    }, XLSX_TIMEOUT);

    it('the review report is never a release (no lock, no record, never refused)', async () => {
      const s = setup(preview(0, { rows: [okPts('A', 100)], sourceKey: 'pe_run2' }));
      wire(s, [record('r1', { route: 'creditUpload', key: 'pe_run1', paid: { f0: ['A'] } })]);
      await expect(renderKind(POINTS_PREVIEW_REPORT_KIND, s.ctx, params())).resolves.toBeDefined();
      expect(s.prisma.$transaction).not.toHaveBeenCalled();
      expect(releaseCreates(s)).toHaveLength(0);
    }, XLSX_TIMEOUT);
  });
});
