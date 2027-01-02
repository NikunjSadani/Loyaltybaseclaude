'use client';

/** Campaign list: status filter + search + paged table (status, months, outlets, this month's progress, photo form). */

import { useCallback, useEffect, useRef, useState } from 'react';
import { Plus, Search } from 'lucide-react';
import { isIdentityChanged } from '@/lib/page-identity';
import {
  formatCampaignCount as fmt, formatCampaignMonth as monthLabel, formatCampaignMonthRange as monthRangeLabel,
} from '@/lib/visibility-campaigns-shared';
import {
  visibilityCampaignsApi, type CampaignDto, type CampaignStatus, type Pagination,
} from '@/lib/visibility-campaigns';
import { ErrorBlock, LoadingBlock, StatusBadge, outletsText } from './campaign-ui';

const STATUS_FILTERS: Array<{ value: '' | CampaignStatus; label: string }> = [
  { value: '', label: 'All' },
  { value: 'LIVE', label: 'Live' },
  { value: 'SCHEDULED', label: 'Scheduled' },
  { value: 'ENDED', label: 'Ended' },
  { value: 'ARCHIVED', label: 'Archived' },
];

const PAGE_SIZE = 20;

export function CampaignList({ onOpen, onCreate }: { onOpen: (id: string) => void; onCreate: () => void }) {
  const [status, setStatus] = useState<'' | CampaignStatus>('');
  const [qInput, setQInput] = useState('');
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const [rows, setRows] = useState<CampaignDto[] | null>(null);
  const [pagination, setPagination] = useState<Pagination | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);

  const load = useCallback(async () => {
    const my = ++seq.current;
    setLoading(true);
    setError(null);
    const res = await visibilityCampaignsApi.list({ status: status || undefined, q: q || undefined, page, limit: PAGE_SIZE });
    if (my !== seq.current) return;
    setLoading(false);
    if (res.success) {
      setRows(res.data?.campaigns ?? []);
      setPagination(res.data?.pagination ?? null);
    } else if (!isIdentityChanged(res)) {
      setError(res.error || "Couldn't load the campaigns.");
    }
  }, [status, q, page]);

  useEffect(() => { void load(); }, [load]);

  return (
    <div className="space-y-3" data-testid="campaign-list">
      <div className="flex flex-wrap items-end gap-2 justify-between">
        <div className="flex flex-wrap items-end gap-2">
          <label className="text-xs text-gray-600">
            <span className="block mb-1">Status</span>
            <select value={status} onChange={(e) => { setStatus(e.target.value as '' | CampaignStatus); setPage(1); }}
              aria-label="Filter by status"
              className="border border-gray-300 rounded-lg px-2.5 py-1.5 text-sm bg-white">
              {STATUS_FILTERS.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
            </select>
          </label>
          <form className="flex items-end gap-1" onSubmit={(e) => { e.preventDefault(); setQ(qInput.trim()); setPage(1); }}>
            <label className="text-xs text-gray-600">
              <span className="block mb-1">Search</span>
              <input type="search" value={qInput} onChange={(e) => setQInput(e.target.value)} placeholder="Campaign name"
                aria-label="Search campaigns"
                className="border border-gray-300 rounded-lg px-2.5 py-1.5 text-sm w-48" />
            </label>
            <button type="submit" aria-label="Search" className="p-2 border border-gray-300 rounded-lg text-gray-500 hover:text-gray-700">
              <Search className="w-4 h-4" aria-hidden />
            </button>
          </form>
        </div>
        <button type="button" onClick={onCreate}
          className="flex items-center gap-1.5 px-4 py-2 text-sm font-medium bg-[var(--brand-primary)] text-white rounded-lg hover:bg-[var(--brand-primary-dark)]">
          <Plus className="w-4 h-4" aria-hidden /> New campaign
        </button>
      </div>

      {loading && !rows ? (
        <LoadingBlock label="Loading campaigns" />
      ) : error ? (
        <ErrorBlock message={error} onRetry={() => void load()} retrying={loading} />
      ) : rows && rows.length === 0 ? (
        <div className="bg-white border border-dashed border-gray-200 rounded-xl p-8 text-center" data-testid="campaign-list-empty">
          <p className="text-sm text-gray-600">
            {status || q ? 'No campaigns match this filter.' : 'No campaigns yet.'}
          </p>
          {!status && !q && (
            <p className="text-xs text-gray-400 mt-1">
              Create a campaign, add its outlets, and reps will capture those outlets once a month while it is live.
            </p>
          )}
        </div>
      ) : (
        <div className={`bg-white border border-gray-200 rounded-xl overflow-x-auto ${loading ? 'opacity-60' : ''}`} aria-busy={loading}>
          <table className="w-full text-sm">
            <thead className="bg-gray-50 text-[11px] uppercase tracking-wide text-gray-500">
              <tr>
                <th scope="col" className="text-left px-3 py-2">Campaign</th>
                <th scope="col" className="text-left px-3 py-2">Status</th>
                <th scope="col" className="text-left px-3 py-2">Months</th>
                <th scope="col" className="text-right px-3 py-2">Outlets</th>
                <th scope="col" className="text-left px-3 py-2">This month</th>
                <th scope="col" className="text-left px-3 py-2">Photo form</th>
              </tr>
            </thead>
            <tbody>
              {(rows ?? []).map((c) => (
                <tr key={c.id} className="border-t border-gray-100 hover:bg-gray-50">
                  <td className="px-3 py-2">
                    <button type="button" onClick={() => onOpen(c.id)} className="font-medium text-[var(--brand-primary)] hover:underline text-left">
                      {c.name}
                    </button>
                  </td>
                  <td className="px-3 py-2"><StatusBadge status={c.status} label={c.statusLabel} /></td>
                  <td className="px-3 py-2 text-gray-700 whitespace-nowrap">{monthRangeLabel(c.startMonth, c.endMonth)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{fmt(c.outletCount)}</td>
                  <td className="px-3 py-2 text-[11px] text-gray-600">
                    {c.progress && c.status === 'LIVE' ? (
                      <span>
                        {monthLabel(c.progress.month)}: {outletsText(c.progress.outletsThisMonth)} · {fmt(c.progress.approved)} approved ·{' '}
                        {fmt(c.progress.submitted)} waiting · {fmt(c.progress.onHold)} on hold · {fmt(c.progress.rejected + c.progress.changesRequested)} rejected / re-take
                      </span>
                    ) : <span className="text-gray-400">—</span>}
                  </td>
                  <td className="px-3 py-2 text-[11px]">
                    {c.formVersion != null
                      ? <span className="text-gray-700">Version {c.formVersion}</span>
                      : <span className="text-red-600">Not published — reps cannot capture</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {pagination && pagination.pages > 1 && !error && (
        <div className="flex items-center justify-end gap-2 text-xs text-gray-600">
          <button type="button" disabled={page <= 1 || loading} onClick={() => setPage((p) => p - 1)}
            className="px-2.5 py-1 border border-gray-300 rounded-lg disabled:opacity-40">Previous</button>
          <span>Page {fmt(pagination.page)} of {fmt(pagination.pages)} · {fmt(pagination.total)} campaigns</span>
          <button type="button" disabled={page >= pagination.pages || loading} onClick={() => setPage((p) => p + 1)}
            className="px-2.5 py-1 border border-gray-300 rounded-lg disabled:opacity-40">Next</button>
        </div>
      )}
    </div>
  );
}
