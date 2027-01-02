'use client';

/**
 * VisibilityAuditQueue — the client Visibility Audit queue (/admin/visibility-audit; Visibility campaigns,
 * VISIBILITY-CAMPAIGNS-DESIGN.md "Review" + "Screens"). Lists ALL the tenant's visibility captures — standing (no
 * campaign, shown as 'Standing') and campaign ones (GET /api/visibility/audit/captures) — with filters month / campaign
 * (incl. "Standing (no campaign)" = campaignId=STANDING) / state / zone / outlet and a status tab row with the server's counts (Waiting for
 * review, On hold, Approved, Needs re-take, Rejected, All). Head office sees a loud "N on hold — waiting for you" badge.
 *
 * Who: MIS_USER with a live Visibility Auditor grant, CLIENT_ADMIN (head office), assumed GIFSY_ADMIN. The server is the
 * gate: a tenant without the campaigns switch (Bajaj), an MIS user without a grant, or an un-assumed Gifsy admin get
 * the server's own refusal shown plainly — no queue, no silent empty list. Other roles get a plain note and no call.
 *
 * Races: every list read is sequenced (a slower older reply never overwrites a newer one); after a decision the list
 * re-reads quietly (rows stay on screen; a failed refresh says so). A page that no longer exists after a refresh /
 * decision (the last row was decided) clamps to the last real page and re-reads — never a false "nothing to review".
 *
 * Filters: ONE apply model — every filter applies instantly (month / campaign on change; state / zone / outlet text
 * after a 300 ms pause in typing); every filter change goes back to page 1. No Apply button.
 *
 * Focus: closing the drawer returns focus to the row's Review button, or — when that row left the list (decided) — to
 * the list heading; never lost to <body>.
 *
 * Deep link (N6): `?capture=<id>` (the hold notification's link) opens the drawer for that capture on load — loaded by
 * id through the drawer's own detail read, so it works whether or not the capture is on the first page / current tab.
 * Closing the drawer removes the param (router.replace), so a refresh doesn't reopen it. Read after mount from
 * window.location (hydration-safe; no useSearchParams Suspense boundary needed).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { ClipboardList, Loader2, PauseCircle, ShieldCheck } from 'lucide-react';
import {
  actorLine,
  AUDIT_STATE_LABEL,
  AUDIT_STATES,
  monthLabel,
  STANDING_CAMPAIGN_FILTER,
  STANDING_CAMPAIGN_OPTION_LABEL,
  visibilityAuditApi,
  VISIBILITY_AUDITOR_ACCESS_ROUTE,
  type AuditQueueResponse,
  type AuditReviewState,
  type CampaignOption,
} from '@/lib/visibility-audit';
import { formatISTDateTime } from '@/lib/ist-date';
import { formatCampaignCount } from '@/lib/visibility-campaigns-shared';
import { GeoFenceBadge, STATE_STYLE, VisibilityAuditDrawer } from './VisibilityAuditDrawer';

/** Text filters (state / zone / outlet search) apply after this pause in typing. */
export const AUDIT_TEXT_FILTER_DEBOUNCE_MS = 300;

/** The deep-link query param the hold notification uses: `/admin/visibility-audit?capture=<id>`. */
export const AUDIT_CAPTURE_PARAM = 'capture';

export type AuditViewerRole ='MIS_USER' | 'CLIENT_ADMIN' | 'GIFSY_ADMIN';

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
  const router = useRouter();
  const pathname = usePathname();
  /** The drawer was opened from `?capture=<id>` — on close the param is removed from the address. */
  const openedFromLink = useRef(false);
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const id = new URLSearchParams(window.location.search).get(AUDIT_CAPTURE_PARAM)?.trim();
    if (!id) return;
    openedFromLink.current = true;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- URL read after mount (hydration-safe)
    setOpenId(id);
  }, []);
  const closeDrawer = useCallback(() => {
    setOpenId(null);
    if (!openedFromLink.current || typeof window === 'undefined') return;
    openedFromLink.current = false;
    const params = new URLSearchParams(window.location.search);
    if (!params.has(AUDIT_CAPTURE_PARAM)) return;
    params.delete(AUDIT_CAPTURE_PARAM);
    const q = params.toString();
    router.replace(`${pathname || window.location.pathname}${q ? `?${q}` : ''}`, { scroll: false });
  }, [router, pathname]);
  const seq = useRef(0);
  const headingRef = useRef<HTMLHeadingElement>(null);
  /** The capture whose drawer just closed — if its row leaves the list on the refresh, focus goes to the heading. */
  const focusAfterClose = useRef<string | null>(null);

  // Text filters: typed into `draft`, applied to `text` after a pause (one instant model for every filter).
  useEffect(() => {
    if (draft.state === text.state && draft.zone === text.zone && draft.q === text.q) return;
    const t = setTimeout(() => {
      setText(draft);
      setPage(1);
    }, AUDIT_TEXT_FILTER_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [draft, text]);

  // Campaign options: every audit caller (auditor included) reads GET /audit/campaigns (this tenant's campaigns). If
  // that read fails, the options fall back to the campaigns seen in the queue so far — and the screen says so.
  const [campaignOptions, setCampaignOptions] = useState<CampaignOption[] | null>(null);
  const [campaignListError, setCampaignListError] = useState<string | null>(null);
  const [seenCampaigns, setSeenCampaigns] = useState<Record<string, string>>({});
  useEffect(() => {
    let alive = true;
    void visibilityAuditApi.campaigns().then((r) => {
      if (!alive) return;
      if (r.ok) setCampaignOptions(r.data.campaigns);
      else setCampaignListError(r.message);
    });
    return () => {
      alive = false;
    };
  }, []);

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
        // Standing captures (campaignId null) have their own fixed filter option — only campaign rows are "seen".
        const fresh = r.data.captures.filter((c): c is typeof c & { campaignId: string } => !!c.campaignId);
        if (fresh.length) {
          setSeenCampaigns((prev) => {
            const next = { ...prev };
            for (const c of fresh) next[c.campaignId] = c.campaignName;
            return next;
          });
        }
        setList({ status: 'ready', data: r.data });
        // The page asked for no longer exists (its last rows were decided / the list shrank): go to the last real
        // page — the query change re-reads it. Never show "nothing to review" while there is something.
        const lastPage = Math.max(1, r.data.pagination.pages || 1);
        if (r.data.captures.length === 0 && r.data.pagination.total > 0 && (query.page ?? 1) > lastPage) {
          setPage(lastPage);
        }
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

  // After the drawer closed: once the quiet refresh has landed, a focus left on <body> (the row left the list) moves
  // to the list heading.
  useEffect(() => {
    if (openId || !focusAfterClose.current || refreshing) return;
    const el = typeof document !== 'undefined' ? document.activeElement : null;
    if (!el || el === document.body || !el.isConnected) headingRef.current?.focus();
    focusAfterClose.current = null;
  }, [list, refreshing, openId]);

  const onDrawerCloseAutoFocus = useCallback((e: Event, id: string) => {
    e.preventDefault();
    focusAfterClose.current = id;
    const btn = document.getElementById(`audit-review-${id}`);
    if (btn) btn.focus();
    else headingRef.current?.focus();
  }, []);

  const resetPage = () => setPage(1);
  /** Filters actually applied to the list (the empty copy speaks about these). */
  const hasFilters = !!(month || campaignId || text.state.trim() || text.zone.trim() || text.q.trim());
  /** Anything in a filter box, applied or still being typed — shows "Clear filters". */
  const anyFilterInput = hasFilters || !!(draft.state || draft.zone || draft.q);
  const clearFilters = () => {
    setMonth('');
    setCampaignId('');
    setDraft({ state: '', zone: '', q: '' });
    setText({ state: '', zone: '', q: '' });
    resetPage();
  };

  if (list.status === 'refused') {
    return (
      <div role="status" data-testid="audit-refused" className="rounded-2xl border border-gray-200 bg-white px-4 py-6 text-sm text-gray-700">
        {list.message}
      </div>
    );
  }

  const data = list.status === 'ready' ? list.data : null;
  const counts = data?.counts;
  // Head office's "waiting for you" figure is ALL held captures of the tenant, whatever the filters (server heldTotal);
  // an older reply without it falls back to the filtered count.
  const onHold = typeof data?.heldTotal === 'number' ? data.heldTotal : (counts?.ON_HOLD ?? 0);
  /** The page is past the end (being clamped) or emptied under us while rows still exist — never the empty copy. */
  const pageGone = !!data && data.captures.length === 0 && data.pagination.total > 0;
  const allCount = counts ? AUDIT_STATES.reduce((n, s) => n + (counts[s] ?? 0), 0) : null;
  const options: Array<Pick<CampaignOption, 'id' | 'name'> & { statusLabel?: string }> = campaignOptions
    ? campaignOptions
    : Object.entries(seenCampaigns)
        .map(([id, name]) => ({ id, name }))
        .sort((a, b) => a.name.localeCompare(b.name));

  return (
    <div className="space-y-4">
      {headOffice && (
        <div className="flex flex-wrap items-center gap-3">
          {data && (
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
              {onHold > 0 ? `${formatCampaignCount(onHold)} on hold — waiting for you` : 'Nothing on hold'}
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
              {n != null ? ` (${formatCampaignCount(n)})` : ''}
            </button>
          );
        })}
      </div>

      {/* Filters — all instant (text after a 300 ms pause); Enter applies the typed text at once. */}
      <form
        role="search"
        aria-label="Filter captures"
        className="flex flex-wrap items-end gap-3 rounded-xl border border-gray-200 bg-white p-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (draft.state !== text.state || draft.zone !== text.zone || draft.q !== text.q) {
            setText(draft);
            resetPage();
          }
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
            {/* '' = every capture, standing and campaign; STANDING = the standing captures only (no campaign). */}
            <option value="">All captures</option>
            <option value={STANDING_CAMPAIGN_FILTER}>{STANDING_CAMPAIGN_OPTION_LABEL}</option>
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
        {anyFilterInput && (
          <button type="button" onClick={clearFilters} className="px-1 pb-1.5 text-sm text-gray-600 underline">
            Clear filters
          </button>
        )}
        {campaignListError && (
          <p role="alert" className="basis-full text-xs text-red-700">
            Couldn&apos;t load the campaign list: {campaignListError} The list shows the campaigns seen in this queue so far.
          </p>
        )}
      </form>

      <div className="flex flex-wrap items-center gap-2 text-sm">
        <h2 ref={headingRef} tabIndex={-1} data-testid="audit-list-heading" className="font-semibold text-gray-800 focus:outline-none">
          {tab === 'ALL' ? 'All captures' : AUDIT_STATE_LABEL[tab]}
          {data ? ` (${formatCampaignCount(data.pagination.total)})` : ''}
        </h2>
        {refreshing && list.status === 'ready' && (
          <span role="status" aria-live="polite" className="inline-flex items-center gap-1 text-xs text-gray-500">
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
        <div className="flex items-center justify-center gap-2 py-16 text-sm text-gray-500" role="status" aria-live="polite" data-testid="audit-loading">
          <Loader2 className="h-6 w-6 animate-spin text-gray-300" aria-hidden />
          <span>Loading captures…</span>
        </div>
      ) : list.status === 'error' ? (
        <div role="alert" className="rounded-xl border border-red-200 bg-red-50 px-4 py-6 text-center text-sm text-red-800">
          Couldn&apos;t load the captures: {list.message}
          <button type="button" className="ml-2 underline" onClick={() => void load(false)}>
            Retry
          </button>
        </div>
      ) : pageGone ? (
        // Past the last page (its rows were decided): the clamp to the last real page is re-reading it.
        <div className="rounded-xl border border-gray-200 bg-white px-6 py-10 text-center text-sm text-gray-600" data-testid="audit-page-gone">
          {page > Math.max(1, data!.pagination.pages) ? (
            <span role="status" aria-live="polite" className="inline-flex items-center gap-2">
              <Loader2 className="h-4 w-4 animate-spin text-gray-400" aria-hidden /> This page is now empty — moving to the last page…
            </span>
          ) : (
            <span role="status" aria-live="polite">
              This page is now empty ({formatCampaignCount(data!.pagination.total)} captures are on other pages).{' '}
              {page > 1 ? (
                <button type="button" className="underline" onClick={() => setPage(1)}>
                  Go to page 1
                </button>
              ) : (
                <button type="button" className="underline" onClick={() => void load(true)}>
                  Reload
                </button>
              )}
            </span>
          )}
        </div>
      ) : data && data.captures.length === 0 ? (
        <div className="rounded-xl border border-gray-200 bg-white px-6 py-14 text-center" data-testid="audit-empty">
          <ClipboardList className="mx-auto mb-3 h-8 w-8 text-gray-300" aria-hidden />
          {hasFilters ? (
            <>
              <p className="text-sm font-semibold text-gray-700">No captures match these filters.</p>
              <p className="mt-1 text-xs text-gray-500">
                Nothing in “{tab === 'ALL' ? 'All' : AUDIT_STATE_LABEL[tab]}” for the filters you chose.{' '}
                <button type="button" onClick={clearFilters} className="font-medium text-[var(--brand-primary)] underline" data-testid="audit-empty-clear">
                  Clear filters
                </button>
              </p>
            </>
          ) : (
            <>
              <p className="text-sm font-semibold text-gray-700">
                {tab === 'ALL' ? 'No captures yet.' : `No captures in “${AUDIT_STATE_LABEL[tab]}”.`}
              </p>
              <p className="mt-1 text-xs text-gray-500">Visibility captures — standing and campaign — appear here as reps send them.</p>
            </>
          )}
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
                        id={`audit-review-${r.id}`}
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
                Page {formatCampaignCount(data.pagination.page)} of {formatCampaignCount(data.pagination.pages)} ·{' '}
                {formatCampaignCount(data.pagination.total)} captures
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
          onClose={closeDrawer}
          onChanged={() => void load(true)}
          onCloseAutoFocus={(e) => onDrawerCloseAutoFocus(e, openId)}
        />
      )}
    </div>
  );
}

export default VisibilityAuditQueue;
