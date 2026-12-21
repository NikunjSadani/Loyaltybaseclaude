import * as XLSX from 'xlsx';
import {
  writeCreditUploadXlsx,
  writePayoutReportXlsx,
  writePreviewReportXlsx,
  PAYOUT_REPORT_COLUMNS,
  PREVIEW_REPORT_COLUMNS,
} from './points-compute-export.helper';
import type { ComputePreview } from './points-compute.types';
import { collectXlsx } from '../exports/kinds/batch2/parity.support-spec';

// The writers stream into the xlsx writer (the points-* export kinds run them in the background worker); render them
// to a Buffer so the read-back assertions below are unchanged.
const buildCreditUploadXlsx = (p: ComputePreview) => collectXlsx(async (w) => void (await writeCreditUploadXlsx(p, w)));
const buildPreviewReportXlsx = (p: ComputePreview) => collectXlsx(async (w) => void (await writePreviewReportXlsx(p, w)));
const buildPayoutReportXlsx = (p: ComputePreview) => collectXlsx(async (w) => void (await writePayoutReportXlsx(p, w)));

/**
 * These tests pin the EXACT contract the existing credits upload parser expects
 * (platform/src/lib/credits-payouts-parser.ts + credits-payouts-template.ts), so the exported
 * file round-trips UNCHANGED through the real credits-upload flow:
 *   Row 0 = title (skipped) · Row 1 = headers · Row 2+ = one data row per outlet.
 *   Headers = "Outlet ID" | "Outlet Name" | <field name>… | "<field name> Narration"…
 *   Value columns keyed by CreditField NAME; value cells = WHOLE points (no ×100); blank = SKIP.
 */

/** Read sheet[0] back as arrays-of-arrays exactly as parseCreditUpload does (header:1, defval:''). */
function readCreditAoa(buf: Buffer): (string | number)[][] {
  const wb = XLSX.read(buf, { type: 'buffer' });
  const ws = wb.Sheets[wb.SheetNames[0]];
  return XLSX.utils.sheet_to_json<(string | number)[]>(ws, {
    header: 1,
    defval: '',
  }) as (string | number)[][];
}

/** Read a named sheet back into row objects. */
function readSheet(buf: Buffer, name: string): Record<string, unknown>[] {
  const wb = XLSX.read(buf, { type: 'buffer' });
  const ws = wb.Sheets[name];
  return XLSX.utils.sheet_to_json(ws, { defval: '' });
}

function samplePreview(overrides: Partial<ComputePreview> = {}): ComputePreview {
  return {
    clientId: 'deoleo',
    period: '2026-07',
    counts: { total: 7, ok: 4, skip: 1, error: 1, noRule: 1 },
    totalPoints: 1850,
    totalPayoutRupees: 0,
    engineDisabled: false,
    directCreditEnabled: false,
    sourceKey: 'pe_test',
    payoutKey: 'pp_test',
    ruleVersionsUsed: [
      { ruleId: 'rule_cases_q3', version: 7 },
      { ruleId: 'rule_vis', version: 2 },
    ],
    rows: [
      {
        outletCode: 'O1',
        outletName: 'Outlet One',
        program: 'GOLD',
        kpiCode: 'CASES_SOLD',
        ruleId: 'rule_cases_q3',
        ruleVersion: 7,
        awardType: 'POINTS',
        fieldId: 'cf_a',
        fieldName: 'Scheme Q3',
        status: 'OK',
        points: 1300,
        achievement: 600,
        target: 500,
        explanation: 'Gate passed (600 ≥ 500) → slab +300 → milestone +1000 → 1,300 pts',
      },
      {
        outletCode: 'O2',
        outletName: 'Outlet Two',
        program: 'GOLD',
        kpiCode: 'CASES_SOLD',
        ruleId: 'rule_cases_q3',
        ruleVersion: 7,
        awardType: 'POINTS',
        fieldId: 'cf_a',
        fieldName: 'Scheme Q3',
        status: 'OK',
        points: 200,
        achievement: 520,
        target: 500,
        explanation: 'Gate passed → 200 pts',
      },
      {
        outletCode: 'O1',
        outletName: 'Outlet One',
        program: 'GOLD',
        kpiCode: 'VISIBILITY',
        ruleId: 'rule_vis',
        ruleVersion: 2,
        awardType: 'POINTS',
        fieldId: 'cf_b',
        fieldName: 'Visibility Bonus',
        status: 'OK',
        points: 50,
        achievement: 95,
        target: 90,
        explanation: 'Visibility ≥ 90 → 50 pts',
      },
      {
        // Second OK row for the SAME (outlet × field) as O2/cf_a → must SUM into one cell (200 + 300 = 500).
        outletCode: 'O2',
        outletName: 'Outlet Two',
        program: 'GOLD',
        kpiCode: 'CASES_SOLD',
        ruleId: 'rule_cases_q3',
        ruleVersion: 7,
        awardType: 'POINTS',
        fieldId: 'cf_a',
        fieldName: 'Scheme Q3',
        status: 'OK',
        points: 300,
        achievement: 530,
        target: 500,
        explanation: 'Top-up → 300 pts',
      },
      {
        outletCode: 'O3',
        outletName: 'Outlet Three',
        program: 'GOLD',
        kpiCode: 'CASES_SOLD',
        fieldId: 'cf_a',
        fieldName: 'Scheme Q3',
        status: 'SKIP',
        reason: 'No target for CASES_SOLD (nullAs=skipRule)',
        achievement: 100,
        target: null,
      },
      {
        outletCode: 'O4',
        outletName: 'Outlet Four',
        program: 'GOLD',
        kpiCode: 'CASES_SOLD',
        fieldId: 'cf_a',
        fieldName: 'Scheme Q3',
        status: 'ERROR',
        reason: 'Achievement value is not a number',
        achievement: null,
        target: 500,
      },
      {
        outletCode: 'O5',
        outletName: 'Outlet Five',
        program: 'SILVER',
        kpiCode: 'CASES_SOLD',
        status: 'NO_RULE',
        reason: 'No active rule for program SILVER × CASES_SOLD',
      },
    ],
    ...overrides,
  };
}

describe('buildCreditUploadXlsx — round-trips through the credits upload parser', () => {
  it('emits the EXACT header row the parser expects (Outlet ID, Outlet Name, field names, narration)', async () => {
    const aoa = readCreditAoa(await buildCreditUploadXlsx(samplePreview()));

    // Row 0 is a TITLE the parser skips.
    expect(String(aoa[0][0])).toContain('Credits & Payouts Data');

    // Row 1 is the header row the parser reads.
    const header = aoa[1].map((h) => String(h).trim());
    expect(header).toEqual([
      'Outlet ID',
      'Outlet Name',
      'Scheme Q3',
      'Visibility Bonus',
      'Scheme Q3 Narration',
      'Visibility Bonus Narration',
    ]);
    // The two anchors the parser hard-requires.
    expect(header.indexOf('Outlet ID')).toBe(0);
    expect(header.indexOf('Outlet Name')).toBe(1);
  });

  it('includes ONLY OK rows — skip/error/no-rule outlets are excluded', async () => {
    const aoa = readCreditAoa(await buildCreditUploadXlsx(samplePreview()));
    const dataOutletIds = aoa.slice(2).map((r) => String(r[0]).trim());
    expect(dataOutletIds).toEqual(['O1', 'O2']); // O3 (SKIP), O4 (ERROR), O5 (NO_RULE) are gone
    expect(dataOutletIds).not.toContain('O3');
    expect(dataOutletIds).not.toContain('O4');
    expect(dataOutletIds).not.toContain('O5');
  });

  it('writes WHOLE points per (outlet × field), summing duplicate (outlet × field) rows', async () => {
    const aoa = readCreditAoa(await buildCreditUploadXlsx(samplePreview()));
    const header = aoa[1].map((h) => String(h).trim());
    const col = (name: string) => header.indexOf(name);

    // Rebuild the (outletId → row) map the way the parser indexes data (row 2+).
    const byOutlet = new Map<string, (string | number)[]>();
    for (const r of aoa.slice(2)) byOutlet.set(String(r[0]).trim(), r);

    const o1 = byOutlet.get('O1')!;
    const o2 = byOutlet.get('O2')!;

    // O1: Scheme Q3 = 1300 (whole int), Visibility Bonus = 50.
    expect(o1[col('Scheme Q3')]).toBe(1300);
    expect(Number.isInteger(o1[col('Scheme Q3')])).toBe(true);
    expect(o1[col('Visibility Bonus')]).toBe(50);

    // O2: Scheme Q3 = 200 + 300 = 500 (summed); no Visibility Bonus → blank cell.
    expect(o2[col('Scheme Q3')]).toBe(500);
    expect(o2[col('Visibility Bonus')]).toBe('');

    // Narration columns exist but are blank (match the template; parser treats them as optional).
    expect(o1[col('Scheme Q3 Narration')]).toBe('');
    expect(o1[col('Visibility Bonus Narration')]).toBe('');
  });

  it('produces an empty-but-valid sheet when there are no OK rows', async () => {
    const preview = samplePreview({
      rows: [
        {
          outletCode: 'OX',
          kpiCode: 'CASES_SOLD',
          status: 'SKIP',
          reason: 'nothing to credit',
        },
      ],
      counts: { total: 1, ok: 0, skip: 1, error: 0, noRule: 0 },
      totalPoints: 0,
    });
    const aoa = readCreditAoa(await buildCreditUploadXlsx(preview));
    // Title + header only; header still carries the two required anchors.
    const header = aoa[1].map((h) => String(h).trim());
    expect(header).toEqual(['Outlet ID', 'Outlet Name']);
    expect(aoa.slice(2)).toHaveLength(0);
  });
});

describe('buildPreviewReportXlsx — full human review report', () => {
  it('emits one Preview Rows row per preview row with the full column set', async () => {
    const preview = samplePreview();
    const rows = readSheet(await buildPreviewReportXlsx(preview), 'Preview Rows');
    expect(rows).toHaveLength(preview.rows.length); // every status, not just OK

    for (const col of PREVIEW_REPORT_COLUMNS) {
      expect(Object.prototype.hasOwnProperty.call(rows[0], col)).toBe(true);
    }
  });

  it('renders a known OK row with points, rule identity and the trace explanation', async () => {
    const rows = readSheet(await buildPreviewReportXlsx(samplePreview()), 'Preview Rows');
    const o1 = rows.find(
      (r) => r['Outlet Code'] === 'O1' && r['KPI Code'] === 'CASES_SOLD',
    )!;
    expect(o1['Outlet Name']).toBe('Outlet One');
    expect(o1['Program']).toBe('GOLD');
    expect(o1['Status']).toBe('OK');
    expect(o1['Points']).toBe(1300);
    expect(o1['Achievement']).toBe(600);
    expect(o1['Target']).toBe(500);
    expect(o1['Rule ID']).toBe('rule_cases_q3');
    expect(o1['Rule Version']).toBe(7);
    expect(String(o1['Reason / Explanation'])).toContain('1,300 pts');
  });

  it('an OK row that paid 0 for a stated reason shows "<reason> — <explanation>"', async () => {
    const p = samplePreview();
    p.rows.push({
      outletCode: 'O9', kpiCode: 'ADHO', status: 'OK', awardType: 'POINTS', points: 0,
      reason: 'No ADHO target', explanation: '0 pts',
    });
    const rows = readSheet(await buildPreviewReportXlsx(p), 'Preview Rows');
    expect(rows.find((r) => r['Outlet Code'] === 'O9')!['Reason / Explanation']).toBe('No ADHO target — 0 pts');
  });

  it('renders a non-OK row with its reason and no points', async () => {
    const rows = readSheet(await buildPreviewReportXlsx(samplePreview()), 'Preview Rows');
    const o5 = rows.find((r) => r['Outlet Code'] === 'O5')!;
    expect(o5['Status']).toBe('NO_RULE');
    expect(o5['Points']).toBe(''); // no points on a non-OK row
    expect(String(o5['Reason / Explanation'])).toContain('No active rule');
  });

  it('emits a Summary sheet with counts, total points and the engineDisabled flag', async () => {
    const preview = samplePreview();
    const summaryRows = readSheet(await buildPreviewReportXlsx(preview), 'Summary');
    expect(summaryRows).toHaveLength(1);
    const s = summaryRows[0];
    expect(s['Client']).toBe('deoleo');
    expect(s['Period']).toBe('2026-07');
    expect(s['Total']).toBe(preview.counts.total);
    expect(s['OK']).toBe(preview.counts.ok);
    expect(s['Skip']).toBe(preview.counts.skip);
    expect(s['Error']).toBe(preview.counts.error);
    expect(s['No Rule']).toBe(preview.counts.noRule);
    expect(s['Total Points']).toBe(1850);
    expect(s['Engine Disabled']).toBe(false);
  });

  it('reflects engineDisabled=true when the per-tenant flag is off', async () => {
    const summaryRows = readSheet(
      await buildPreviewReportXlsx(samplePreview({ engineDisabled: true })),
      'Summary',
    );
    expect(summaryRows[0]['Engine Disabled']).toBe(true);
  });

  it('EXCLUDES PAYOUT rows (they belong in the payout report) and reconciles its points-only counts', async () => {
    const mixed = samplePreview({
      totalPoints: 1300,
      totalPayoutRupees: 5200,
      rows: [
        {
          outletCode: 'O1', outletName: 'Outlet One', program: 'GOLD', kpiCode: 'CASES_SOLD',
          ruleId: 'r_pts', ruleVersion: 1, awardType: 'POINTS', fieldId: 'cf_a', fieldName: 'Scheme',
          status: 'OK', points: 1300, achievement: 600, target: 500, explanation: '1,300 pts',
        },
        {
          outletCode: 'O2', outletName: 'Outlet Two', program: 'GOLD', kpiCode: 'VISIBILITY',
          ruleId: 'r_pay', ruleVersion: 1, awardType: 'PAYOUT', fieldId: 'cf_p', fieldName: 'Payout',
          status: 'OK', payoutRupees: 5200, achievement: 98, target: 90, explanation: '₹5,200',
        },
      ],
    });
    const rows = readSheet(await buildPreviewReportXlsx(mixed), 'Preview Rows');
    expect(rows.map((r) => r['Outlet Code'])).toEqual(['O1']); // the PAYOUT outlet O2 is excluded
    const s = readSheet(await buildPreviewReportXlsx(mixed), 'Summary')[0];
    expect(s['Total']).toBe(1); // points rows only
    expect(s['OK']).toBe(1); // no longer counts the PAYOUT OK row
    expect(s['Total Points']).toBe(1300);
  });
});

describe('buildPayoutReportXlsx — report-only payout amounts (never credited)', () => {
  /** A preview mixing a POINTS row (must be EXCLUDED) with OK + non-OK PAYOUT rows. */
  function payoutPreview(): ComputePreview {
    return samplePreview({
      counts: { total: 3, ok: 2, skip: 0, error: 1, noRule: 0 },
      totalPoints: 1300,
      totalPayoutRupees: 5200,
      rows: [
        {
          outletCode: 'O1', outletName: 'Outlet One', program: 'GOLD', kpiCode: 'CASES_SOLD',
          ruleId: 'rule_cases_q3', ruleVersion: 7, awardType: 'POINTS', fieldId: 'cf_a',
          fieldName: 'Scheme Q3', status: 'OK', points: 1300, achievement: 600, target: 500,
          explanation: '1,300 pts',
        },
        {
          outletCode: 'O2', outletName: 'Outlet Two', program: 'GOLD', kpiCode: 'VISIBILITY',
          ruleId: 'rule_payout', ruleVersion: 1, awardType: 'PAYOUT', fieldId: 'cf_p',
          fieldName: 'Visibility Payout', status: 'OK', payoutRupees: 5200, achievement: 98, target: 90,
          explanation: 'Visibility ≥ 90 → ₹5,200',
        },
        {
          outletCode: 'O3', outletName: 'Outlet Three', program: 'GOLD', kpiCode: 'VISIBILITY',
          ruleId: 'rule_payout', ruleVersion: 1, awardType: 'PAYOUT', fieldId: 'cf_p',
          fieldName: 'Visibility Payout', status: 'ERROR', reason: 'Achievement value is not a number',
          achievement: null, target: 90,
        },
      ],
    });
  }

  it('includes ONLY PAYOUT rows (POINTS rows are excluded) with the full column set', async () => {
    const rows = readSheet(await buildPayoutReportXlsx(payoutPreview()), 'Payout Rows');
    expect(rows).toHaveLength(2); // the two PAYOUT rows; the POINTS row O1 is excluded
    expect(rows.map((r) => r['Outlet Code'])).toEqual(['O2', 'O3']);
    for (const col of PAYOUT_REPORT_COLUMNS) {
      expect(Object.prototype.hasOwnProperty.call(rows[0], col)).toBe(true);
    }
  });

  it('shows the whole-INR amount on an OK payout row and blank on a non-OK one', async () => {
    const rows = readSheet(await buildPayoutReportXlsx(payoutPreview()), 'Payout Rows');
    const o2 = rows.find((r) => r['Outlet Code'] === 'O2')!;
    const o3 = rows.find((r) => r['Outlet Code'] === 'O3')!;
    expect(o2['Status']).toBe('OK');
    expect(o2['Payout (INR)']).toBe(5200);
    expect(o3['Status']).toBe('ERROR');
    expect(o3['Payout (INR)']).toBe(''); // no amount on a non-OK row
    expect(String(o3['Reason / Explanation'])).toContain('not a number');
  });

  it('summarises payout-only counts and the total payout (INR)', async () => {
    const summary = readSheet(await buildPayoutReportXlsx(payoutPreview()), 'Summary');
    expect(summary).toHaveLength(1);
    const s = summary[0];
    expect(s['Client']).toBe('deoleo');
    expect(s['Period']).toBe('2026-07');
    expect(s['Payout Rows']).toBe(2); // excludes the POINTS row
    expect(s['OK']).toBe(1);
    expect(s['Error']).toBe(1);
    expect(s['Total Payout (INR)']).toBe(5200);
  });

  it('produces a valid empty report when there are no payout rows', async () => {
    const rows = readSheet(await buildPayoutReportXlsx(samplePreview()), 'Payout Rows'); // POINTS-only sample
    expect(rows).toHaveLength(0);
    const summary = readSheet(await buildPayoutReportXlsx(samplePreview()), 'Summary');
    expect(summary[0]['Payout Rows']).toBe(0);
    expect(summary[0]['Total Payout (INR)']).toBe(0);
  });
});

// ── KYC gate (owner 2026-12-02): withheld rows stay VISIBLE in their report, never in the credit file ─────────────
describe('KYC_NOT_APPROVED rows in the exports', () => {
  function kycPreview(): ComputePreview {
    return samplePreview({
      counts: { total: 4, ok: 2, skip: 2, error: 0, noRule: 0 },
      totalPoints: 1300,
      totalPayoutRupees: 5200,
      rows: [
        {
          outletCode: 'O1', outletName: 'Outlet One', program: 'GOLD', kpiCode: 'CASES_SOLD',
          ruleId: 'r_pts', ruleVersion: 1, awardType: 'POINTS', fieldId: 'cf_a', fieldName: 'Scheme',
          status: 'OK', points: 1300, explanation: '1,300 pts',
        },
        {
          outletCode: 'O9', outletName: 'Outlet Nine', program: 'GOLD', kpiCode: 'CASES_SOLD',
          ruleId: 'r_pts', ruleVersion: 1, awardType: 'POINTS', fieldId: 'cf_a', fieldName: 'Scheme',
          status: 'SKIP', skipKind: 'KYC_NOT_APPROVED',
          reason: 'KYC not approved (awaiting ASM approval) — not paid for Jul 2026; the rule would have paid 800 pts', withheldAmount: 800,
        },
        {
          outletCode: 'O2', outletName: 'Outlet Two', program: 'GOLD', kpiCode: 'VISIBILITY',
          ruleId: 'r_pay', ruleVersion: 1, awardType: 'PAYOUT', fieldId: 'cf_p', fieldName: 'Payout',
          status: 'OK', payoutRupees: 5200, explanation: '₹5,200',
        },
        {
          outletCode: 'O8', outletName: 'Outlet Eight', program: 'GOLD', kpiCode: 'VISIBILITY',
          ruleId: 'r_pay', ruleVersion: 1, awardType: 'PAYOUT', fieldId: 'cf_p', fieldName: 'Payout',
          status: 'SKIP', skipKind: 'KYC_NOT_APPROVED',
          reason: 'Outlet owner account inactive — not paid for Jul 2026; the rule would have paid ₹500', withheldAmount: 500,
        },
      ],
    });
  }

  it('the credit-upload file never contains a KYC-withheld outlet', async () => {
    const aoa = readCreditAoa(await buildCreditUploadXlsx(kycPreview()));
    expect(aoa.slice(2).map((r) => r[0])).toEqual(['O1']);
  });

  it('the POINTS preview report lists the withheld row as Skip with its reason, and counts the outlet', async () => {
    const buf = await buildPreviewReportXlsx(kycPreview());
    const o9 = readSheet(buf, 'Preview Rows').find((r) => r['Outlet Code'] === 'O9')!;
    expect(o9['Status']).toBe('SKIP');
    expect(o9['Points']).toBe('');
    expect(String(o9['Reason / Explanation'])).toContain('KYC not approved (awaiting ASM approval)');
    const s = readSheet(buf, 'Summary')[0];
    expect(s['Outlets Not Paid — KYC Not Approved or Owner Account Inactive']).toBe(1);
    expect(s['Points Not Paid (KYC)']).toBe(800);
    expect(s['Total Points']).toBe(1300);
  });

  it('the PAYOUT report keeps the withheld PAYOUT row (awardType kept) with its reason, and counts the outlet', async () => {
    const buf = await buildPayoutReportXlsx(kycPreview());
    const rows = readSheet(buf, 'Payout Rows');
    expect(rows.map((r) => r['Outlet Code'])).toEqual(['O2', 'O8']);
    const o8 = rows.find((r) => r['Outlet Code'] === 'O8')!;
    expect(o8['Status']).toBe('SKIP');
    expect(o8['Payout (INR)']).toBe('');
    expect(String(o8['Reason / Explanation'])).toContain('Outlet owner account inactive');
    expect(o8['Rule ID']).toBe('r_pay');
    const s = readSheet(buf, 'Summary')[0];
    expect(s['Outlets Not Paid — KYC Not Approved or Owner Account Inactive']).toBe(1);
    expect(s['Payout Not Paid (₹, KYC)']).toBe(500);
    expect(s['Total Payout (INR)']).toBe(5200);
  });
});

describe('returns exceeded sales — deduction rows in the exports (owner 2026-12-21)', () => {
  const ded = {
    outletCode: 'O9', outletName: 'Outlet Nine', program: 'GOLD', kpiCode: 'CASES_SOLD', ruleId: 'rule_cases_q3', ruleVersion: 7,
    awardType: 'POINTS' as const, fieldId: 'cf_a', fieldName: 'Scheme Q3', status: 'OK' as const, points: -50,
    returns: 'DEDUCTION' as const, returnsWouldBe: -50, reason: 'Deduction — returns exceeded sales', explanation: 'rate "n1": -10 × 5 → -50 → -50 pts',
  };
  const held = {
    outletCode: 'O8', outletName: 'Outlet Eight', program: 'GOLD', kpiCode: 'CASES_SOLD', ruleId: 'rule_cases_q3', ruleVersion: 7,
    awardType: 'POINTS' as const, fieldId: 'cf_a', fieldName: 'Scheme Q3', status: 'OK' as const, points: 0,
    returns: 'HELD_AT_ZERO' as const, returnsWouldBe: -20, reason: 'Held at 0 — returns exceeded sales', explanation: '… → 0 pts',
  };
  const withDeduction = () => {
    const base = samplePreview();
    return samplePreview({
      rows: [...base.rows, ded, held],
      deductions: { rows: 1, outlets: 1, points: 50, netPoints: 1800 },
      heldAtZero: { rows: 1, outlets: 1, pointsNotDeducted: 20, payoutRupeesNotDeducted: 0 },
      allowNegativeRatePoints: true,
    });
  };
  const sheetNames = (buf: Buffer) => XLSX.read(buf, { type: 'buffer' }).SheetNames;
  const aboutLines = (buf: Buffer) => {
    const wb = XLSX.read(buf, { type: 'buffer' });
    return (XLSX.utils.sheet_to_json<(string | number)[]>(wb.Sheets.About, { header: 1, defval: '' }) as (string | number)[][]).map((r) => String(r[0]));
  };

  it('the credit-upload file carries the negative cell + its narration; the About sheet (2nd sheet) explains it', async () => {
    const buf = await buildCreditUploadXlsx(withDeduction());
    const aoa = readCreditAoa(buf);
    const header = aoa[1].map((h) => String(h));
    const o9 = aoa.slice(2).find((r) => r[0] === 'O9')!;
    expect(o9[header.indexOf('Scheme Q3')]).toBe(-50);
    expect(o9[header.indexOf('Scheme Q3 Narration')]).toBe('Deduction — returns exceeded sales');
    // a held-at-0 row is written as before (0 — the parser skips it)
    expect(aoa.slice(2).find((r) => r[0] === 'O8')![header.indexOf('Scheme Q3')]).toBe(0);
    // positive cells keep a blank narration (unchanged)
    expect(aoa.slice(2).find((r) => r[0] === 'O1')![header.indexOf('Scheme Q3 Narration')]).toBe('');
    // the upload reads sheet[0]; About is second
    expect(sheetNames(buf)).toEqual(['Credits & Payouts', 'About']);
    const about = aboutLines(buf).join('\n');
    expect(about).toContain('Negative values are DEDUCTIONS — sales returns exceeded sales on rate rules');
    expect(about).toContain('Credited: 3 cells, +1,850 pts · Deducted: 1 cell, −50 pts · Net: 1,800 pts.');
    expect(about).toContain('Nothing has been deducted yet');
    expect(about).toContain('If it is OFF the upload refuses the negative rows ("Amount cannot be negative")');
    expect(about).not.toContain('DEDUCTIONS ONLY');
  });

  it('netting (audit surfaces #1): a credit + a deduction of one outlet × field → net cell, its narration, About lists it — even when the net is positive', async () => {
    const credit = { ...ded, outletCode: 'N1', outletName: 'Net One', points: 100, returns: undefined, reason: undefined };
    const debit = { ...ded, outletCode: 'N1', outletName: 'Net One', points: -130 };
    const credit2 = { ...ded, outletCode: 'N2', outletName: 'Net Two', points: 100, returns: undefined, reason: undefined };
    const debit2 = { ...ded, outletCode: 'N2', outletName: 'Net Two', points: -30 };
    const buf = await buildCreditUploadXlsx(samplePreview({ rows: [credit, debit, credit2, debit2] }));
    const aoa = readCreditAoa(buf);
    const header = aoa[1].map((h) => String(h));
    const n1 = aoa.slice(2).find((r) => r[0] === 'N1')!;
    expect(n1[header.indexOf('Scheme Q3')]).toBe(-30);
    expect(n1[header.indexOf('Scheme Q3 Narration')]).toBe('Net of credit +100 and deduction −130 (returns)');
    const n2 = aoa.slice(2).find((r) => r[0] === 'N2')!;
    expect(n2[header.indexOf('Scheme Q3')]).toBe(70); // the deduction went in but the cell is positive
    // About is written because deduction rows went in (counted BEFORE netting) and lists both netted cells
    const about = aboutLines(buf).join('\n');
    expect(about).toContain('2 deduction rows went into this file');
    expect(about).toContain('Netted cells (2) — outlet · field · credit · deduction · net in the file:');
    expect(about).toContain('N1 · Scheme Q3 · +100 · −130 · −30');
    expect(about).toContain('N2 · Scheme Q3 · +100 · −30 · 70');
  });

  it('audit I3: upload deduction switch OFF → the file carries the credits only; About lists every deduction as not exportable', async () => {
    const buf = await buildCreditUploadXlsx({ ...withDeduction(), deductionsNotExportable: true });
    const aoa = readCreditAoa(buf);
    expect(aoa.slice(2).map((r) => r[0])).not.toContain('O9');
    const about = aboutLines(buf).join('\n');
    expect(about).toContain("NOT EXPORTABLE — this client's credit-upload deduction switch is OFF, so 1 deduction row (−50 pts, returns exceeded sales) are NOT in this file");
    expect(about).toContain('Not exportable — upload switch is OFF: O9 · Scheme Q3 · −50 pts');
    expect(about).not.toContain('Negative values are DEDUCTIONS');
  });

  it('a file without deductions is unchanged: one sheet, no About', async () => {
    expect(sheetNames(await buildCreditUploadXlsx(samplePreview()))).toEqual(['Credits & Payouts']);
  });

  it('the deductions-only file (credits already in this run\'s in-portal batch) says so', async () => {
    const p = { ...withDeduction(), rows: [ded], deductionsOnlyAfter: { releasedBy: ['credit batch CB-2026-07-001 (in-portal credit, confirmed)'], rows: 1 } };
    const buf = await buildCreditUploadXlsx(p);
    expect(readCreditAoa(buf).slice(2).map((r) => r[0])).toEqual(['O9']);
    expect(aboutLines(buf)[1]).toBe(
      "DEDUCTIONS ONLY — this period's credits were already released by credit batch CB-2026-07-001 (in-portal credit, confirmed). " +
        'This file carries only the 1 deduction (outlet × field) no earlier file deducted — no credits. ' +
        'Upload it in Credits & Payouts → Upload to deduct them; it cannot be downloaded as a second deductions file for the same rows.',
    );
  });

  it('the preview report shows the negative points + reason and splits credited / deducted / net in the Summary', async () => {
    const buf = await buildPreviewReportXlsx(withDeduction());
    const rows = readSheet(buf, 'Preview Rows');
    const o9 = rows.find((r) => r['Outlet Code'] === 'O9')!;
    expect(o9.Points).toBe(-50);
    expect(String(o9['Reason / Explanation'])).toMatch(/^Deduction — returns exceeded sales — /);
    expect(String(rows.find((r) => r['Outlet Code'] === 'O8')!['Reason / Explanation'])).toMatch(/^Held at 0 — returns exceeded sales/);
    const s = readSheet(buf, 'Summary')[0];
    expect(s['Total Points']).toBe(1850);
    expect(s['Points Credited (positive rows)']).toBe(1850);
    expect(s['Points Deducted (returns exceeded sales)']).toBe(-50);
    expect(s['Deduction Rows']).toBe(1);
    expect(s['Net Points']).toBe(1800);
    expect(s['Rows Held at 0 (returns exceeded sales)']).toBe(1);
  });

  it('the preview report Summary is unchanged without deductions / held rows', async () => {
    const s = readSheet(await buildPreviewReportXlsx(samplePreview()), 'Summary')[0];
    expect(Object.keys(s)).not.toContain('Net Points');
    expect(Object.keys(s)).not.toContain('Rows Held at 0 (returns exceeded sales)');
  });

  it('KYC: a withheld deduction is never counted as "points not paid"; it is its own column', async () => {
    const p = samplePreview({
      rows: [
        { outletCode: 'K1', kpiCode: 'CASES_SOLD', awardType: 'POINTS', fieldId: 'cf_a', fieldName: 'Scheme Q3', status: 'SKIP', skipKind: 'KYC_NOT_APPROVED', withheldAmount: 300, reason: 'KYC' },
        { outletCode: 'K2', kpiCode: 'CASES_SOLD', awardType: 'POINTS', fieldId: 'cf_a', fieldName: 'Scheme Q3', status: 'SKIP', skipKind: 'KYC_NOT_APPROVED', withheldAmount: -40, reason: 'KYC' },
      ],
    });
    const s = readSheet(await buildPreviewReportXlsx(p), 'Summary')[0];
    expect(s['Points Not Paid (KYC)']).toBe(300);
    expect(s['Deductions Not Applied (KYC)']).toBe(-40);
    // re-audit #4: K2 (deduction only) is not a "not paid" outlet; it is counted on its own
    expect(s['Outlets Not Paid — KYC Not Approved or Owner Account Inactive']).toBe(1);
    expect(s['Outlets With Deductions Not Applied (KYC)']).toBe(1);
  });

  it('the payout report names the ₹ held at 0 (informational) only when the would-be amount is carried', async () => {
    const pay = {
      outletCode: 'P1', kpiCode: 'TOTAL', awardType: 'PAYOUT' as const, fieldId: 'cf_p', fieldName: 'Payout', status: 'OK' as const,
      payoutRupees: 0, returns: 'HELD_AT_ZERO' as const, returnsWouldBe: -1200,
      reason: "Held at 0 — returns exceeded sales (−₹1,200 not deducted — ₹ payouts can't be negative)",
    };
    const s = readSheet(await buildPayoutReportXlsx(samplePreview({ rows: [pay] })), 'Summary')[0];
    expect(s['Rows Held at 0 (returns exceeded sales)']).toBe(1);
    expect(s["Payout Not Deducted (₹) — ₹ payouts can't be negative"]).toBe(1200);
    const off = readSheet(await buildPayoutReportXlsx(samplePreview({ rows: [{ ...pay, returnsWouldBe: undefined }] })), 'Summary')[0];
    expect(Object.keys(off)).not.toContain("Payout Not Deducted (₹) — ₹ payouts can't be negative");
  });
});
