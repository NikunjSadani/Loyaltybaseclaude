'use client';

/**
 * /scratch/unclaimed — Phase 1b B4: links the outlet has not finished with (link sent / opened / UPI given), with the
 * latest link's delivery per channel incl. "never sent", "not delivered" and "no report after 24 h"
 * (SCRATCH-CARD-MODULE-DESIGN.md §1 Phase 1b, §5.2 *1b*, §10A).
 *
 * Scope (server): SALES = themselves + everyone below them (removed reps included; "Only mine" narrows);
 * HO / Gifsy / MIS = the whole brand. Amounts are never shown here.
 * Delivery per channel + the "Link not delivered only" filter: head office, Gifsy and MIS only (owner 2026-12-07 — SALES
 * get `delivery: null`). "Not delivered" = the current link reached the outlet on NO channel (a channel skipped by a
 * single-channel resend is not a problem).
 * Per row: "Send a new link" on WhatsApp / SMS / both (owner 2026-12-07) — the outlet's CURRENT link stops working on
 * every channel, said in the confirm box before sending. MIS is view only: the server marks every row not resendable and the button is never shown.
 * Excel: ZNM / NSM (team), HO, Gifsy, MIS — built on the server; errors shown loudly.
 */

import React, { useCallback, useEffect, useState } from 'react';
import { Download, Loader2 } from 'lucide-react';
import { Card, CardContent } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import type { ScratchMe, ScratchMeCampaign } from '@/lib/scratch/me';
import { deliveryLabel, istDateTime, progressLabel, scratchReportsApi, type ScratchTxFilters, zoneLabel } from '@/lib/scratch/reports';
import {
  downloadServerXlsx,
  managersLabel,
  scratchHistoryApi,
  UNCLAIMED_PROGRESS,
  unclaimedXlsxUrl,
  waitingLabel,
  type ScratchUnclaimedPage,
  type ScratchUnclaimedRow,
  type UnclaimedProgress,
} from '@/lib/scratch/history';
import { ACCEPTED_STATUSES, deliveryTone } from '@/lib/scratch/redeem';
import { appendUnique, useLatestRequest } from '@/lib/scratch/paging';
import { ClosedBanner, ErrorBox, Loading, WithScratchCampaign } from '../_components/scratch-shared';
import { channelsOf, ResendButtons, resendConfirmText, resendConfirmTitle, resendResultLines, type ResendChoice, type ResendResult } from '../_components/resend-choice';
import { outletIdLabel } from '@/lib/scratch/outlet-id';

/** From after To (ISO yyyy-mm-dd compares as text) — the filter is refused with an inline error, never sent. */
function dateRangeError(from?: string, to?: string): string | null {
  return from && to && from > to ? '“Redeemed from” is after “Redeemed to” — pick a From date on or before the To date.' : null;
}

export default function ScratchUnclaimedPage() {
  return (
    <WithScratchCampaign>{(me, campaign, picker) => <Unclaimed key={campaign.id} me={me} campaign={campaign} picker={picker} />}</WithScratchCampaign>
  );
}

type ListState = { status: 'loading' } | { status: 'error'; message: string } | { status: 'ready'; page: ScratchUnclaimedPage; items: ScratchUnclaimedRow[] };

function Unclaimed({ me, campaign, picker }: { me: ScratchMe; campaign: ScratchMeCampaign; picker: React.ReactNode }) {
  const sales = me.kind === 'SALES';
  const [draft, setDraft] = useState<ScratchTxFilters>({ scope: sales ? 'team' : 'all' });
  // The "link not delivered" filter is head office / Gifsy / MIS only (owner 2026-12-07 — the API refuses it to SALES).
  const [filters, setFilters] = useState<ScratchTxFilters>(draft);
  const [list, setList] = useState<ListState>({ status: 'loading' });
  const [more, setMore] = useState<{ busy: boolean; error: string | null }>({ busy: false, error: null });
  const [exporting, setExporting] = useState<{ busy: boolean; error: string | null; done: string | null }>({ busy: false, error: null, done: null });

  const begin = useLatestRequest();

  const load = useCallback(async () => {
    const req = begin();
    setList({ status: 'loading' });
    setMore({ busy: false, error: null });
    const r = await scratchHistoryApi.unclaimed(campaign.id, filters, null, req.signal);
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
    const r = await scratchHistoryApi.unclaimed(campaign.id, filters, list.page.nextCursor, req.signal);
    if (!req.isLatest()) return;
    if (!r.ok) return setMore({ busy: false, error: r.message });
    // Rows are ordered by redemption time (never by the last resend), and a row is never shown twice.
    setList((s) => (s.status === 'ready' ? { status: 'ready', page: r.data, items: appendUnique(s.items, r.data.items, (i) => i.id) } : s));
    setMore({ busy: false, error: null });
  };

  const replaceRow = (row: ScratchUnclaimedRow) =>
    setList((s) => (s.status === 'ready' ? { ...s, items: s.items.map((i) => (i.id === row.id ? row : i)) } : s));

  const doExport = async () => {
    setExporting({ busy: true, error: null, done: null });
    const r = await downloadServerXlsx(unclaimedXlsxUrl(campaign.id, filters), `scratch-unclaimed-${campaign.code}.xlsx`);
    setExporting(r.ok ? { busy: false, error: null, done: `Saved ${r.filename}.` } : { busy: false, error: r.message, done: null });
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
          <h1 className="text-xl font-semibold text-gray-900">Unclaimed links</h1>
          <p className="text-sm text-gray-500">
            Outlets that have not scratched yet — the link was sent, opened, or the UPI was given.
            {me.sales?.zonal ? ' Your zone.' : sales ? ' You and your team.' : ' The whole brand.'}
            {/* MIS and the zonal admin (ZTMSE) see the links but never send them (the server refuses too). */}
            {me.readOnly || me.sales?.zonal ? ' View only — you cannot send links.' : ''}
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
          Where the outlet stopped
          <select
            aria-label="Where the outlet stopped"
            className="mt-1 rounded-lg border border-gray-300 px-2 py-2 text-sm"
            value={draft.progress ?? ''}
            onChange={(e) => set({ progress: e.target.value as UnclaimedProgress | '' })}
          >
            <option value="">Any (not scratched yet)</option>
            {UNCLAIMED_PROGRESS.map((p) => (
              <option key={p} value={p}>
                {progressLabel(p)}
              </option>
            ))}
          </select>
        </label>
        {/* "Hide the tier from reps and outlets" (owner 2026-12-07): no Club filter for a tier-hidden rep. */}
        {me.tierHidden !== true && (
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
          Redeemed from
          <input
            type="date"
            aria-label="From"
            aria-invalid={dateError ? true : undefined}
            aria-describedby={dateError ? 'unclaimed-date-error' : undefined}
            className={`mt-1 rounded-lg border px-2 py-2 text-sm ${dateError ? 'border-red-400' : 'border-gray-300'}`}
            value={draft.from ?? ''}
            onChange={(e) => set({ from: e.target.value })}
          />
        </label>
        <label className="flex flex-col text-xs text-gray-600">
          Redeemed to
          <input
            type="date"
            aria-label="To"
            aria-invalid={dateError ? true : undefined}
            aria-describedby={dateError ? 'unclaimed-date-error' : undefined}
            className={`mt-1 rounded-lg border px-2 py-2 text-sm ${dateError ? 'border-red-400' : 'border-gray-300'}`}
            value={draft.to ?? ''}
            onChange={(e) => set({ to: e.target.value })}
          />
        </label>
        {dateError && (
          <p id="unclaimed-date-error" role="alert" className="text-xs text-red-700 sm:col-span-2 lg:col-span-4">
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
        {!sales && (
          <label className="flex items-center gap-2 text-sm text-gray-700 self-end pb-2">
            <input type="checkbox" checked={draft.delivery === 'problem'} onChange={(e) => set({ delivery: e.target.checked ? 'problem' : '' })} />
            Link not delivered only
          </label>
        )}
        <div className="flex flex-wrap gap-2 sm:col-span-2 lg:col-span-4">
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
        </p>
      )}

      {list.status === 'loading' && <Loading label="Loading unclaimed links…" />}
      {list.status === 'error' && <ErrorBox message={list.message} onRetry={load} />}
      {list.status === 'ready' && (
        <>
          <p className="text-sm text-gray-600" role="status">
            {list.page.total.toLocaleString('en-IN')} unclaimed link{list.page.total === 1 ? '' : 's'} · showing {list.items.length.toLocaleString('en-IN')}
            {list.items.some((i) => i.deliveryProblem) ? ' · some links did not reach the outlet (marked in red)' : ''}
          </p>
          {list.items.length === 0 ? (
            <Card>
              <CardContent className="py-6 text-sm text-gray-600">No unclaimed links match these filters.</CardContent>
            </Card>
          ) : (
            <ul className="space-y-2" aria-label="Unclaimed links">
              {list.items.map((r) => (
                <UnclaimedRow key={r.id} row={r} onChanged={replaceRow} />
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

const CHANNELS = [
  { key: 'WHATSAPP', label: 'WhatsApp' },
  { key: 'SMS', label: 'SMS' },
] as const;

function UnclaimedRow({ row, onChanged }: { row: ScratchUnclaimedRow; onChanged: (r: ScratchUnclaimedRow) => void }) {
  const [confirm, setConfirm] = useState<ResendChoice | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ResendResult | null>(null);

  const resend = async (choice: ResendChoice) => {
    setBusy(true);
    const r = await scratchReportsApi.resend(row.id, channelsOf(choice));
    setBusy(false);
    setConfirm(null);
    if (!r.ok) return setResult({ tone: 'error', lines: [`The new link was not sent: ${r.message}`] });
    setResult(resendResultLines(r.data, choice));
    const at = new Date().toISOString();
    // SALES: no delivery status at all (owner 2026-12-07) — the row stays delivery-free.
    if (r.data.deliveryHidden) return onChanged({ ...row, linkSendCount: row.linkSendCount + 1, linkIssuedAt: at });
    // HO / Gifsy: only the channel(s) just used carry the CURRENT link (a channel left out has no current message).
    const delivery = r.data.messages.map((m) => ({ channel: m.channel, status: m.status, error: m.error, at, neverSent: false, problem: !ACCEPTED_STATUSES.includes(m.status) && m.status !== 'QUEUED' }));
    onChanged({
      ...row,
      linkSendCount: row.linkSendCount + 1,
      linkIssuedAt: at,
      delivery,
      // Owner 2026-12-07: "not delivered" only when NO channel carried the current link.
      deliveryProblem: !delivery.some((d) => !d.problem),
    });
  };

  return (
    <li className="rounded-xl border border-gray-200 bg-white px-3 py-3 space-y-2" data-testid={`unclaimed-${row.ref}`}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="font-medium text-gray-900">{row.outletName || outletIdLabel(row.outletCode)}</span>
        <span className="text-xs text-gray-500">
          {outletIdLabel(row.outletCode)} · {row.ref} · redeemed {istDateTime(row.createdAt)}
        </span>
        {!row.inList && <Badge variant="warning">Not in list</Badge>}
        <Badge variant="info">{progressLabel(row.outletProgress)}</Badge>
        <span className="text-xs text-gray-600">{waitingLabel(row.daysWaiting)}</span>
      </div>
      {/* Delivery per channel — head office, Gifsy and MIS only (SALES get delivery: null, owner 2026-12-07). A channel
          with no current-link message is red only when the link reached the outlet on NO channel. */}
      {row.delivery && row.delivery.length === 0 && row.linkHandedOver && (
        // Handed over by Gifsy ("Get link") — no message carries the current link; not a delivery problem (audit 2026-12-08).
        <p className="text-xs text-gray-700" data-testid={`unclaimed-handed-over-${row.ref}`}>
          Link handed over by Gifsy (no message with the current link)
        </p>
      )}
      {row.delivery && !(row.delivery.length === 0 && row.linkHandedOver) && (
        <div className="flex flex-wrap gap-2" data-testid={`unclaimed-delivery-${row.ref}`}>
          {CHANNELS.map((ch) => {
            const d = row.delivery!.find((x) => x.channel === ch.key);
            return (
              <Badge key={ch.key} variant={d ? deliveryTone(d.status) : row.deliveryProblem ? 'danger' : 'default'}>
                {ch.label}: {d ? deliveryLabel(d) : 'No message with the current link'}
              </Badge>
            );
          })}
        </div>
      )}
      {(row.delivery ?? [])
        .filter((d) => d.problem && d.error)
        .map((d) => (
          <p key={d.channel} className="text-xs text-red-700">
            {d.channel === 'WHATSAPP' ? 'WhatsApp' : 'SMS'}: {d.error}
          </p>
        ))}
      <div className="text-xs text-gray-600 space-y-0.5">
        <p>
          {row.club ? `${row.club.name} · ` : ''}{row.cardCount.toLocaleString('en-IN')} card{row.cardCount === 1 ? '' : 's'} · outlet mobile {row.outletMobile} · link sent {row.linkSendCount} time
          {row.linkSendCount === 1 ? '' : 's'} (latest {istDateTime(row.linkIssuedAt)})
        </p>
        <p>
          Redeemed by {row.redeemedBy.name} ({row.redeemedBy.employeeCode}){row.redeemedBy.removed ? ' — removed from the team since' : ''} · zone{' '}
          {zoneLabel(row.zoneKey, row.zoneLabel)}
        </p>
        <p>Managers above: {managersLabel(row.managers)}</p>
      </div>
      {result && (
        <div
          role={result.tone === 'success' ? 'status' : 'alert'}
          className={`rounded-lg border px-3 py-2 text-sm ${result.tone === 'success' ? 'border-emerald-200 bg-emerald-50 text-emerald-900' : result.tone === 'warning' ? 'border-amber-200 bg-amber-50 text-amber-900' : 'border-red-200 bg-red-50 text-red-900'}`}
        >
          {result.lines.map((l) => (
            <p key={l}>{l}</p>
          ))}
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        {row.canResend ? (
          <ResendButtons onPick={setConfirm} disabled={busy} testId={`resend-${row.ref}`} />
        ) : (
          row.resendBlockedReason && <p className="text-xs text-gray-500 self-center">{row.resendBlockedReason}</p>
        )}
      </div>
      <Modal
        open={confirm !== null}
        onOpenChange={(o) => !busy && !o && setConfirm(null)}
        title={confirm ? resendConfirmTitle(confirm) : ''}
        description={
          confirm
            ? resendConfirmText({ outlet: row.outletName || outletIdLabel(row.outletCode), outletCode: outletIdLabel(row.outletCode), ref: row.ref, mobile: row.outletMobile, choice: confirm })
            : undefined
        }
      >
        <div className="flex justify-end gap-2">
          <Button variant="outline" size="sm" onClick={() => setConfirm(null)} disabled={busy}>
            Cancel
          </Button>
          <Button size="sm" onClick={() => void (confirm && resend(confirm))} disabled={busy}>
            {busy ? 'Sending…' : 'Send new link'}
          </Button>
        </div>
      </Modal>
    </li>
  );
}
