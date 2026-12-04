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
 * (shown once, M6). MIS is read-only — no action buttons. Every outcome is shown, failures by channel with the reason.
 * Excel: HO / Gifsy / MIS, and SALES only at the ZNM / NSM levels (OQ-19) — masked exactly like the screen; built in
 * the browser with the formula-safe helpers (lib/xlsx-safe).
 * Self-dealing flags (security audit 2026-11-30): HO / Gifsy / MIS see each row's flags as plain-language badges (the
 * server's reason as the tooltip, and spelled out when the row is opened), a "Possible self-dealing only" filter
 * (`flagged=true`, deep link `?flagged=true` from the dashboard) and the flags column in the Excel file. SALES get
 * `flags: null` from the server and are never offered the filter (the API answers 403 to it) — a `?flagged=true`
 * link opened by a sales user is ignored.
 */

import React, { Suspense, useCallback, useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { ChevronDown, ChevronRight, Download, Loader2, RefreshCw } from 'lucide-react';
import { Card, CardContent } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { downloadBlob } from '@/lib/download';
import type { ScratchMe, ScratchMeCampaign } from '@/lib/scratch/me';
import {
  amountLabel,
  approvalLabel,
  buildTransactionsWorkbook,
  deliveryCell,
  deliveryLabel,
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
} from '@/lib/scratch/reports';
import { ACCEPTED_STATUSES, deliveryTone, UNTRACKED_NOTE, untrackedOnly } from '@/lib/scratch/redeem';
import { appendUnique, useLatestRequest } from '@/lib/scratch/paging';
import { ClosedBanner, ErrorBox, Loading, WithScratchCampaign } from '../_components/scratch-shared';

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
  // SALES never get the self-dealing filter (the API refuses it with a 403) — drop it from a deep link.
  const [draft, setDraft] = useState<ScratchTxFilters>({ scope: sales ? 'team' : 'all', ...initial, ...(sales ? { flagged: '' } : {}) });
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

  const doExport = async () => {
    setExporting({ busy: true, error: null, done: null });
    const r = await scratchReportsApi.exportRows(campaign.id, filters);
    if (!r.ok) return setExporting({ busy: false, error: r.message, done: null });
    const bytes = buildTransactionsWorkbook(r.data);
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
            {sales ? 'Redemptions by you and your team.' : 'Every redemption of the brand.'}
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
        <label className="flex items-center gap-2 text-sm text-gray-700 self-end pb-2">
          <input type="checkbox" checked={draft.delivery === 'problem'} onChange={(e) => set({ delivery: e.target.checked ? 'problem' : '' })} />
          Link not delivered only
        </label>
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
            <ul className="space-y-2" aria-label="Redemptions">
              {list.items.map((r) => (
                <TxRow key={r.id} row={r} campaignId={campaign.id} onChanged={replaceRow} />
              ))}
            </ul>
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

const deliveryVariant = deliveryTone;

function TxRow({ row, campaignId, onChanged }: { row: ScratchTxRow; campaignId: string; onChanged: (r: ScratchTxRow) => void }) {
  const [open, setOpen] = useState(false);
  const [confirm, setConfirm] = useState<null | 'resend' | 'link'>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ tone: 'success' | 'warning' | 'error'; lines: string[] } | null>(null);
  const [link, setLink] = useState<{ link: string; warning: string } | null>(null);
  const [copied, setCopied] = useState<{ ok: boolean; text: string } | null>(null);
  const wa = row.delivery.find((d) => d.channel === 'WHATSAPP');
  const sms = row.delivery.find((d) => d.channel === 'SMS');

  const resend = async () => {
    setBusy(true);
    const r = await scratchReportsApi.resend(row.id);
    setBusy(false);
    setConfirm(null);
    if (!r.ok) return setResult({ tone: 'error', lines: [r.message] });
    setLink(null); // a fresh link went by WhatsApp/SMS — the row's badges describe it again
    setCopied(null);
    const fails = r.data.failures.map((f) => `${f.channel === 'WHATSAPP' ? 'WhatsApp' : 'SMS'}: ${deliveryCell(f)}`);
    setResult(
      r.data.allSent
        ? {
            tone: 'success',
            lines: [
              untrackedOnly(r.data.messages.map((m) => m.status))
                ? `A new link was sent on every channel. ${UNTRACKED_NOTE} The old link no longer works.`
                : 'A new link was sent on every channel — delivery is confirmed when the delivery report arrives. The old link no longer works.',
              ...r.data.messages.map((m) => `${m.channel === 'WHATSAPP' ? 'WhatsApp' : 'SMS'}: ${deliveryCell(m)}`),
            ],
          }
        : r.data.anySent
          ? { tone: 'warning', lines: ['The new link went out on some channels only. The old link no longer works.', ...fails] }
          : { tone: 'error', lines: ['The new link did NOT reach the outlet. The old link no longer works — try again.', ...fails] },
    );
    // Show the new link's real per-channel outcome on the row (no reload — the result banner above stays visible).
    const at = new Date().toISOString();
    onChanged({
      ...row,
      linkSendCount: row.linkSendCount + 1,
      linkIssuedAt: at,
      delivery: r.data.messages.map((m) => ({ channel: m.channel, status: m.status, error: m.error, at, neverSent: false, problem: !ACCEPTED_STATUSES.includes(m.status) && m.status !== 'QUEUED' })),
      deliveryProblem: r.data.messages.some((m) => !ACCEPTED_STATUSES.includes(m.status) && m.status !== 'QUEUED'),
    });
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
    <li className="rounded-xl border border-gray-200 bg-white" data-testid={`tx-${row.ref}`}>
      <button
        type="button"
        className="w-full text-left px-3 py-3 flex flex-wrap items-center gap-x-3 gap-y-1"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        {open ? <ChevronDown className="w-4 h-4 text-gray-400" aria-hidden="true" /> : <ChevronRight className="w-4 h-4 text-gray-400" aria-hidden="true" />}
        <span className="font-medium text-gray-900">{row.outletName || row.outletCode}</span>
        <span className="text-xs text-gray-500">
          {row.outletCode} · {row.ref} · {istDateTime(row.createdAt)}
        </span>
        {!row.inList && <Badge variant="warning">Not in list</Badge>}
        {row.flags?.map((f) => (
          <Badge key={f.code} variant="danger" title={f.message}>
            {riskFlagLabel(f.code)}
          </Badge>
        ))}
        <span className="text-xs text-gray-600">
          {row.club.name} · {row.cardCount.toLocaleString('en-IN')} card{row.cardCount === 1 ? '' : 's'} · {totalLabel(row)}
        </span>
        <Badge variant={row.outletProgress === 'SCRATCHED' ? 'success' : 'info'}>{progressLabel(row.outletProgress)}</Badge>
        {link ? (
          // The rotated link was handed to Gifsy, not messaged — the old link's delivery badges would be untrue.
          <Badge variant="warning" data-testid={`manual-link-${row.ref}`}>
            New link handed over manually — not sent by WhatsApp/SMS
          </Badge>
        ) : (
          <>
            <Badge variant={deliveryVariant(wa?.status)}>WhatsApp: {deliveryLabel(wa)}</Badge>
            <Badge variant={deliveryVariant(sms?.status)}>SMS: {deliveryLabel(sms)}</Badge>
          </>
        )}
        <span className="text-xs text-gray-500 ml-auto">
          by {row.redeemedBy.name}
          {row.redeemedBy.removed ? ' (removed)' : ''}
        </span>
      </button>
      {result && (
        <div
          role={result.tone === 'success' ? 'status' : 'alert'}
          className={`mx-3 mb-2 rounded-lg border px-3 py-2 text-sm ${result.tone === 'success' ? 'border-emerald-200 bg-emerald-50 text-emerald-900' : result.tone === 'warning' ? 'border-amber-200 bg-amber-50 text-amber-900' : 'border-red-200 bg-red-50 text-red-900'}`}
        >
          {result.lines.map((l) => (
            <p key={l}>{l}</p>
          ))}
        </div>
      )}
      {open && (
        <div className="border-t border-gray-100 px-3 py-3 space-y-3">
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
          {/* Wide card table scrolls sideways on a phone instead of squashing (UI/UX audit). */}
          <div className="-mx-3 overflow-x-auto px-3" data-testid={`cards-scroll-${row.ref}`}>
          <table className="w-full min-w-[34rem] text-sm" aria-label={`Cards of ${row.ref}`}>
            <thead>
              <tr className="text-left text-xs uppercase text-gray-500 border-b">
                <th className="py-1 pr-2">#</th>
                <th className="py-1 px-2">Card</th>
                <th className="py-1 px-2">Amount</th>
                <th className="py-1 px-2">Scratched</th>
                <th className="py-1 px-2">Approval</th>
                <th className="py-1 pl-2">Payout</th>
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
              Outlet mobile {row.outletMobile} · cases {row.casesBefore} → {row.casesAfter} · zone {zoneLabel(row.zoneKey, row.zoneLabel)} · UPI {row.upiCaptured ? 'given' : 'not given yet'} · link sent{' '}
              {row.linkSendCount} time{row.linkSendCount === 1 ? '' : 's'} (latest {istDateTime(row.linkIssuedAt)})
            </p>
            {link && <p className="text-amber-800">The current link was handed over manually (Get link) — it was not sent by WhatsApp or SMS.</p>}
            {!link && row.delivery.length === 0 && <p className="text-red-700">No link message was recorded for this redemption.</p>}
            {!link && row.delivery
              .filter((d) => d.problem)
              .map((d) => (
                <p key={d.channel} className="text-red-700">
                  {d.channel === 'WHATSAPP' ? 'WhatsApp' : 'SMS'}: {deliveryLabel(d)}
                  {d.error ? ` — ${d.error}` : ''}
                </p>
              ))}
            <p>
              Redeemed by {row.redeemedBy.name} ({row.redeemedBy.employeeCode}
              {row.redeemedBy.levelCode ? ` · ${row.redeemedBy.levelCode}` : ''}){row.redeemedBy.removed ? ' — removed from the team since' : ''}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            {row.canResend && (
              <Button size="sm" className="min-h-11 sm:min-h-0" onClick={() => setConfirm('resend')} disabled={busy}>
                <RefreshCw className="w-4 h-4 mr-1" aria-hidden="true" />
                Send a new link
              </Button>
            )}
            {row.canRotateLink && (
              <Button size="sm" variant="outline" className="min-h-11 sm:min-h-0" onClick={() => setConfirm('link')} disabled={busy}>
                Get link (Gifsy)
              </Button>
            )}
            {!row.canResend && row.resendBlockedReason && <p className="text-xs text-gray-500 self-center">{row.resendBlockedReason}</p>}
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
        </div>
      )}
      <Modal
        open={confirm !== null}
        onOpenChange={(o) => !busy && !o && setConfirm(null)}
        title={confirm === 'link' ? 'Get a new link?' : 'Send a new link?'}
        description={
          confirm === 'link'
            ? `For ${row.outletName || row.outletCode} (${row.outletCode}, ref ${row.ref}). The outlet's current link stops working. The new link is shown to you once — you pass it on yourself.`
            : `To ${row.outletName || row.outletCode} (${row.outletCode}, ref ${row.ref}) on ${row.outletMobile}. The outlet's current link stops working and a new one goes by WhatsApp and SMS.`
        }
      >
        <div className="flex justify-end gap-2">
          <Button variant="outline" size="sm" onClick={() => setConfirm(null)} disabled={busy}>
            Cancel
          </Button>
          <Button size="sm" onClick={() => void (confirm === 'link' ? rotate() : resend())} disabled={busy}>
            {busy ? 'Working…' : confirm === 'link' ? 'Get new link' : 'Send new link'}
          </Button>
        </div>
      </Modal>
    </li>
  );
}
