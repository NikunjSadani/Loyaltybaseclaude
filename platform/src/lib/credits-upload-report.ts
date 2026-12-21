import type { CreditParseResult, CreditUploadRow } from '@/types';

/**
 * Credits & Payouts → Upload → "Download report" main sheet rows (moved out of the page so it can be tested).
 *   - "Typed Amount" appears only when some row carries a typed value (whole-number uploads keep the old layout).
 *   - "Type" appears only when the parse has deductions (OFF / credit-only report unchanged).
 *   - A row on a Not Applicable field (parser `notApplicable`) is neither a credit nor a deduction — its awardType is a
 *     placeholder, so it is labelled "NA (Not Applicable)" / "Not applied" (dual audit 2026-12-21).
 */
export function uploadReportRows(pr: CreditParseResult): Record<string, unknown>[] {
  const anyRounded = pr.rows.some((r) => r.originalAmount !== undefined);
  const withType = (pr.summary.deducted ?? 0) > 0;
  const rowType = (r: CreditUploadRow) =>
    r.notApplicable ? 'Not applied'
      : r.awardType === 'POINTS' && (r.amount < 0 || (r.originalAmount ?? 0) < 0) ? 'Deduction' : 'Credit';
  return pr.rows.map((r) => ({
    'Outlet ID':   r.outletId,
    'Outlet Name': r.outletName,
    'Field':       r.fieldName,
    ...(anyRounded ? { 'Typed Amount': r.originalAmount ?? '' } : {}),
    'Amount':      r.amount || '',
    'Award Type':  r.notApplicable ? 'NA (Not Applicable)' : r.awardType,
    ...(withType ? { 'Type': rowType(r) } : {}),
    'Status':      r.status,
    'Narration':   r.narration,
    'Errors':      r.errors.length > 0 ? r.errors.join('; ') : (r.skipReason ?? ''),
  }));
}
