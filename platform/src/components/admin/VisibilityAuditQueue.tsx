'use client';

/**
 * VisibilityAuditQueue — the client Visibility Audit queue (/admin/visibility-audit; Visibility campaigns,
 * VISIBILITY-CAMPAIGNS-DESIGN.md "Review" + "Screens"). Lists campaign captures only (GET /api/visibility/audit/captures)
 * with filters month / campaign / state / zone / outlet and a status tab row with the server's counts (Waiting for
 * review, On hold, Approved, Needs re-take, Rejected, All). Head office sees a loud "N on hold — waiting for you" badge.
 *
 * Who: MIS_USER with a live Visibility Auditor grant, CLIENT_ADMIN (head office), assumed GIFSY_ADMIN. The server is the
 * gate: a tenant without the campaigns switch (Bajaj), an MIS user without a grant, or an un-assumed Gifsy admin get
 * the server's own refusal shown plainly — no queue, no silent empty list. Other roles get a plain note and no call.
 *
 * Races: every list read is sequenced (a slower older reply never overwrites a newer one); after a decision the list
 * re-reads quietly (rows stay on screen; a failed refresh says so).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { ClipboardList, Loader2, PauseCircle, ShieldCheck } from 'lucide-react';
import {
  actorLine,
  AUDIT_STATE_LABEL,
  AUDIT_STATES,
  monthLabel,
  visibilityAuditApi,
  VISIBILITY_AUDITOR_ACCESS_ROUTE,
  type AuditQueueResponse,
  type AuditReviewState,
  type CampaignOption,
} from '@/lib/visibility-audit';
import { formatISTDateTime } from '@/lib/ist-date';
import { GeoFenceBadge, STATE_STYLE, VisibilityAuditDrawer } from './VisibilityAuditDrawer';

export type AuditViewerRole = 'MIS_USER' | 'CLIENT_ADMIN' | 'GIFSY_ADMIN';

type StatusTab = AuditReviewState | 'ALL';
type ListState =
  | { status: 'loading' }
  | { status: 'refused'; message: string; httpStatus?: number }
  | { status: 'error'; message: string }
  | { status: 'ready'; data: AuditQueueResponse };

const PAGE_SIZE = 25;
const inputCls =
  'rounded-lg border border-gray-300 px-2.5 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]';

export function VisibilityAuditQueue({ role }: { role: AuditViewerRole }) {
  const headOffice = role === 'CLIENT_ADMIN' || role === 'GIFSY_ADMIN';
  const [tab, setTab] = useState<StatusTab>('PENDING');
  const [month, setMonth] = useState('');
  const [campaignId, setCampaignId] = useState('');
  const [draft, setDraft] = useState({ state: '', zone: '', q: '' });
  const [text, setText] = useState({ state: '', zone: '', q: '' });
  const [page, setPage] = useState(1);
  const [list, setList] = useState<ListState>({ status: 'loading' });
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const seq = useRef(0);

  // Campaign options: head office / Gifsy read the campaign list; an auditor cannot (that route is head-office only),
  // so for them the options are the campaigns seen in the queue so far — said on screen.
  const [campaignOptions, setCampaignOptions] = useState<CampaignOption[]>([]);
  const [campaignListError, setCampaignListError] = useState<string | null>(null);
  const [seenCampaigns, setSeenCampaigns] = useState<Record<string, string>>({});
  useEffect(() => {
    if (!headOffice) return;
    let alive = true;
    void visibilityAuditApi.campaigns().then((r) => {
      if (!alive) return;
      if (r.ok) setCampaignOptions(r.data.campaigns.map((c) => ({ id: c.id, name: c.name, statusLabel: c.statusLabel })));
      else setCampaignListError(r.message);
    });
    return () => {
      alive = false;
    };
  }, [headOffice]);

  const query = useMemo(
    () => ({
      status: tab === 'ALL' ? undefined : tab,
      month: month || undefined,
      campaignId: campaignId || undefined,
      state: text.state.trim() || undefined,
      zone: text.zone.trim() || undefined,
      q: text.q.trim() || undefined,
      page,
      limit: PAGE_SIZE,
    }),
    [tab, month, campaignId, text, page],
  );

  const load = useCallback(
    async (quiet: boolean) => {
      const mine = ++seq.current;
      if (quiet) {
        setRefreshing(true);
        setRefreshError(null);
      } else {
        setList((s) => (s.status === 'ready' ? s : { status: 'loading' }));
        setRefreshing(true);
      }
      const r = await visibilityAuditApi.list(query);
      if (mine !== seq.current) return;
      setRefreshing(false);
      if (r.ok) {
        setRefreshError(null);
        const fresh = r.data.captures.filter((c) => c.campaignId);
        if (fresh.length) {
          setSeenCampaigns((prev) => {
            const next = { ...prev };
            for (const c of fresh) next[c.campaignId] = c.campaignName;
            return next;
          });
        }
        setList({ status: 'ready', data: r.data });
        return;
      }
      if (r.status === 403) {
        setList({ status: 'refused', message: r.message, httpStatus: r.status });
        return;
      }
      // Rows already on screen stay (with "Couldn't refresh"); nothing on screen yet → the error state.
      setRefreshError(r.message);
      setList((s) => (s.status === 'ready' ? s : { status: 'error', message: r.message }));
    },
    [query],
  );

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- fetch on mount / filter change (repo pattern)
    void load(false);
  }, [load]);

  const resetPage = () => setPage(1);
  const hasFilters = !!(month || campaignId || text.state || text.zone || text.q);

  if (list.status === 'refused') {
    return (
      <div role="status" data-testid="audit-refused" className="rounded-2xl border border-gray-200 bg-white px-4 py-6 text-sm text-gray-700">
        {list.message}
      </div>
    );
  }

  const data = list.status === 'ready' ? list.data : null;
  const counts = data?.counts;
  const onHold = counts?.ON_HOLD ?? 0;
  const allCount = counts ? AUDIT_STATES.reduce((n, s) => n + (counts[s] ?? 0), 0) : null;
  const options: CampaignOption[] = headOffice
    ? campaignOptions
    : Object.entries(seenCampaigns)
        .map(([id, name]) => ({ id, name }))
        .sort((a, b) => a.name.localeCompare(b.name));

  return (
    <div className="space-y-4">
      {headOffice && (
        <div className="flex flex-wrap items-center gap-3">
          {counts && (
            <button
              type="button"
              onClick={() => {
                setTab('ON_HOLD');
                resetPage();
              }}
              data-testid="audit-hold-badge"
              className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-sm font-semibold ${
                onHold > 0 ? 'border-purple-300 bg-purple-50 text-purple-900' : 'border-gray-200 bg-gray-50 text-gray-600'
              }`}
            >
              <PauseCircle className="h-4 w-4" aria-hidden />
              {onHold > 0 ? `${onHold.toLocaleString('en-IN')} on hold — waiting for you` : 'Nothing on hold'}
            </button>
          )}
          <Link
            href={VISIBILITY_AUDITOR_ACCESS_ROUTE}
            className="inline-flex items-center gap-1.5 text-sm font-medium text-[var(--brand-primary)] hover:underline"
          >
            <ShieldCheck className="h-4 w-4" aria-hidden /> Auditor access
          </Link>
        </div>
      )}

      {/* Status tabs (server counts for the current filters) */}
      <div className="flex flex-wrap gap-1 border-b border-gray-200" role="group" aria-label="Status">
        {([...AUDIT_STATES, 'ALL'] as StatusTab[]).map((s) => {
          const n = s === 'ALL' ? allCount : (counts?.[s] ?? null);
          const label = s === 'ALL' ? 'All' : AUDIT_STATE_LABEL[s];
          return (
            <button
              key={s}
              type="button"
              aria-pressed={tab === s}
              onClick={() => {
                setTab(s);
                resetPage();
              }}
              className={`-mb-px border-b-2 px-3 py-2 text-sm font-medium ${
                tab === s ? 'border-[var(--brand-primary)] text-[var(--brand-primary)]' : 'border-transparent text-gray-600 hover:text-gray-800'
              }`}
            >
              {label}
              {n != null ? ` (${n.toLocaleString('en-IN')})` : ''}
            </button>
          );
        })}
      </div>

      {/* Filters */}
      <form
        className="flex flex-wrap items-end gap-3 rounded-xl border border-gray-200 bg-white p-3"
        onSubmit={(e) => {
          e.preventDefault();
          setText(draft);
          resetPage();
        }}
      >
        <div>
          <label htmlFor="audit-month" className="mb-1 block text-xs text-gray-600">
            Month
          </label>
          <input
            id="audit-month"
            type="month"
            value={month}
            onChange={(e) => {
              setMonth(e.target.value);
              resetPage();
            }}
            className={inputCls}
          />
        </div>
        <div>
          <label htmlFor="audit-campaign" className="mb-1 block text-xs text-gray-600">
            Campaign
          </label>
          <select
            id="audit-campaign"
            value={campaignId}
            onChange={(e) => {
              setCampaignId(e.target.value);
              resetPage();
            }}
            className={inputCls}
          >
            <option value="">All campaigns</option>
            {options.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
                {c.statusLabel ? ` (${c.statusLabel})` : ''}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor="audit-state" className="mb-1 block text-xs text-gray-600">
            State
          </label>
          <input id="audit-state" value={draft.state} onChange={(e) => setDraft({ ...draft, state: e.target.value })} className={inputCls} />
        </div>
        <div>
          <label htmlFor="audit-zone" className="mb-1 block text-xs text-gray-600">
            Zone
          </label>
          <input id="audit-zone" value={draft.zone} onChange={(e) => setDraft({ ...draft, zone: e.target.value })} className={inputCls} />
        </div>
        <div>
          <label htmlFor="audit-q" className="mb-1 block text-xs text-gray-600">
            Outlet code or name
          </label>
          <input id="audit-q" value={draft.q} maxLength={100} onChange={(e) => setDraft({ ...draft, q: e.target.value })} className={inputCls} />
        </div>
        <button type="submit" className="rounded-lg bg-[var(--brand-primary)] px-3 py-1.5 text-sm font-medium text-white hover:opacity-90">
          Apply
        </button>
        {hasFilters && (
          <button
            type="button"
            onClick={() => {
              setMonth('');
              setCampaignId('');
              setDraft({ state: '', zone: '', q: '' });
              setText({ state: '', zone: '', q: '' });
              resetPage();
            }}
            className="px-1 pb-1.5 text-sm text-gray-600 underline"
          >
            Clear filters
          </button>
        )}
        {!headOffice && (
          <p className="basis-full text-xs text-gray-500">The campaign list shows the campaigns seen in this queue so far.</p>
        )}
        {headOffice && campaignListError && (
          <p role="alert" className="basis-full text-xs text-red-700">
            Couldn&apos;t load the campaign list: {campaignListError}
          </p>
        )}
      </form>

      <div className="flex flex-wrap items-center gap-2 text-sm">
        <h2 className="font-semibold text-gray-800">
          {tab === 'ALL' ? 'All captures' : AUDIT_STATE_LABEL[tab]}
          {data ? ` (${data.pagination.total.toLocaleString('en-IN')})` : ''}
        </h2>
        {refreshing && list.status === 'ready' && (
          <span role="status" className="inline-flex items-center gap-1 text-xs text-gray-500">
            <Loader2 className="h-3 w-3 animate-spin" aria-hidden /> Refreshing…
          </span>
        )}
        {refreshError && list.status === 'ready' && (
          <span role="alert" className="text-xs text-red-700">
            Couldn&apos;t refresh the list: {refreshError} What you see may be out of date.{' '}
            <button type="button" className="underline" onClick={() => void load(true)}>
              Retry
            </button>
          </span>
        )}
      </div>

      {list.status === 'loading' ? (
        <div className="flex items-center justify-center py-16" role="status">
          <Loader2 className="h-6 w-6 animate-spin text-gray-300" aria-hidden />
          <span className="sr-only">Loading captures…</span>
        </div>
      ) : list.status === 'error' ? (
        <div role="alert" className="rounded-xl border border-red-200 bg-red-50 px-4 py-6 text-center text-sm text-red-800">
          Couldn&apos;t load the captures: {list.message}
          <button type="button" className="ml-2 underline" onClick={() => void load(false)}>
            Retry
          </button>
        </div>
      ) : data && data.captures.length === 0 ? (
        <div className="rounded-xl border border-gray-200 bg-white px-6 py-14 text-center" data-testid="audit-empty">
          <ClipboardList className="mx-auto mb-3 h-8 w-8 text-gray-300" aria-hidden />
          <p className="text-sm font-semibold text-gray-700">
            {tab === 'ALL' ? 'No captures' : `No captures in “${AUDIT_STATE_LABEL[tab]}”`}
            {hasFilters ? ' match these filters' : ''}.
          </p>
          <p className="mt-1 text-xs text-gray-500">
            {hasFilters ? 'Change or clear the filters above.' : 'Campaign captures appear here as reps send them.'}
          </p>
        </div>
      ) : data ? (
        <div className="overflow-hidden rounded-xl border border-gray-200 bg-white">
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="border-b border-gray-200 bg-gray-50">
                <tr>
                  {['Outlet', 'Campaign', 'State / Zone', 'Month', 'Rep', 'Geo-fence', 'Status'].map((h) => (
                    <th key={h} scope="col" className="px-4 py-2.5 text-left text-xs font-medium text-gray-600">
                      {h}
                    </th>
                  ))}
                  <th scope="col" className="px-4 py-2.5">
                    <span className="sr-only">Review</span>
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {data.captures.map((r) => (
                  <tr key={r.id} data-testid={`audit-row-${r.id}`}>
                    <td className="px-4 py-2.5">
                      <p className="font-medium text-gray-900">{r.outletName || 'Unnamed outlet'}</p>
                      <p className="font-mono text-xs text-gray-500">{r.outletCode}</p>
                    </td>
                    <td className="px-4 py-2.5 text-xs text-gray-700">{r.campaignName}</td>
                    <td className="px-4 py-2.5 text-xs text-gray-700">
                      {r.state || '—'}
                      <br />
                      <span className="text-gray-500">{r.zone || '—'}</span>
                    </td>
                    <td className="px-4 py-2.5 text-xs text-gray-700">{monthLabel(r.month)}</td>
                    <td className="px-4 py-2.5 text-xs text-gray-700">
                      {r.submittedBy?.name || '—'}
                      {r.submittedBy?.employeeCode ? <span className="block font-mono text-gray-500">{r.submittedBy.employeeCode}</span> : null}
                    </td>
                    <td className="px-4 py-2.5">
                      <GeoFenceBadge ok={r.geoFenceOk} />
                    </td>
                    <td className="px-4 py-2.5">
                      <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${STATE_STYLE[r.reviewState]}`}>{r.reviewLabel}</span>
                      {r.hold && (
                        <p className="mt-1 max-w-[16rem] text-[11px] text-purple-900" data-testid={`audit-row-hold-${r.id}`}>
                          By {actorLine(r.hold.heldBy.name, r.hold.heldBy.role)} · {formatISTDateTime(r.hold.heldAt)}
                          <span className="block text-gray-600">{r.hold.reason}</span>
                        </p>
                      )}
                    </td>
                    <td className="px-4 py-2.5 text-right">
                      <button
                        type="button"
                        onClick={() => setOpenId(r.id)}
                        aria-label={`Review ${r.outletName || r.outletCode}`}
                        className="text-sm font-medium text-[var(--brand-primary)] hover:underline"
                      >
                        Review
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {data.pagination.pages > 1 && (
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-gray-100 px-4 py-3 text-xs text-gray-600">
              <span>
                Page {data.pagination.page} of {data.pagination.pages} · {data.pagination.total.toLocaleString('en-IN')} captures
              </span>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                  disabled={data.pagination.page <= 1 || refreshing}
                  className="rounded-lg border border-gray-200 px-3 py-1.5 hover:bg-gray-50 disabled:opacity-40"
                >
                  Previous
                </button>
                <button
                  type="button"
                  onClick={() => setPage((p) => p + 1)}
                  disabled={data.pagination.page >= data.pagination.pages || refreshing}
                  className="rounded-lg border border-gray-200 px-3 py-1.5 hover:bg-gray-50 disabled:opacity-40"
                >
                  Next
                </button>
              </div>
            </div>
          )}
        </div>
      ) : null}

      {openId && (
        <VisibilityAuditDrawer
          key={openId}
          captureId={openId}
          onClose={() => setOpenId(null)}
          onChanged={() => void load(true)}
        />
      )}
    </div>
  );
}

export default VisibilityAuditQueue;
