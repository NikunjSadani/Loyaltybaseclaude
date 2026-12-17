'use client';

/**
 * /scratch/transactions — every redemption the caller may see, one row per redemption with its cards (WP-W7, design
 * §5.2, §6 rule 4, §7.1).
 *
 * Scope (server): SALES = themselves + their team incl. removed reps ("My redemptions" narrows to their own);
 * HO / Gifsy / MIS = the whole brand. Amounts: the SERVER masks every unrevealed amount for SALES — this page shows
 * "Hidden until scratched"; HO / Gifsy / MIS see the amounts (D1′ scope).
 * Filters: outlet progress, club, dates (IST days), search (outlet ID / name / ref), "not in list" (D6), "link not
 * delivered" (failed / never sent / accepted by MSG91 but reported not delivered / no delivery report after 24 h — §10A). Deep links from the dashboard pre-fill them (`?delivery=problem`, `?inList=false`,
 * `?progress=…`).
 * Actions: "Send a new link" (the redeemer, their managers, HO, Gifsy — the old link stops, OQ-7); Gifsy "Get link"
 * (shown once, M6); Gifsy ADMIN only "Edit" / "Delete" of an unpaid redemption (_components/manage-redemption.tsx —
 * the outcome shows as a banner above the list that takes focus; then ONLY that row is re-read in place (replaced, or
 * removed when it no longer matches — a deleted one) so the list, its "Load more" pages and the scroll position stay.
 * A row with any card in a payment file (payout status other than "not paid") shows "Locked — in a payment file"
 * instead of the buttons; the server refuses it anyway). MIS is read-only — no action buttons. Every outcome is shown, failures by channel with the reason.
 * Excel: HO / Gifsy / MIS, and SALES only at the ZNM / NSM levels (OQ-19) — masked exactly like the screen; built in
 * the browser with the formula-safe helpers (lib/xlsx-safe).
 * Delivery (owner 2026-12-07 — "we dont need to show whatsapp and sms delivery status to the sales team"): SALES get
 * `delivery: null` from the server — no delivery note, no per-channel lines, no "link not delivered" filter, no
 * delivery columns in their Excel; a resend just says which channel(s) the new link went to.
 * Layout (owner 2026-12-07 — "very cluttered … check how earlier it was being shown"): a compact table like the old
 * app, ONE plain line per redemption (Date · Ref · Outlet · Rep · Club · Cards · Amount · Status; two lines on a
 * phone). No badges: ONE amber "⚠ Check" / "⚠ Not in list" marker (reasons in the tooltip), and a red delivery note
 * ONLY when a message went wrong. Opening a row shows everything (cards, flags explained, per-channel delivery, rep,
 * mobile, actions). Resend offers WhatsApp / SMS / both (owner 2026-12-07); every choice rotates the link.
 * Self-dealing flags (security audit 2026-11-30): HO / Gifsy / MIS see each row's flags as the marker (the server's
 * reasons as the tooltip, and spelled out when the row is opened), a "Possible self-dealing only" filter
 * (`flagged=true`, deep link `?flagged=true` from the dashboard) and the flags column in the Excel file. SALES get
 * `flags: null` from the server and are never offered the filter (the API answers 403 to it) — a `?flagged=true`
 * link opened by a sales user is ignored.
 */

import React, { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { ChevronDown, ChevronRight, Download, Loader2 } from 'lucide-react';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { downloadBlob } from '@/lib/download';
import type { ScratchMe, ScratchMeCampaign } from '@/lib/scratch/me';
import {
  amountLabel,
  approvalLabel,
  buildTransactionsWorkbook,
  deliveryCell,
  exportFileName,
  istDateTime,
  isSelfDealingCode,
  payoutLabel,
  progressLabel,
  riskFlagLabel,
  SCRATCH_PROGRESS,
  scratchReportsApi,
  totalLabel,
  type ScratchProgress,
  type ScratchTxFilters,
  type ScratchTxPage,
  type ScratchTxRow,
  zoneLabel,
  HANDED_OVER_TEXT,
} from '@/lib/scratch/reports';
import { ACCEPTED_STATUSES } from '@/lib/scratch/redeem';
import { appendUnique, useLatestRequest } from '@/lib/scratch/paging';
import { ClosedBanner, ErrorBox, Loading, WithScratchCampaign } from '../_components/scratch-shared';
import { channelName, channelsOf, ResendButtons, resendConfirmText, resendConfirmTitle, resendResultLines, type ResendChoice, type ResendResult } from '../_components/resend-choice';
import { checkMarker, deliveryAlert, rowStatus } from './row-summary';
import { outletListLabel } from '@/lib/scratch/outlet-id';
import { formatMeasure, measureNoun, measureOf, type ScratchMeasure } from '@/lib/scratch/measure';
import { ManageRedemptionActions, type ManageOutcome } from './_components/manage-redemption';

/** From after To (ISO yyyy-mm-dd compares as text) — the filter is refused with an inline error, never sent. */
function dateRangeError(from?: string, to?: string): string | null {
  return from && to && from > to ? '“From” is after “To” — pick a From date on or before the To date.' : null;
}

export default function ScratchTransactionsPage() {
  return (
    <Suspense fallback={<Loading label="Loading…" />}>
      <TransactionsScreen />
    </Suspense>
  );
}

function TransactionsScreen() {
  const params = useSearchParams();
  const initial: ScratchTxFilters = {
    flagged: params.get('flagged') === 'true' ? 'true' : '',
    progress: (SCRATCH_PROGRESS as string[]).includes(params.get('progress') ?? '') ? (params.get('progress') as ScratchProgress) : '',
    inList: params.get('inList') === 'false' ? 'false' : params.get('inList') === 'true' ? 'true' : '',
    delivery: params.get('delivery') === 'problem' ? 'problem' : '',
  };
  return (
    <WithScratchCampaign>
      {(me, campaign, picker) => <Transactions key={campaign.id} me={me} campaign={campaign} picker={picker} initial={initial} />}
    </WithScratchCampaign>
  );
}

type ListState = { status: 'loading' } | { status: 'error'; message: string } | { status: 'ready'; page: ScratchTxPage; items: ScratchTxRow[] };

function Transactions({ me, campaign, picker, initial }: { me: ScratchMe; campaign: ScratchMeCampaign; picker: React.ReactNode; initial: ScratchTxFilters }) {
  const sales = me.kind === 'SALES';
  // Edit / Delete an unpaid redemption: the Gifsy admin ONLY (not head office, MIS or sales) — the server re-checks.
  const gifsyAdmin = me.role === 'GIFSY_ADMIN';
  const [managed, setManaged] = useState<ManageOutcome | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const managedRef = useRef<HTMLDivElement>(null);
  // After an Edit / Delete the outcome banner takes focus and is scrolled into view (also on a 360px phone).
  useEffect(() => {
    const el = managedRef.current;
    if (!managed || !el) return;
    el.focus();
    el.scrollIntoView?.({ block: 'nearest' });
  }, [managed]);
  // "Hide the tier from reps and outlets" (owner 2026-12-07): no Club filter / column for this caller.
  const tierHidden = me.tierHidden === true;
  // SALES never get the self-dealing filter (the API refuses it with a 403) — drop it from a deep link.
  // …nor the "link not delivered" filter (owner 2026-12-07: no delivery status for the sales team — the API refuses it).
  const [draft, setDraft] = useState<ScratchTxFilters>({ scope: sales ? 'team' : 'all', ...initial, ...(sales ? { flagged: '', delivery: '' } : {}) });
  const [filters, setFilters] = useState<ScratchTxFilters>(draft);
  const [list, setList] = useState<ListState>({ status: 'loading' });
  const [more, setMore] = useState<{ busy: boolean; error: string | null }>({ busy: false, error: null });
  const [exporting, setExporting] = useState<{ busy: boolean; error: string | null; done: string | null }>({ busy: false, error: null, done: null });

  // "Latest request wins" (audit): every list load and "Load more" goes through one guard, so a slow older reply
  // (an earlier Apply, or a Load more started before new filters) can never overwrite the newer list.
  const begin = useLatestRequest();
  const load = useCallback(async () => {
    const req = begin();
    setList({ status: 'loading' });
    setMore({ busy: false, error: null });
    const r = await scratchReportsApi.redemptions(campaign.id, filters);
    if (!req.isLatest()) return; // newer filters were applied — drop this older reply
    setList(r.ok ? { status: 'ready', page: r.data, items: r.data.items } : { status: 'error', message: r.message });
  }, [campaign.id, filters, begin]);
  useEffect(() => {
    void load();
  }, [load]);

  const loadMore = async () => {
    if (list.status !== 'ready' || !list.page.nextCursor) return;
    const req = begin();
    setMore({ busy: true, error: null });
    const r = await scratchReportsApi.redemptions(campaign.id, filters, list.page.nextCursor);
    if (!req.isLatest()) return; // the list was reloaded meanwhile — this page belongs to the old list
    if (!r.ok) return setMore({ busy: false, error: r.message });
    // Functional update + de-duplication: append to the list as it is NOW, a row is never shown twice.
    setList((s) => (s.status === 'ready' ? { status: 'ready', page: r.data, items: appendUnique(s.items, r.data.items, (i) => i.id) } : s));
    setMore({ busy: false, error: null });
  };

  const replaceRow = (row: ScratchTxRow) =>
    setList((s) => (s.status === 'ready' ? { ...s, items: s.items.map((i) => (i.id === row.id ? row : i)) } : s));

  /**
   * Re-read ONE redemption after a Gifsy edit / delete (or a stale / unknown outcome) without reloading the list: the
   * current filters + its ref as the search. Found → replaced in place; gone (deleted, or no longer matching the
   * filters) → removed. The rest of the list, its extra pages and the scroll position are kept. A failure is shown.
   */
  const refreshRow = useCallback(
    async (id: string, ref: string) => {
      const r = await scratchReportsApi.redemptions(campaign.id, { ...filters, q: ref });
      if (!r.ok) return setRefreshError(`The list could not be refreshed after the change: ${r.message} Reload the list to see the current state.`);
      setRefreshError(null);
      const fresh = r.data.items.find((i) => i.id === id);
      setList((s) => {
        if (s.status !== 'ready') return s; // a full reload is running — it brings the fresh row
        if (fresh) return { ...s, items: s.items.map((i) => (i.id === id ? fresh : i)) };
        if (!s.items.some((i) => i.id === id)) return s;
        return { ...s, items: s.items.filter((i) => i.id !== id), page: { ...s.page, total: Math.max(0, s.page.total - 1) } };
      });
    },
    [campaign.id, filters],
  );

  const doExport = async () => {
    setExporting({ busy: true, error: null, done: null });
    const r = await scratchReportsApi.exportRows(campaign.id, filters);
    if (!r.ok) return setExporting({ busy: false, error: r.message, done: null });
    const bytes = buildTransactionsWorkbook(r.data, campaign.measure);
    downloadBlob(new Blob([bytes as BlobPart], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), exportFileName(r.data.campaign.code));
    const cards = r.data.items.reduce((n, i) => n + i.cards.length, 0);
    setExporting({
      busy: false,
      error: null,
      done: `Downloaded ${r.data.total.toLocaleString('en-IN')} redemption${r.data.total === 1 ? '' : 's'} (${cards.toLocaleString('en-IN')} card row${cards === 1 ? '' : 's'}).`,
    });

  };

  const set = (patch: Partial<ScratchTxFilters>) => setDraft((d) => ({ ...d, ...patch }));
  const dateError = dateRangeError(draft.from, draft.to);
  const apply = (e?: React.FormEvent) => {
    e?.preventDefault();
    if (dateError) return; // shown inline next to the dates — never applied
    setFilters({ ...draft });
  };
  const clear = () => {
    const blank: ScratchTxFilters = { scope: sales ? 'team' : 'all' };
    setDraft(blank);
    setFilters(blank);
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <div>
          <h1 className="text-xl font-semibold text-gray-900">Transactions</h1>
          <p className="text-sm text-gray-500">
            {me.sales?.zonal ? 'Redemptions in your zone.' : sales ? 'Redemptions by you and your team.' : 'Every redemption of the brand.'}
            {me.seesAmounts ? '' : ' Amounts show only after the outlet scratches.'}
            {me.readOnly ? ' View only.' : ''}
          </p>
        </div>
        <div className="w-full min-w-0 sm:ml-auto sm:w-auto">{picker}</div>
      </div>
      {!campaign.live && <ClosedBanner reason={campaign.closedReason} what="New links can no longer be sent." />}

      <form onSubmit={apply} className="grid gap-3 rounded-xl border border-gray-200 bg-white p-3 sm:grid-cols-2 lg:grid-cols-4" aria-label="Filters">
        {sales && (
          <label className="flex flex-col text-xs text-gray-600">
            Whose
            <select aria-label="Whose" className="mt-1 rounded-lg border border-gray-300 px-2 py-2 text-sm" value={draft.scope} onChange={(e) => set({ scope: e.target.value as 'team' | 'mine' })}>
              <option value="team">Me and my team</option>
              <option value="mine">Only mine</option>
            </select>
          </label>
        )}
        <label className="flex flex-col text-xs text-gray-600">
          Outlet progress
          <select aria-label="Outlet progress" className="mt-1 rounded-lg border border-gray-300 px-2 py-2 text-sm" value={draft.progress ?? ''} onChange={(e) => set({ progress: e.target.value as ScratchProgress | '' })}>
            <option value="">Any</option>
            {SCRATCH_PROGRESS.map((p) => (
              <option key={p} value={p}>
                {progressLabel(p)}
              </option>
            ))}
          </select>
        </label>
        {!tierHidden && (
          <label className="flex flex-col text-xs text-gray-600">
            Club
            <select aria-label="Club" className="mt-1 rounded-lg border border-gray-300 px-2 py-2 text-sm" value={draft.clubId ?? ''} onChange={(e) => set({ clubId: e.target.value })}>
              <option value="">Any</option>
              {campaign.clubs.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="flex flex-col text-xs text-gray-600">
          Outlet list
          <select aria-label="Outlet list" className="mt-1 rounded-lg border border-gray-300 px-2 py-2 text-sm" value={draft.inList ?? ''} onChange={(e) => set({ inList: e.target.value as '' | 'true' | 'false' })}>
            <option value="">All outlets</option>
            <option value="false">Not in list only</option>
            <option value="true">In list only</option>
          </select>
        </label>
        <label className="flex flex-col text-xs text-gray-600">
          From
          <input
            type="date"
            aria-label="From"
            aria-invalid={dateError ? true : undefined}
            aria-describedby={dateError ? 'tx-date-error' : undefined}
            className={`mt-1 rounded-lg border px-2 py-2 text-sm ${dateError ? 'border-red-400' : 'border-gray-300'}`}
            value={draft.from ?? ''}
            onChange={(e) => set({ from: e.target.value })}
          />
        </label>
        <label className="flex flex-col text-xs text-gray-600">
          To
          <input
            type="date"
            aria-label="To"
            aria-invalid={dateError ? true : undefined}
            aria-describedby={dateError ? 'tx-date-error' : undefined}
            className={`mt-1 rounded-lg border px-2 py-2 text-sm ${dateError ? 'border-red-400' : 'border-gray-300'}`}
            value={draft.to ?? ''}
            onChange={(e) => set({ to: e.target.value })}
          />
        </label>
        {dateError && (
          <p id="tx-date-error" role="alert" className="text-xs text-red-700 sm:col-span-2 lg:col-span-4">
            {dateError} Filters not applied.
          </p>
        )}
        <label className="flex flex-col text-xs text-gray-600">
          Search
          <input
            type="search"
            aria-label="Search"
            placeholder="Outlet ID, name or ref"
            className="mt-1 rounded-lg border border-gray-300 px-2 py-2 text-sm"
            value={draft.q ?? ''}
            onChange={(e) => set({ q: e.target.value })}
          />
        </label>
        {/* Delivery status is for head office, Gifsy and MIS only (owner 2026-12-07) — the API refuses it to SALES. */}
        {!sales && (
          <label className="flex items-center gap-2 text-sm text-gray-700 self-end pb-2">
            <input type="checkbox" checked={draft.delivery === 'problem'} onChange={(e) => set({ delivery: e.target.checked ? 'problem' : '' })} />
            Link not delivered only
          </label>
        )}
        {!sales && (
          <label className="flex items-center gap-2 text-sm text-gray-700 self-end pb-2">
            <input type="checkbox" checked={draft.flagged === 'true'} onChange={(e) => set({ flagged: e.target.checked ? 'true' : '' })} />
            Flagged to check only
          </label>
        )}
        <div className="flex gap-2 sm:col-span-2 lg:col-span-4">
          <Button type="submit" size="sm">
            Apply filters
          </Button>
          <Button type="button" size="sm" variant="outline" onClick={clear}>
            Clear
          </Button>
          {me.canExport && (
            <Button type="button" size="sm" variant="outline" className="ml-auto" onClick={() => void doExport()} disabled={exporting.busy}>
              {exporting.busy ? <Loader2 className="w-4 h-4 animate-spin mr-1" aria-hidden="true" /> : <Download className="w-4 h-4 mr-1" aria-hidden="true" />}
              Download Excel
            </Button>
          )}
        </div>
      </form>
      {exporting.error && <ErrorBox message={`Excel download failed: ${exporting.error}`} />}
      {exporting.done && (
        <p role="status" className="text-sm text-emerald-700">
          {exporting.done}
          {!me.seesAmounts ? ' Amounts of unscratched cards are written as “Hidden until scratched”.' : ''}
        </p>
      )}

      {managed && (
        <div
          ref={managedRef}
          tabIndex={-1}
          role={managed.tone === 'warning' ? 'alert' : 'status'}
          data-testid="manage-outcome"
          data-tone={managed.tone}
          className={`flex scroll-mt-4 items-start gap-2 rounded-lg border px-3 py-2 text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${
            managed.tone === 'success'
              ? 'border-emerald-200 bg-emerald-50 text-emerald-900'
              : managed.tone === 'info'
                ? 'border-gray-300 bg-gray-50 text-gray-900'
                : 'border-amber-300 bg-amber-50 text-amber-900'
          }`}
        >
          <div className="flex-1 space-y-0.5">
            {managed.lines.map((l, i) => (
              <p key={i}>{l}</p>
            ))}
          </div>
          <Button type="button" size="sm" variant="ghost" className="min-h-11 sm:min-h-0" onClick={() => setManaged(null)}>
            Dismiss
          </Button>
        </div>
      )}
      {refreshError && <ErrorBox message={refreshError} onRetry={() => { setRefreshError(null); void load(); }} />}
      {list.status === 'loading' && <Loading label="Loading redemptions…" />}
      {list.status === 'error' && <ErrorBox message={list.message} onRetry={load} />}
      {list.status === 'ready' && (
        <>
          <p className="text-sm text-gray-600" role="status">
            {list.page.total.toLocaleString('en-IN')} redemption{list.page.total === 1 ? '' : 's'} · showing {list.items.length.toLocaleString('en-IN')}
          </p>
          {list.items.length === 0 ? (
            <Card>
              <CardContent className="py-6 text-sm text-gray-600">No redemptions match these filters.</CardContent>
            </Card>
          ) : (
            // Compact table (owner 2026-12-07: like the old app — one plain line per redemption; detail on demand).
            <div className="overflow-x-auto rounded-xl border border-gray-200 bg-white">
              <table className="w-full text-sm" aria-label="Redemptions" data-testid="tx-table">
                <thead className="hidden md:table-header-group">
                  <tr className="border-b border-gray-200 text-left text-xs font-medium text-gray-500">
                    <th scope="col" className="w-8 pl-2 py-2">
                      <span className="sr-only">Details</span>
                    </th>
                    <th scope="col" className="px-2 py-2">Date</th>
                    <th scope="col" className="px-2 py-2">Ref</th>
                    <th scope="col" className="px-2 py-2">Outlet</th>
                    <th scope="col" className="px-2 py-2">Rep</th>
                    {!tierHidden && (
                      <th scope="col" className="px-2 py-2">
                        Club
                      </th>
                    )}
                    <th scope="col" className="px-2 py-2 text-right">Cards</th>
                    <th scope="col" className="px-2 py-2 text-right">Amount</th>
                    <th scope="col" className="px-2 py-2">Status</th>
                    <th scope="col" className="md:hidden">
                      <span className="sr-only">Redemption</span>
                    </th>
                  </tr>
                </thead>
                {list.items.map((r) => (
                  <TxRow
                    key={r.id}
                    row={r}
                    campaignId={campaign.id}
                    measure={measureOf(list.page.measure ?? list.page.campaign?.measure ?? campaign.measure)}
                    onChanged={replaceRow}
                    showClub={!tierHidden}
                    onManaged={
                      gifsyAdmin
                        ? (o) => {
                            setManaged(o);
                            void refreshRow(r.id, r.ref);
                          }
                        : undefined
                    }
                    onStale={gifsyAdmin ? () => void refreshRow(r.id, r.ref) : undefined}
                  />
                ))}
              </table>
            </div>
          )}
          {more.error && <ErrorBox message={more.error} onRetry={() => void loadMore()} />}
          {list.page.nextCursor && (
            <Button variant="outline" size="sm" onClick={() => void loadMore()} disabled={more.busy}>
              {more.busy ? 'Loading…' : 'Load more'}
            </Button>
          )}
        </>
      )}
    </div>
  );
}

/** Columns of the compact table: expand + Date · Ref · Outlet · Rep · Club · Cards · Amount · Status, + the phone cell. */
const ALL_COLS = 10;
const TD = 'hidden md:table-cell px-2 py-2 align-middle';
/** Below md the detail block may be no wider than the viewport minus the page padding (px-4 / sm:px-6), the table border
 * and the detail cell's px-3 — a definite cap, so its contents wrap / scroll inside rather than stretching the table. */
const DETAIL_MAX_W = 'max-w-[calc(100vw-3.75rem)] sm:max-w-[calc(100vw-4.75rem)] md:max-w-none';

/** The single amber "check this" marker — reasons in the tooltip (full) and for screen readers (short). */
function CheckMarker({ row, testId }: { row: ScratchTxRow; testId?: string }) {
  const m = checkMarker(row);
  if (!m) return null;
  return (
    <span className="whitespace-nowrap text-xs font-medium text-amber-700" title={m.reasons.join('\n')} data-testid={testId}>
      <span aria-hidden="true">⚠ </span>
      {m.label}
      <span className="sr-only">: {m.short.join('; ')}</span>
    </span>
  );
}

/** Red delivery note — only when a message went wrong; the per-channel reasons are the tooltip. */
function DeliveryAlert({ row, testId }: { row: ScratchTxRow; testId?: string }) {
  const a = deliveryAlert(row);
  if (!a) return null;
  return (
    <span className="whitespace-nowrap text-xs text-red-700" title={a.details.join('\n')} data-testid={testId}>
      {a.label}
    </span>
  );
}

function TxRow({
  row,
  campaignId,
  measure = 'CASES',
  onChanged,
  showClub = true,
  onManaged,
  onStale,
}: {
  row: ScratchTxRow;
  campaignId: string;
  /** What the campaign measures outlets by (owner 2026-12-17) — CASES unless the server says otherwise. */
  measure?: ScratchMeasure;
  onChanged: (r: ScratchTxRow) => void;
  showClub?: boolean;
  /** Set for the Gifsy admin only: shows Edit / Delete on the redemption. */
  onManaged?: (o: ManageOutcome) => void;
  /** Gifsy admin only: re-read this row (it may be stale). */
  onStale?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [confirm, setConfirm] = useState<null | { kind: 'resend'; choice: ResendChoice } | { kind: 'link' }>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ResendResult | null>(null);
  const [link, setLink] = useState<{ link: string; warning: string } | null>(null);
  const [copied, setCopied] = useState<{ ok: boolean; text: string } | null>(null);
  const toggle = () => setOpen((o) => !o);
  const detailId = `tx-detail-${row.id}`;
  const outlet = row.outletName || row.outletCode || 'New outlet';
  // "A1 – Ravi Kirana", or for a rep-added outlet with no ID yet "Ravi Kirana (new outlet, no ID yet)".
  const outletCell = row.outletCode ? `${row.outletCode} – ${outlet}` : outletListLabel(row.outletName, null);
  const status = rowStatus(row);
  const amount = totalLabel(row);
  const amountMasked = row.totalAmountPaise == null;
  const cardsText = `${row.cardCount.toLocaleString('en-IN')} card${row.cardCount === 1 ? '' : 's'}`;
  const rep = `${row.redeemedBy.name}${row.redeemedBy.removed ? ' (removed)' : ''}`;
  // Any card in a payment file (exported, paid, or failed after export) locks Edit / Delete. No cards on the row → keep
  // the buttons (the server still refuses a locked one, and the dialog names the file).
  const paymentLocked = (row.cards ?? []).some((c) => (c.payoutStatus ?? 'NONE') !== 'NONE');

  const resend = async (choice: ResendChoice) => {
    setBusy(true);
    const r = await scratchReportsApi.resend(row.id, channelsOf(choice));
    setBusy(false);
    setConfirm(null);
    if (!r.ok) return setResult({ tone: 'error', lines: [r.message] });
    setLink(null); // a fresh link went by WhatsApp/SMS — the row describes it again
    setCopied(null);
    setResult(resendResultLines(r.data, choice));
    const at = new Date().toISOString();
    // SALES: no delivery status at all (owner 2026-12-07) — the row stays delivery-free.
    if (r.data.deliveryHidden) return onChanged({ ...row, linkSendCount: row.linkSendCount + 1, linkIssuedAt: at });
    // HO / Gifsy: the new link's real per-channel outcome on the row (no reload — the result banner stays visible). Only
    // the channel(s) just used carry the CURRENT link; the other channel's old message is dead, so it is not shown.
    const delivery = r.data.messages.map((m) => ({ channel: m.channel, status: m.status, error: m.error, at, neverSent: false, problem: !ACCEPTED_STATUSES.includes(m.status) && m.status !== 'QUEUED' }));
    onChanged({ ...row, linkSendCount: row.linkSendCount + 1, linkIssuedAt: at, delivery, deliveryProblem: delivery.some((d) => d.problem) });
  };
  const rotate = async () => {
    setBusy(true);
    const r = await scratchReportsApi.rotateLink(campaignId, row.id);
    setBusy(false);
    setConfirm(null);
    if (!r.ok) return setResult({ tone: 'error', lines: [r.message] });
    setLink(r.data);
    setCopied(null);
    setResult(null);
    onChanged({ ...row, linkSendCount: row.linkSendCount + 1, linkIssuedAt: new Date().toISOString() });
  };

  const copyLink = async () => {
    if (!link) return;
    try {
      if (!navigator.clipboard?.writeText) throw new Error('no clipboard');
      await navigator.clipboard.writeText(link.link);
      setCopied({ ok: true, text: 'Copied' });
    } catch {
      setCopied({ ok: false, text: 'Could not copy — press and hold the link above to select and copy it.' });
    }
  };

  return (
    <tbody className="border-b border-gray-100 last:border-0" data-testid={`tx-${row.ref}`}>
      <tr className={`cursor-pointer hover:bg-gray-50 ${open ? 'bg-gray-50' : ''}`} onClick={toggle} data-testid={`tx-summary-${row.ref}`}>
        <td className="w-8 pl-2 pr-0 py-2 align-top md:align-middle">
          <button
            type="button"
            className="rounded p-1 text-gray-400 hover:text-gray-700 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1"
            aria-expanded={open}
            aria-controls={open ? detailId : undefined}
            aria-label={`Details of ${row.ref} — ${outlet}`}
            onClick={(e) => {
              e.stopPropagation();
              toggle();
            }}
          >
            {open ? <ChevronDown className="w-4 h-4" aria-hidden="true" /> : <ChevronRight className="w-4 h-4" aria-hidden="true" />}
          </button>
        </td>
        <td className={`${TD} whitespace-nowrap text-gray-600`}>{istDateTime(row.createdAt)}</td>
        <td className={`${TD} whitespace-nowrap font-mono text-xs text-gray-600`}>{row.ref}</td>
        <td className={`${TD} max-w-[18rem]`} data-testid={`tx-outlet-${row.ref}`}>
          <span className="block break-words text-gray-900" title={outletCell}>
            {outletCell}
          </span>
          <CheckMarker row={row} testId={`tx-check-${row.ref}`} />
        </td>
        <td className={`${TD} whitespace-nowrap text-gray-600`} data-testid={`tx-rep-${row.ref}`}>
          {rep}
        </td>
        {showClub && <td className={`${TD} whitespace-nowrap text-gray-600`}>{row.club?.name ?? ''}</td>}
        <td className={`${TD} text-right tabular-nums text-gray-600`}>{row.cardCount.toLocaleString('en-IN')}</td>
        <td className={`${TD} text-right tabular-nums ${amountMasked ? 'text-gray-500 italic' : 'text-gray-900'}`} data-testid={`tx-amount-${row.ref}`}>
          {amount}
        </td>
        <td className={`${TD} whitespace-nowrap`} data-testid={`tx-status-${row.ref}`}>
          <span className="block text-gray-600">{status}</span>
          {!link && <DeliveryAlert row={row} testId={`tx-alert-${row.ref}`} />}
        </td>
        {/* Phone (< md): two compact lines in one cell. */}
        <td className="md:hidden py-2 pr-3 pl-1 align-top" data-testid={`tx-phone-${row.ref}`}>
          {/* The outlet name WRAPS (never "Phone De…") and a long status wraps in its own half (UAT 2026-12-10). */}
          <div className="flex items-start justify-between gap-2">
            <span className="min-w-0 flex-1 break-words font-medium text-gray-900" data-testid={`tx-phone-outlet-${row.ref}`}>{outlet}</span>
            <span className="min-w-0 max-w-[50%] break-words text-right text-xs">
              <span className={amountMasked ? 'text-gray-500 italic' : 'text-gray-900'}>{amount}</span>
              <span className="text-gray-500"> · {status}</span>
            </span>
          </div>
          <div className="mt-0.5 flex flex-wrap items-baseline gap-x-2 text-xs text-gray-500">
            <span>
              {[istDateTime(row.createdAt), row.ref, row.club?.name, cardsText].filter(Boolean).join(' · ')}
            </span>
            <CheckMarker row={row} />
            {!link && <DeliveryAlert row={row} />}
          </div>
        </td>
      </tr>
      {result && (
        <tr>
          <td colSpan={ALL_COLS} className="px-3 pb-2">
            <div
              role={result.tone === 'success' ? 'status' : 'alert'}
              className={`rounded-lg border px-3 py-2 text-sm ${result.tone === 'success' ? 'border-emerald-200 bg-emerald-50 text-emerald-900' : result.tone === 'warning' ? 'border-amber-200 bg-amber-50 text-amber-900' : 'border-red-200 bg-red-50 text-red-900'}`}
            >
              {result.lines.map((l) => (
                <p key={l}>{l}</p>
              ))}
            </div>
          </td>
        </tr>
      )}
      {open && (
        <tr id={detailId} data-testid={`tx-detail-${row.ref}`}>
          <td colSpan={ALL_COLS} className="border-t border-gray-100 bg-gray-50/50 px-3 py-3">
            {/* Phone: the detail is capped at the screen width (page padding + this cell's), so the wide card table
                scrolls inside it instead of widening the whole list and pushing the status / Resend off-screen. */}
            <div className={`space-y-3 ${DETAIL_MAX_W}`} data-testid={`tx-detail-body-${row.ref}`}>
              {row.flags && row.flags.length > 0 && (
                // Same honesty as the dashboard (screen pass 2026-12-04): "self-dealing" + red only when a staff-phone /
                // staff-UPI / shared-UPI-name rule matched; "rep has many not-in-list outlets" alone is amber "to check".
                <div
                  className={
                    row.flags.some((f) => isSelfDealingCode(f.code))
                      ? 'rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-900'
                      : 'rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900'
                  }
                >
                  <p className="font-medium">
                    {row.flags.some((f) => isSelfDealingCode(f.code))
                      ? 'Possible self-dealing — check this redemption before approving it.'
                      : 'Check this redemption before approving it — no staff phone or UPI matched, but it fits a pattern worth checking.'}
                  </p>
                  <ul className="mt-1 ml-4 list-disc space-y-0.5 text-xs" aria-label="Why this redemption is flagged">
                    {row.flags.map((f) => (
                      <li key={f.code}>
                        <span className="font-semibold">{riskFlagLabel(f.code)}:</span> {f.message}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {!row.inList && <p className="text-sm text-amber-800">Not in list — this outlet is not in the uploaded outlet list.</p>}
              {/* Wide card table scrolls sideways on a phone instead of squashing (UI/UX audit). */}
              <div className="-mx-3 overflow-x-auto px-3" data-testid={`cards-scroll-${row.ref}`}>
                <table className="w-full min-w-[34rem] text-sm" aria-label={`Cards of ${row.ref}`}>
                  <thead>
                    <tr className="text-left text-xs uppercase text-gray-500 border-b">
                      <th scope="col" className="py-1 pr-2">#</th>
                      <th scope="col" className="py-1 px-2">Card</th>
                      <th scope="col" className="py-1 px-2">Amount</th>
                      <th scope="col" className="py-1 px-2">Scratched</th>
                      <th scope="col" className="py-1 px-2">Approval</th>
                      <th scope="col" className="py-1 pl-2">Payout</th>
                    </tr>
                  </thead>
                  <tbody>
                    {row.cards.map((c) => (
                      <tr key={c.id} className="border-b last:border-0">
                        <td className="py-1 pr-2">{c.slot ?? ''}</td>
                        <td className="py-1 px-2 font-mono text-xs">{c.cardNumber}</td>
                        <td className={`py-1 px-2 ${c.amountHidden ? 'text-gray-400 italic' : ''}`}>{amountLabel(c)}</td>
                        <td className="py-1 px-2">{c.revealedAt ? istDateTime(c.revealedAt) : 'Not yet'}</td>
                        <td className="py-1 px-2">{c.approvalStatus ? approvalLabel(c.approvalStatus) : ''}</td>
                        <td className="py-1 pl-2">{payoutLabel(c.payoutStatus)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="text-xs text-gray-600 space-y-1">
                <p>
                  Outlet mobile {row.outletMobile} · {measureNoun(measure)} {formatMeasure(row.casesBefore, measure)} → {formatMeasure(row.casesAfter, measure)} · zone {zoneLabel(row.zoneKey, row.zoneLabel)} · UPI {row.upiCaptured ? 'given' : 'not given yet'} · link sent{' '}
                  {row.linkSendCount} time{row.linkSendCount === 1 ? '' : 's'} (latest {istDateTime(row.linkIssuedAt)})
                </p>
                {/* "Outlet beats + ISR mapping" ON only (owner 2026-12-08): the server sends these two fields only then. */}
                {row.mappedIsr !== undefined && (
                  <p data-testid={`mapping-${row.ref}`}>
                    Beat {row.beatName || '—'} · Mapped ISR {row.mappedIsr}
                  </p>
                )}
                {link ? (
                  // The rotated link was handed to Gifsy, not messaged — the old link's delivery lines would be untrue.
                  <p className="text-amber-800" data-testid={`manual-link-${row.ref}`}>
                    New link handed over manually — not sent by WhatsApp/SMS. The current link was given by hand (Get link).
                  </p>
                ) : row.delivery === null ? null : row.delivery.length === 0 && row.linkHandedOver ? (
                  <p className="text-gray-700" data-testid={`handed-over-${row.ref}`}>
                    {HANDED_OVER_TEXT}
                  </p>
                ) : row.delivery.length === 0 ? (
                  <p className="text-red-700">No link message was recorded for this redemption.</p>
                ) : (
                  <ul aria-label="Link delivery by channel" className="space-y-0.5">
                    {(['WHATSAPP', 'SMS'] as const).map((ch) => {
                      const d = row.delivery?.find((x) => x.channel === ch);
                      return (
                        <li key={ch} className={d?.problem ? 'text-red-700' : ''}>
                          {channelName(ch)}: {d ? deliveryCell(d) : 'no message with the current link'}
                        </li>
                      );
                    })}
                  </ul>
                )}
                <p>
                  Redeemed by {row.redeemedBy.name} ({row.redeemedBy.employeeCode}
                  {row.redeemedBy.levelCode ? ` · ${row.redeemedBy.levelCode}` : ''}){row.redeemedBy.removed ? ' — removed from the team since' : ''}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {row.canResend && <ResendButtons onPick={(choice) => setConfirm({ kind: 'resend', choice })} disabled={busy} testId={`resend-${row.ref}`} />}
                {row.canRotateLink && (
                  <Button size="sm" variant="outline" className="min-h-11 sm:min-h-0" onClick={() => setConfirm({ kind: 'link' })} disabled={busy}>
                    Get link (Gifsy)
                  </Button>
                )}
                {onManaged &&
                  (paymentLocked ? (
                    <p className="text-xs font-medium text-amber-800" data-testid={`manage-locked-${row.ref}`}>
                      Locked — in a payment file
                    </p>
                  ) : (
                    <ManageRedemptionActions campaignId={campaignId} redemptionId={row.id} refLabel={row.ref} onDone={onManaged} onStale={onStale ?? (() => undefined)} />
                  ))}
                {!row.canResend && row.resendBlockedReason && <p className="text-xs text-gray-500">{row.resendBlockedReason}</p>}
              </div>
              {link && (
                <div role="alert" className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
                  <p className="font-medium">{link.warning}</p>
                  <p className="font-mono text-xs break-all mt-1" data-testid="rotated-link">
                    {link.link}
                  </p>
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <Button type="button" size="sm" variant="outline" className="min-h-11 sm:min-h-0" onClick={() => void copyLink()}>
                      Copy link
                    </Button>
                    <span aria-live="polite" role="status" className={`text-xs ${copied?.ok === false ? 'text-red-700' : 'text-emerald-700'}`}>
                      {copied?.text ?? ''}
                    </span>
                  </div>
                </div>
              )}
              {/* Portalled dialog — renders outside the table. */}
              <Modal
                open={confirm !== null}
                onOpenChange={(o) => !busy && !o && setConfirm(null)}
                title={confirm?.kind === 'link' ? 'Get a new link?' : confirm ? resendConfirmTitle(confirm.choice) : ''}
                description={
                  confirm?.kind === 'link'
                    ? `For ${outletListLabel(row.outletName, row.outletCode, `ref ${row.ref}`)}. The outlet's current link stops working. The new link is shown to you once — you pass it on yourself.`
                    : confirm
                      ? resendConfirmText({ outlet: row.outletName, outletCode: row.outletCode, ref: row.ref, mobile: row.outletMobile, choice: confirm.choice })
                      : undefined
                }
              >
                <div className="flex justify-end gap-2">
                  <Button variant="outline" size="sm" onClick={() => setConfirm(null)} disabled={busy}>
                    Cancel
                  </Button>
                  <Button size="sm" onClick={() => void (confirm?.kind === 'link' ? rotate() : confirm ? resend(confirm.choice) : undefined)} disabled={busy}>
                    {busy ? 'Working…' : confirm?.kind === 'link' ? 'Get new link' : 'Send new link'}
                  </Button>
                </div>
              </Modal>
            </div>
          </td>
        </tr>
      )}
    </tbody>
  );
}
