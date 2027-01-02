'use client';

/**
 * KYC dashboard — the "Approved in <month>" card (owner 2027-01-02; replaced "In Pipeline") and the outlets behind it.
 *
 * The number is the dashboard response's `approvedInMonth` — the same field the "Processing SLA" box prints — and the
 * split is `approvedInMonthSplit`. Unlike its neighbours the card FOLLOWS the Month filter, and says so. Clicking it opens
 * GET /api/admin/dashboard/kyc/approved-outlets (same month / program / outlet type), 25 per page.
 * All time → no monthly figure: the card asks for a month. An approval that can't be classed is listed as "Not known".
 */
import React, { useEffect, useState } from 'react';
import { AlertCircle, CalendarDays, ChevronLeft, ChevronRight, FileCheck2, Loader2, RefreshCw } from 'lucide-react';
import { Modal } from '@/components/ui/modal';
import { authHeader } from '@/lib/api-client';
import { ALL_TIME, dashboardMonthLabel } from '@/lib/dashboard-month';
import { formatISTDate } from '@/lib/ist-date';
import { useOutletTypeLabels } from '@/lib/platform/use-outlet-type-labels';

export const KYC_APPROVED_OUTLETS_URL = '/api/admin/dashboard/kyc/approved-outlets';
export const KYC_APPROVED_PAGE_SIZE = 25;

export type KycApprovalKind = 'FIRST_TIME' | 'RE_KYC' | 'UNKNOWN';
export interface KycApprovalSplit { firstTime: number; reKyc: number; unknown: number }

/** The filters the numbers on screen were fetched for. */
export interface KycApprovedFilters { month: string; programName: string; outletType: string }

interface ApprovedRow {
  outletCode: string;
  outletName: string;
  outletType: string | null;
  kind: KycApprovalKind;
  note: string | null;
  approvedAt: string;
}
interface ApprovedPage { total: number; page: number; pageSize: number; rows: ApprovedRow[] }

const KIND_LABEL: Record<KycApprovalKind, string> = { FIRST_TIME: 'First-time', RE_KYC: 'Re-KYC', UNKNOWN: 'Not known' };
const KIND_CLS: Record<KycApprovalKind, string> = {
  FIRST_TIME: 'bg-green-100 text-green-800',
  RE_KYC: 'bg-blue-100 text-blue-800',
  UNKNOWN: 'bg-gray-100 text-gray-700',
};

const fmtInt = (n: number) => n.toLocaleString('en-IN');

export function splitText(s: KycApprovalSplit): string {
  const parts = [`${fmtInt(s.firstTime)} first-time`, `${fmtInt(s.reKyc)} re-KYC`];
  if (s.unknown > 0) parts.push(`${fmtInt(s.unknown)} not known`);
  return parts.join(' · ');
}

export function KycApprovedCard({
  count, split, filters, refetching = false,
}: {
  /** `approvedInMonth`: null under All time, undefined from an older API. */
  count: number | null | undefined;
  split?: KycApprovalSplit | null;
  filters: KycApprovedFilters;
  /** The dashboard is loading new filters — the number on screen is about to change. */
  refetching?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const allTime = filters.month === ALL_TIME;
  const monthLabel = dashboardMonthLabel(filters.month);
  const hasCount = !allTime && typeof count === 'number';
  const clickable = hasCount && count > 0;

  let sub: string;
  if (allTime) sub = 'Pick a month above to see its approvals';
  else if (!hasCount) sub = 'Not available right now';
  else if (count === 0) sub = `No KYC approved in ${monthLabel}`;
  else sub = split ? splitText(split) : 'First-time / re-KYC split not available';

  // Only phrasing content: this is also the inside of a <button>.
  const body = (
    <>
      <span className="flex items-center justify-between">
        <span className="min-w-0">
          <span className="block text-sm text-gray-500">{allTime ? 'Approved in a month' : `Approved in ${monthLabel}`}</span>
          <span className="block text-3xl font-bold mt-1 text-blue-700" data-testid="kyc-approved-card-value">
            {hasCount ? fmtInt(count) : '—'}
          </span>
          <span className="block text-[11px] text-gray-500 mt-1" data-testid="kyc-approved-card-split">{sub}</span>
        </span>
        <span className="p-3 rounded-xl bg-blue-100 shrink-0">
          <FileCheck2 className="w-6 h-6 text-blue-600" aria-hidden="true" />
        </span>
      </span>
      <span className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-[10px] font-medium">
        <span className="inline-flex items-center gap-1 rounded-full border border-blue-200 bg-blue-50 px-2 py-0.5 text-blue-700">
          <CalendarDays className="w-3 h-3 shrink-0" aria-hidden="true" />
          Follows the Month filter
        </span>
        {clickable && <span className="text-blue-700 underline underline-offset-2">View outlets</span>}
      </span>
    </>
  );
  const cls = 'block w-full text-left bg-white border border-gray-100 shadow-sm rounded-2xl p-6';

  return (
    <>
      {clickable ? (
        <button
          type="button"
          onClick={() => setOpen(true)}
          disabled={refetching}
          data-testid="kyc-approved-card"
          className={`${cls} transition-colors enabled:hover:border-blue-200 enabled:hover:bg-blue-50/30 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand-primary)] disabled:opacity-60`}
        >
          {body}
        </button>
      ) : (
        <div data-testid="kyc-approved-card" className={cls}>{body}</div>
      )}
      {open && clickable && (
        <ApprovedOutletsModal count={count} filters={filters} monthLabel={monthLabel} onClose={() => setOpen(false)} />
      )}
    </>
  );
}

function ApprovedOutletsModal({
  count, filters, monthLabel, onClose,
}: {
  count: number;
  filters: KycApprovedFilters;
  monthLabel: string;
  onClose: () => void;
}) {
  const { month, programName, outletType } = filters;
  const { label: outletTypeLabel } = useOutletTypeLabels();
  const [page, setPage] = useState(1);
  const [result, setResult] = useState<ApprovedPage | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    const sp = new URLSearchParams({ month, page: String(page), pageSize: String(KYC_APPROVED_PAGE_SIZE) });
    if (programName) sp.set('programName', programName);
    if (outletType) sp.set('outletType', outletType);
    fetch(`${KYC_APPROVED_OUTLETS_URL}?${sp.toString()}`, { headers: { ...authHeader() } })
      .then(async (r) => {
        if (!r.ok) throw new Error(`Request failed (${r.status})`);
        const json = (await r.json()) as { data?: ApprovedPage } & Partial<ApprovedPage>;
        const payload = (json?.data ?? json) as ApprovedPage;
        if (!payload || !Array.isArray(payload.rows) || typeof payload.total !== 'number') throw new Error('Empty or malformed response');
        if (!cancelled) setResult(payload);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setResult(null);
        setError(err instanceof Error ? err.message : 'Failed to load outlets');
      })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [month, programName, outletType, page, attempt]);

  const total = result?.total ?? 0;
  const pageSize = result?.pageSize || KYC_APPROVED_PAGE_SIZE;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const shownPage = result?.page ?? page;
  const from = total === 0 ? 0 : (shownPage - 1) * pageSize + 1;
  const to = Math.min(total, shownPage * pageSize);
  const filterBits = [
    programName ? `Program: ${programName}` : null,
    outletType ? `Outlet type: ${outletTypeLabel(outletType, outletType)}` : null,
  ].filter(Boolean);
  const th = 'text-left font-semibold px-3 py-2';
  const pagerCls = 'inline-flex items-center gap-1 rounded-md border border-gray-200 px-2 py-1 text-xs aria-disabled:opacity-50 aria-disabled:cursor-not-allowed';
  // aria-disabled, not disabled: a disabled button would drop keyboard focus while the next page loads.
  const noPrev = loading || shownPage <= 1;
  const noNext = loading || shownPage >= pages;

  return (
    <Modal
      open
      onOpenChange={(o) => { if (!o) onClose(); }}
      title={`KYC approved in ${monthLabel}`}
      description={[
        ...filterBits,
        'Outlets whose latest KYC was approved in this month. If a KYC is sent back for re-KYC, its outlet is not counted until it is approved again. An outlet only flagged in a bulk re-KYC upload stays counted until its KYC is filed again.',
      ].join(' · ')}
      className="max-w-[calc(100vw-1rem)] sm:max-w-3xl p-4 sm:p-6"
    >
      <div className="space-y-3" data-testid="kyc-approved-list">
        {!error && (
          <p className="text-xs text-gray-500" role="status" data-testid="kyc-approved-list-count">
            {!result ? 'Loading outlets…' : `Showing ${fmtInt(from)}–${fmtInt(to)} of ${fmtInt(total)} ${total === 1 ? 'outlet' : 'outlets'}`}
          </p>
        )}
        {result && total !== count && (
          <p className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-md px-2 py-1" data-testid="kyc-approved-list-changed">
            Approvals changed since this page was loaded (the card shows {fmtInt(count)}). Refresh the page to update the card.
          </p>
        )}
        {error ? (
          <div role="alert" data-testid="kyc-approved-list-error" className="flex flex-wrap items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-3 text-xs text-red-700">
            <AlertCircle className="w-4 h-4 shrink-0" aria-hidden="true" />
            <span className="min-w-0 flex-1">Couldn&apos;t load the outlet list — {error}</span>
            <button
              type="button"
              onClick={() => setAttempt((n) => n + 1)}
              className="inline-flex items-center gap-1 rounded-md border border-red-300 bg-white px-2 py-1 font-semibold text-red-700 hover:bg-red-50"
            >
              <RefreshCw className="w-3 h-3" aria-hidden="true" /> Retry
            </button>
          </div>
        ) : !result ? (
          <div className="flex justify-center py-10 text-gray-400" data-testid="kyc-approved-list-loading">
            <Loader2 className="w-6 h-6 animate-spin" aria-hidden="true" />
          </div>
        ) : (
          <div className={`overflow-x-auto rounded-lg border border-gray-100 ${loading ? 'opacity-60' : ''}`} aria-busy={loading || undefined}>
            <table className="w-full text-xs">
              <thead className="bg-gray-50 text-gray-500">
                <tr>
                  <th scope="col" className={th}>Outlet code</th>
                  <th scope="col" className={th}>Name</th>
                  <th scope="col" className={th}>Outlet type</th>
                  <th scope="col" className={th}>KYC</th>
                  <th scope="col" className={`${th} whitespace-nowrap`}>Approved on (IST)</th>
                </tr>
              </thead>
              <tbody>
                {result.rows.length === 0 && (
                  <tr><td colSpan={5} className="px-3 py-8 text-center text-gray-500">No KYC approved in {monthLabel}.</td></tr>
                )}
                {result.rows.map((r) => (
                  <tr key={r.outletCode} className="border-t border-gray-50">
                    <td className="px-3 py-2 text-gray-600 whitespace-nowrap">{r.outletCode}</td>
                    <td className="px-3 py-2 font-medium text-gray-800 min-w-[8rem]">{r.outletName}</td>
                    <td className="px-3 py-2 text-gray-600">{r.outletType ? outletTypeLabel(r.outletType, r.outletType) : '—'}</td>
                    <td className="px-3 py-2">
                      <span className={`inline-block rounded-full px-2 py-0.5 font-semibold whitespace-nowrap ${KIND_CLS[r.kind] ?? KIND_CLS.UNKNOWN}`}>
                        {KIND_LABEL[r.kind] ?? KIND_LABEL.UNKNOWN}
                      </span>
                      {r.note && <span className="block text-[10px] text-gray-500 mt-0.5 min-w-[8rem]">{r.note}</span>}
                    </td>
                    <td className="px-3 py-2 text-gray-600 whitespace-nowrap">{formatISTDate(r.approvedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {result && pages > 1 && (
          <div className="flex items-center justify-end gap-2">
            <button type="button" className={pagerCls} aria-disabled={noPrev} onClick={() => { if (!noPrev) setPage(shownPage - 1); }}>
              <ChevronLeft className="w-3.5 h-3.5" aria-hidden="true" /> Previous
            </button>
            <span className="text-xs text-gray-500">Page {shownPage} of {pages}</span>
            <button type="button" className={pagerCls} aria-disabled={noNext} onClick={() => { if (!noNext) setPage(shownPage + 1); }}>
              Next <ChevronRight className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
          </div>
        )}
      </div>
    </Modal>
  );
}
