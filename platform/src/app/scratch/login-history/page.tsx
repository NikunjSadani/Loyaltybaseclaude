'use client';

/**
 * /scratch/login-history — "Login history" (owner 2026-12-09). Head office (CLIENT_ADMIN) and an assumed Gifsy admin
 * see, for every person of the brand who uses scratch cards (all sales rungs, zonal admins such as Pladis' ZTMSE —
 * one option under the client's own name, after the ladder — head office, MIS; inactive / removed
 * people included and marked): last sign-in, number of sign-ins and active days per month (last 6 months).
 *
 * - Filters: role / level, search (name / employee ID / mobile last digits — debounced), "Never signed in",
 *   "Not active in the last 30 days". Sortable columns. The server filters, sorts and pages (50 a page) — the Excel
 *   download takes the same filters + sort, so the file always matches the screen.
 * - Latest request wins (a slow, older reply never overwrites a newer list).
 * - "Hide removed / left people (N)" is ON by default; it applies to the rows, the two checkbox counts, the role choices,
 *   "N of M people" (M is net of hidden people) and the Excel. When the hide alone empties the list we say so and offer
 *   "Show them".
 * - The checkbox counts are over the role + search (+ hide) set, so they match what ticking the box will show.
 * - The Excel uses the search text as typed (not the debounced copy), so it never lags the box.
 * - Empty position records with no sign-in history are not people: the server leaves them out and we SAY how many.
 * - Anyone else (MIS, SALES) sees a plain "not for your role" note and no API call; the API refuses them too.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, Download, Loader2 } from 'lucide-react';
import { Card, CardContent } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { useScratchMe } from '@/lib/scratch/me';
import { useLatestRequest } from '@/lib/scratch/paging';
import { istDateTime } from '@/lib/scratch/reports';
import { downloadBlob } from '@/lib/download';
import { scratchLoginHistoryApi, type LoginFilters, type LoginHistoryPage, type LoginHistoryRow, type LoginSortKey } from '@/lib/scratch/login-history';
import { ErrorBox, Loading } from '../_components/scratch-shared';

// Page files may only export the component (Next route rules) — these stay module-private.
const LOGIN_HISTORY_PAGE_SIZE = 50;
const LOGIN_HISTORY_EXPLANATION =
  'Sign-ins count each time the person signed in with an OTP (staying signed in is not a new sign-in). An active day is a day the person used the app.';
/** Fallback before the first reply (the server sends the same text as `trackingNote`). */
const TRACKING_NOTE = 'Active days are counted from 30 Jun 2026, when tracking started.';
const SEARCH_DEBOUNCE_MS = 300;

type ListState = { status: 'loading' } | { status: 'error'; message: string } | { status: 'ready'; data: LoginHistoryPage; refreshing: boolean };

export default function ScratchLoginHistoryPage() {
  const state = useScratchMe();
  if (state.status === 'loading') return <Loading label="Loading…" />;
  if (state.status === 'error') return <ErrorBox message={`Couldn't load your scratch-card profile: ${state.message}`} onRetry={state.retry} />;
  if (state.me.kind !== 'HO' && state.me.kind !== 'GIFSY') {
    return (
      <Card>
        <CardContent className="py-6 text-sm text-gray-700" role="status">
          Login history is for head office and Gifsy. Your role can&apos;t see it.
        </CardContent>
      </Card>
    );
  }
  return <LoginHistory />;
}

const n = (v: number) => v.toLocaleString('en-IN');

/** "••••3210" read out as "ending 3210" (the bullets mean nothing to a screen reader). */
function Mobile({ masked }: { masked: string }) {
  const last = /(\d{2,})$/.exec(masked)?.[1];
  if (!last) return <>{masked}</>;
  return (
    <>
      <span aria-hidden="true">{masked}</span>
      <span className="sr-only">ending {last}</span>
    </>
  );
}

const STATUS_VARIANT: Record<string, 'success' | 'warning' | 'danger' | 'default'> = {
  ACTIVE: 'success',
  INACTIVE: 'default',
  SUSPENDED: 'warning',
  PENDING_VERIFICATION: 'warning',
  REMOVED: 'danger',
  VACANT: 'default',
};

function LoginHistory() {
  const [role, setRole] = useState('');
  const [search, setSearch] = useState('');
  const [q, setQ] = useState('');
  const [neverSignedIn, setNeverSignedIn] = useState(false);
  const [notActive30, setNotActive30] = useState(false);
  const [hideLeft, setHideLeft] = useState(true);
  const [sort, setSort] = useState<LoginSortKey>('name');
  const [dir, setDir] = useState<'asc' | 'desc'>('asc');
  const [page, setPage] = useState(1);
  const [list, setList] = useState<ListState>({ status: 'loading' });
  const [reloadError, setReloadError] = useState<string | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const begin = useLatestRequest();
  const downloadingRef = useRef(false);

  // Search: debounced, and a new search starts at page 1.
  useEffect(() => {
    const t = setTimeout(() => {
      setQ(search.trim());
      setPage(1);
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [search]);

  // The Excel uses the search text as typed right now (not the debounced `q`), so it never lags the box.
  const exportFilters: LoginFilters = { role: role || undefined, q: search.trim() || undefined, showLeft: !hideLeft, neverSignedIn, notActive30, sort, dir };

  const load = useCallback(async () => {
    const req = begin();
    setList((s) => (s.status === 'ready' ? { ...s, refreshing: true } : { status: 'loading' }));
    const f: LoginFilters = { role: role || undefined, q: q || undefined, showLeft: !hideLeft, neverSignedIn, notActive30, sort, dir };
    const r = await scratchLoginHistoryApi.list(f, page, LOGIN_HISTORY_PAGE_SIZE, req.signal);
    if (!req.isLatest()) return;
    if (r.ok) {
      setReloadError(null);
      setList({ status: 'ready', data: r.data, refreshing: false });
    } else {
      setList((s) => (s.status === 'ready' ? { ...s, refreshing: false } : { status: 'error', message: r.message }));
      setReloadError(r.message);
    }
  }, [begin, role, q, hideLeft, neverSignedIn, notActive30, sort, dir, page]);
  useEffect(() => {
    void load();
  }, [load]);

  const changeFilter = (fn: () => void) => {
    fn();
    setPage(1);
  };

  const onSort = (k: LoginSortKey) => {
    if (sort === k) setDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    else {
      setSort(k);
      // Numbers / dates read best biggest / newest first; text A→Z.
      setDir(k === 'name' || k === 'employeeId' || k === 'role' || k === 'status' ? 'asc' : 'desc');
    }
    setPage(1);
  };

  const download = async () => {
    if (downloadingRef.current) return;
    downloadingRef.current = true;
    setDownloading(true);
    setDownloadError(null);
    const r = await scratchLoginHistoryApi.exportXlsx(exportFilters);
    downloadingRef.current = false;
    setDownloading(false);
    if (!r.ok) return setDownloadError(`The Excel could not be made: ${r.message}`);
    downloadBlob(r.data.blob, r.data.fileName);
  };

  const anyFilter = !!(role || search.trim() || neverSignedIn || notActive30 || !hideLeft);
  const clearFilters = () => {
    setRole('');
    setSearch('');
    setQ('');
    setNeverSignedIn(false);
    setNotActive30(false);
    setHideLeft(true);
    setPage(1);
  };

  const data = list.status === 'ready' ? list.data : null;

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-xl font-semibold text-gray-900">Login history</h1>
        <p className="text-sm text-gray-500">{LOGIN_HISTORY_EXPLANATION}</p>
        <p className="text-xs text-gray-500" data-testid="tracking-note">
          {data?.trackingNote || TRACKING_NOTE}
        </p>
      </div>

      <div className="flex flex-wrap items-end gap-3 rounded-xl border border-gray-200 bg-white p-3">
        <label className="flex flex-col text-xs font-medium text-gray-700">
          Role / level
          <select
            className="mt-1 h-10 min-w-40 rounded-md border border-gray-300 bg-white px-2 text-sm"
            value={role}
            onChange={(e) => changeFilter(() => setRole(e.target.value))}
          >
            <option value="">Everyone</option>
            {(data?.roles ?? []).map((r) => (
              <option key={r.key} value={r.key}>
                {r.label}
              </option>
            ))}
          </select>
        </label>
        <label className="flex min-w-56 flex-1 flex-col text-xs font-medium text-gray-700">
          Search
          <input
            type="search"
            className="mt-1 h-10 rounded-md border border-gray-300 px-2 text-sm"
            placeholder="Name, employee ID or last digits of the mobile"
            value={search}
            maxLength={60}
            onChange={(e) => setSearch(e.target.value)}
          />
        </label>
        <label className="flex min-h-10 items-center gap-2 text-sm text-gray-800">
          <input type="checkbox" className="h-4 w-4" checked={neverSignedIn} onChange={(e) => changeFilter(() => setNeverSignedIn(e.target.checked))} />
          Never signed in{data ? ` (${n(data.counts.neverSignedIn)})` : ''}
        </label>
        <label className="flex min-h-10 items-center gap-2 text-sm text-gray-800">
          <input type="checkbox" className="h-4 w-4" checked={notActive30} onChange={(e) => changeFilter(() => setNotActive30(e.target.checked))} />
          Not active in the last {data?.notActiveDays ?? 30} days{data ? ` (${n(data.counts.notActive30)})` : ''}
        </label>
        <label className="flex min-h-10 items-center gap-2 text-sm text-gray-800">
          <input type="checkbox" className="h-4 w-4" checked={hideLeft} onChange={(e) => changeFilter(() => setHideLeft(e.target.checked))} />
          Hide removed / left people{data ? ` (${n(data.hiddenLeftCount)})` : ''}
        </label>
        {anyFilter && (
          <Button type="button" variant="outline" size="sm" onClick={clearFilters}>
            Clear filters
          </Button>
        )}
        <Button type="button" onClick={() => void download()} disabled={downloading || !data} className="ml-auto">
          {downloading ? <Loader2 className="mr-1 h-4 w-4 animate-spin" aria-hidden="true" /> : <Download className="mr-1 h-4 w-4" aria-hidden="true" />}
          {downloading ? 'Making the Excel…' : 'Download Excel'}
        </Button>
      </div>

      {downloadError && <ErrorBox message={downloadError} />}
      {list.status === 'ready' && reloadError && <ErrorBox message={`Couldn't refresh the list: ${reloadError} What you see may be out of date.`} onRetry={() => void load()} />}

      {list.status === 'loading' && <Loading label="Loading login history…" />}
      {list.status === 'error' && <ErrorBox message={list.message} onRetry={() => void load()} />}
      {data && (
        <>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-gray-600" role="status">
            <span>
              {data.total === data.totalPeople ? `${n(data.totalPeople)} people` : `${n(data.total)} of ${n(data.totalPeople)} people match`}
            </span>
            {list.status === 'ready' && list.refreshing && (
              <span>
                <Loader2 className="mr-1 inline h-3 w-3 animate-spin" aria-hidden="true" />
                Updating…
              </span>
            )}
          </div>
          {data.hiddenVacant > 0 && (
            <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
              {n(data.hiddenVacant)} empty position {data.hiddenVacant === 1 ? 'record' : 'records'} in the employee hierarchy (vacant, or since filled by
              someone new) {data.hiddenVacant === 1 ? 'is' : 'are'} not listed — no sign-in history, not a person.
            </p>
          )}

          {data.totalPeople === 0 && data.hiddenLeftCount === 0 && !role && !q ? (
            <Card>
              <CardContent className="py-6 text-sm text-gray-600" role="status">
                This brand has no head office, MIS, sales or zonal users yet. They appear here once they are added (sales people through the employee hierarchy).
              </CardContent>
            </Card>
          ) : data.rows.length === 0 ? (
            <Card>
              <CardContent className="py-6 text-sm text-gray-600" role="status">
                {hideLeft && data.hiddenLeftMatchingCount > 0 ? (
                  <>Everyone matching is a removed or left person — untick &lsquo;Hide removed / left people&rsquo; to see them. </>
                ) : (
                  <>No one matches these filters. </>
                )}
                {hideLeft && data.hiddenLeftMatchingCount > 0 && (
                  <button type="button" className="mr-3 underline" onClick={() => changeFilter(() => setHideLeft(false))}>
                    Show them
                  </button>
                )}
                <button type="button" className="underline" onClick={clearFilters}>
                  Clear filters
                </button>
              </CardContent>
            </Card>
          ) : (
            <LoginTable data={data} sort={sort} dir={dir} onSort={onSort} />
          )}

          {data.total > data.pageSize && (
            <nav className="flex items-center justify-between gap-2 text-sm" aria-label="Pages">
              <span className="text-gray-600">
                {n((data.page - 1) * data.pageSize + 1)}–{n(Math.min(data.page * data.pageSize, data.total))} of {n(data.total)}
              </span>
              <span className="flex gap-2">
                <Button type="button" variant="outline" size="sm" disabled={data.page <= 1} onClick={() => setPage(data.page - 1)}>
                  Previous
                </Button>
                <Button type="button" variant="outline" size="sm" disabled={data.page * data.pageSize >= data.total} onClick={() => setPage(data.page + 1)}>
                  Next
                </Button>
              </span>
            </nav>
          )}
        </>
      )}
    </div>
  );
}

function SortHead({
  k,
  sort,
  dir,
  onSort,
  children,
  num,
}: {
  k: LoginSortKey;
  sort: LoginSortKey;
  dir: 'asc' | 'desc';
  onSort: (k: LoginSortKey) => void;
  children: React.ReactNode;
  num?: boolean;
}) {
  const active = sort === k;
  return (
    <th scope="col" aria-sort={active ? (dir === 'asc' ? 'ascending' : 'descending') : 'none'} className={`px-2 py-2 font-medium ${num ? 'text-right' : 'text-left'}`}>
      {/* ≥ 44px tap target on phones; compact on wider screens. */}
      <button type="button" className="inline-flex min-h-11 items-center gap-1 hover:underline sm:min-h-0" onClick={() => onSort(k)}>
        {children}
        {active && (dir === 'asc' ? <ArrowUp className="h-3 w-3" aria-hidden="true" /> : <ArrowDown className="h-3 w-3" aria-hidden="true" />)}
      </button>
    </th>
  );
}

function LoginTable({ data, sort, dir, onSort }: { data: LoginHistoryPage; sort: LoginSortKey; dir: 'asc' | 'desc'; onSort: (k: LoginSortKey) => void }) {
  return (
    <div className="overflow-x-auto rounded-xl border border-gray-200 bg-white">
      <table className="min-w-full text-sm" aria-label="Login history">
        <thead className="bg-gray-50 text-xs text-gray-600">
          <tr>
            <SortHead sort={sort} dir={dir} onSort={onSort} k="name">Name</SortHead>
            <SortHead sort={sort} dir={dir} onSort={onSort} k="employeeId">Employee ID</SortHead>
            <SortHead sort={sort} dir={dir} onSort={onSort} k="role">Role / level</SortHead>
            <th scope="col" className="px-2 py-2 text-left font-medium">
              Mobile
            </th>
            <SortHead sort={sort} dir={dir} onSort={onSort} k="status">Status</SortHead>
            <SortHead sort={sort} dir={dir} onSort={onSort} k="lastSignIn">Last sign-in</SortHead>
            <SortHead sort={sort} dir={dir} onSort={onSort} k="signIns" num>
              Sign-ins
            </SortHead>
            {data.months.map((m, i) => (
              <SortHead key={m.ym} sort={sort} dir={dir} onSort={onSort} k={`m${i}` as LoginSortKey} num>
                <span className="flex flex-col items-end leading-tight">
                  <span>{m.label}</span>
                  <span className="font-normal text-gray-500">{i === 0 ? 'this month' : i === 1 ? 'last month' : 'active days'}</span>
                </span>
              </SortHead>
            ))}
          </tr>
        </thead>
        <tbody>
          {data.rows.map((r) => (
            <Row key={r.userId} r={r} />
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Row({ r }: { r: LoginHistoryRow }) {
  return (
    <tr className="border-t border-gray-100" data-testid={`login-row-${r.userId}`}>
      <td className="px-2 py-2 font-medium text-gray-900">{r.name}</td>
      <td className="px-2 py-2 text-gray-700">{r.employeeId ?? '—'}</td>
      <td className="px-2 py-2 text-gray-700">{r.roleLabel}</td>
      <td className="px-2 py-2 text-gray-700 whitespace-nowrap">
        <Mobile masked={r.mobileMasked} />
      </td>
      <td className="px-2 py-2">
        <Badge variant={STATUS_VARIANT[r.status] ?? 'default'}>{r.statusLabel}</Badge>
      </td>
      <td className="px-2 py-2 whitespace-nowrap text-gray-700">{r.lastSignInAt ? istDateTime(r.lastSignInAt) : <span className="text-amber-800">Never signed in</span>}</td>
      <td className="px-2 py-2 text-right tabular-nums">{n(r.signIns)}</td>
      {r.activeDays.map((d, i) => (
        <td key={i} className={`px-2 py-2 text-right tabular-nums ${d === 0 ? 'text-gray-400' : 'text-gray-900'}`}>
          {d}
        </td>
      ))}
    </tr>
  );
}
