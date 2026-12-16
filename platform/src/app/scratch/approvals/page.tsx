'use client';

/**
 * /scratch/approvals — head office approves or rejects each scratch card (WP-B1; design §1 Phase 1b, §5.2 *1b*, §6 M9,
 * §7.1). HO (CLIENT_ADMIN), an assumed Gifsy admin, and an MIS user head office allowed to approve (owner 2026-12-07 —
 * /scratch/me `nav.approvals`; same screen, same actions, decisions recorded under their name). Anyone else (SALES, an MIS
 * user without the right) sees a plain note (the API refuses them too).
 *
 * - One row per card sent to an outlet: outlet, "Not in list" flag (check those against your own sales records first),
 *   ref, rep, club, amount, scratched?, approval status + remark + who decided, and the outlet's "approved" WhatsApp
 *   with its delivery report (not delivered / never sent are red, with what can be done).
 * - Approve (remark optional) / Reject (remark required) in a dialog; decisions are final. The real outcome of the
 *   outlet message is shown. The decided row (and its sibling cards' message state) is updated IN PLACE — the list and
 *   its paging are kept. "Already decided" (409) refreshes just that row. Every decision names the redemption the row
 *   shows (`redemptionId`); "This card was re-issued after a delete" (409) is shown loudly and the whole list reloads.
 * - Lists: only the newest request's reply is applied (a slow older one is dropped); "Show more" never shows a row twice.
 * - Works after the campaign is switched off or ended (OQ-9) — no "closed" lock on this page.
 * - Bulk: download Excel (Decision columns blank) → fill → upload → preview (counts complete; the first rows listed;
 *   the FULL not-applied list as a server-built Excel) → Apply (once — the button is disabled while it runs).
 *   Rows with no decision are neutral ("left unchanged"), never part of the red "not applied".
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { CheckCircle2, Download, Loader2, Upload, XCircle } from 'lucide-react';
import { Card, CardContent } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { downloadBlob } from '@/lib/download';
import { formatInrPaise } from '@/lib/money-format';
import { useRefreshScratchMe, type ScratchMe, type ScratchMeCampaign } from '@/lib/scratch/me';
import { istDateTime } from '@/lib/scratch/reports';
import { appendUnique, useLatestRequest } from '@/lib/scratch/paging';
import {
  APPROVAL_STATUS_TEXT,
  approvedMessageLabel,
  isReissuedCard,
  noDecisionText,
  scratchApprovalsApi,
  type ApprovalConfirmResult,
  type ApprovalFilters,
  type ApprovalPage,
  type ApprovalPreview,
  type ApprovalRow,
  type ApprovalSkippedRow,
  type ApprovalStatusFilter,
  type ApprovalSummary,
  type DecisionResult,
} from '@/lib/scratch/approvals';
import { ErrorBox, Loading, WithScratchCampaign } from '../_components/scratch-shared';
import { outletListLabel } from '@/lib/scratch/outlet-id';
import { isIdentityChanged } from '@/lib/page-identity';

export default function ScratchApprovalsPage() {
  // Audit 2026-12-07 #7: a 403 from ANY approvals call (e.g. head office turned this MIS user's approve right off
  // mid-session) closes whatever was open, shows the server's reason in red, re-reads /scratch/me (the menu drops
  // Approvals) and replaces the list with the plain note — never a dead Retry.
  const refreshMe = useRefreshScratchMe();
  const [forbidden, setForbidden] = useState<string | null>(null);
  const onForbidden = useCallback(
    (message: string) => {
      setForbidden(message);
      void refreshMe();
    },
    [refreshMe],
  );
  return (
    <WithScratchCampaign>
      {(me, campaign, picker) =>
        canApprove(me) && !forbidden ? (
          <Approvals key={campaign.id} me={me} campaign={campaign} picker={picker} onForbidden={onForbidden} />
        ) : (
          <div className="space-y-3">
            {forbidden && (
              <div role="alert" data-testid="approvals-forbidden" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
                Nothing more can be approved from this account: {forbidden}
              </div>
            )}
            <Card>
              <CardContent className="py-6 text-sm text-gray-700" role="status">
                {me.kind === 'MIS'
                  ? 'Card approvals are done by head office. You can see redemptions under Transactions. If you should approve cards, ask head office to turn on “Can approve scratch cards” for you.'
                  : 'Card approvals are done by head office. Your role can see redemptions under Transactions.'}
              </CardContent>
            </Card>
          </div>
        )
      }
    </WithScratchCampaign>
  );
}

/** A refused call because of who you are (403): the parent switches the page to the note (see above). */
const isForbidden = (r: { ok: boolean; status?: number }) => !r.ok && r.status === 403;

/** HO / Gifsy, or an MIS user with the approve right (/me `nav.approvals` — the server decides; the API re-checks). */
const canApprove = (me: ScratchMe): boolean => me.kind === 'HO' || me.kind === 'GIFSY' || (me.kind === 'MIS' && me.nav.approvals === true);

type ListState = { status: 'loading' } | { status: 'error'; message: string } | { status: 'ready'; page: ApprovalPage; items: ApprovalRow[] };
type Dialog = { row: ApprovalRow; decision: 'APPROVED' | 'REJECTED' } | null;

const countOf = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-IN')} ${n === 1 ? one : many}`;

const STATUS_TABS: { value: ApprovalStatusFilter; label: string }[] = [
  { value: 'PENDING', label: 'Awaiting approval' },
  { value: 'APPROVED', label: 'Approved' },
  { value: 'REJECTED', label: 'Rejected' },
  { value: 'ALL', label: 'All' },
];
const PANEL_ID = 'approvals-panel';
const tabId = (v: ApprovalStatusFilter) => `approvals-tab-${v}`;

const REPORT_TAIL = /\s*—\s*delivery shows on this page when the report arrives\.?$/;

/**
 * The server's "handed to the provider — delivery shows on this page when the report arrives" is only true when delivery
 * reports are tracked. The card's own message status says which: SENT = tracked (keep the text); SENT_UNTRACKED = no
 * report will ever come (reports off, e.g. staging) — say so; anything else unknown → neutral wording.
 */
function decisionMessageText(res: DecisionResult): string {
  const text = res.message.text;
  if (res.message.state !== 'SENT' || !REPORT_TAIL.test(text)) return text;
  const status = res.card.approvedMessage?.status;
  if (status === 'SENT' || status === 'DELIVERED' || status === 'READ') return text;
  return text.replace(
    REPORT_TAIL,
    status === 'SENT_UNTRACKED'
      ? ' — delivery is not tracked for this message (delivery reports are off), so it will not show as delivered here.'
      : ' — delivery shows on this page if delivery reports are switched on.',
  );
}

/** Does a row belong in the list shown for this status tab? */
const inView = (status: ApprovalStatusFilter | undefined, row: ApprovalRow) => !status || status === 'ALL' || status === row.approvalStatus;

/** The header tiles after one PENDING card was decided (kept in step locally — no whole-campaign reload). */
function summaryAfter(s: ApprovalSummary | null, before: ApprovalRow, after: ApprovalRow): ApprovalSummary | null {
  if (!s || before.approvalStatus !== 'PENDING' || after.approvalStatus === 'PENDING') return s;
  const amt = after.amountPaise ?? 0;
  const k = after.approvalStatus === 'APPROVED' ? 'approved' : 'rejected';
  return {
    ...s,
    pending: { cards: Math.max(0, s.pending.cards - 1), amountPaise: Math.max(0, s.pending.amountPaise - amt) },
    [k]: { cards: s[k].cards + 1, amountPaise: s[k].amountPaise + amt },
    pendingNotInList: before.notInList ? Math.max(0, s.pendingNotInList - 1) : s.pendingNotInList,
  };
}

function Approvals({
  campaign,
  picker,
  onForbidden,
}: {
  me: ScratchMe;
  campaign: ScratchMeCampaign;
  picker: React.ReactNode;
  onForbidden: (message: string) => void;
}) {
  const [draft, setDraft] = useState<ApprovalFilters>({ status: 'PENDING', inList: '', clubId: '', q: '' });
  const [filters, setFilters] = useState<ApprovalFilters>(draft);
  const [list, setList] = useState<ListState>({ status: 'loading' });
  const [summary, setSummary] = useState<ApprovalSummary | null>(null);
  const [more, setMore] = useState<{ busy: boolean; error: string | null }>({ busy: false, error: null });
  const [dialog, setDialog] = useState<Dialog>(null);
  const [outcome, setOutcome] = useState<{ tone: 'ok' | 'bad' | 'info'; text: string } | null>(null);
  const begin = useLatestRequest();
  const tabRefs = useRef<Record<string, HTMLButtonElement | null>>({});

  const load = useCallback(async () => {
    const req = begin();
    setList({ status: 'loading' });
    setMore({ busy: false, error: null });
    const r = await scratchApprovalsApi.list(campaign.id, filters, null, req.signal);
    if (!req.isLatest()) return; // a newer list was asked for — drop this reply
    if (isForbidden(r)) return onForbidden(r.ok ? '' : r.message);
    if (r.ok && r.data.summary) setSummary(r.data.summary);
    setList(r.ok ? { status: 'ready', page: r.data, items: r.data.items } : { status: 'error', message: r.message });
  }, [campaign.id, filters, begin, onForbidden]);
  useEffect(() => {
    void load();
  }, [load]);

  const loadMore = async () => {
    if (list.status !== 'ready' || !list.page.nextCursor) return;
    const req = begin();
    setMore({ busy: true, error: null });
    const r = await scratchApprovalsApi.list(campaign.id, filters, list.page.nextCursor, req.signal);
    if (!req.isLatest()) return;
    if (!r.ok && r.status === 403) return onForbidden(r.message);
    if (!r.ok) return setMore({ busy: false, error: r.message });
    setList((s) => (s.status === 'ready' ? { status: 'ready', page: { ...r.data, summary: s.page.summary }, items: appendUnique(s.items, r.data.items, (i) => i.cardId) } : s));
    setMore({ busy: false, error: null });
  };

  /** Put a fresh copy of one card in place (or take it out of a tab it no longer belongs to); siblings get its message. */
  const placeRow = useCallback(
    (card: ApprovalRow) =>
      setList((s) => {
        if (s.status !== 'ready') return s;
        const had = s.items.some((i) => i.cardId === card.cardId);
        let items = s.items.map((i) => (i.cardId === card.cardId ? card : i.redemptionId === card.redemptionId ? { ...i, approvedMessage: card.approvedMessage } : i));
        let total = s.page.total;
        if (!inView(filters.status, card)) {
          items = items.filter((i) => i.cardId !== card.cardId);
          if (had) total = Math.max(0, total - 1);
        }
        return { ...s, items, page: { ...s.page, total } };
      }),
    [filters.status],
  );

  const decided = (before: ApprovalRow, res: DecisionResult) => {
    const verb = res.card.approvalStatus === 'APPROVED' ? 'approved' : 'rejected';
    const tone = res.message.state === 'FAILED' ? 'bad' : 'ok';
    setOutcome({ tone, text: `Card ${res.card.cardNumber} ${verb}. ${decisionMessageText(res)}` });
    setSummary((s) => summaryAfter(s, before, res.card));
    placeRow(res.card);
  };

  /**
   * A 409 on a decision: the dialog is already closed; re-read just that card, put its real state on the row and say
   * LOUDLY that ours was not saved, with the server's reason and the card's current state.
   */
  const refreshRow = async (row: ApprovalRow, serverMessage: string) => {
    // Audit 2026-12-04 (M2): a 409 is not always "someone else decided it" (e.g. the card was never given to an outlet,
    // or the SAME user decided it in another tab) — always show the server's own reason, and the card's real state.
    const notSaved = `Your decision for card ${row.cardNumber} was NOT saved: ${serverMessage}`;
    setOutcome({ tone: 'bad', text: `${notSaved} Loading the card's current state…` });
    const r = await scratchApprovalsApi.list(campaign.id, { status: 'ALL', q: row.cardNumber });
    if (!r.ok && r.status === 403) return onForbidden(r.message);
    const fresh = r.ok ? r.data.items.find((i) => i.cardId === row.cardId) : undefined;
    if (!fresh) {
      setOutcome({
        tone: 'bad',
        text: `${notSaved} Its current state couldn't be loaded${r.ok ? '' : ` (${r.message})`} — reload the list to see it.`,
      });
      return;
    }
    setSummary((s) => summaryAfter(s, row, fresh));
    placeRow(fresh);
    const by = [fresh.decidedBy ? `by ${fresh.decidedBy}` : '', fresh.decidedAt ? `on ${istDateTime(fresh.decidedAt)}` : ''].filter(Boolean).join(' ');
    const status = APPROVAL_STATUS_TEXT[fresh.approvalStatus] ?? fresh.approvalStatus;
    setOutcome({
      tone: 'bad',
      text: `${notSaved} It is now: ${status}${by ? ` ${by}` : ''}${fresh.approvalRemark ? ` — “${fresh.approvalRemark}”` : ''}.`,
    });
  };

  const setTab = (status: ApprovalStatusFilter) => {
    setDraft((d) => ({ ...d, status }));
    setFilters((f) => ({ ...f, status }));
  };
  const onTabKey = (e: React.KeyboardEvent, i: number) => {
    const n = STATUS_TABS.length;
    const to = e.key === 'ArrowRight' ? (i + 1) % n : e.key === 'ArrowLeft' ? (i - 1 + n) % n : e.key === 'Home' ? 0 : e.key === 'End' ? n - 1 : -1;
    if (to < 0) return;
    e.preventDefault();
    const t = STATUS_TABS[to];
    setTab(t.value);
    tabRefs.current[t.value]?.focus();
  };

  const s = summary;
  const activeTab = filters.status ?? 'PENDING';

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <div>
          <h1 className="text-xl font-semibold text-gray-900">Approvals</h1>
          <p className="text-sm text-gray-500">
            Approve or reject each card before it is paid. Check every “Not in list” outlet against your own sales records first. A decision
            can’t be changed afterwards. Approvals stay open after the campaign closes.
          </p>
        </div>
        <div className="w-full min-w-0 sm:ml-auto sm:w-auto">{picker}</div>
      </div>

      {s && (
        <div className="grid gap-2 sm:grid-cols-4" aria-label="Approval totals">
          <Tile label="Awaiting approval" value={countOf(s.pending.cards, 'card')} sub={formatInrPaise(s.pending.amountPaise)} />
          <Tile label="Not in list (awaiting)" value={countOf(s.pendingNotInList, 'card')} sub="check before approving" warn={s.pendingNotInList > 0} />
          <Tile label="Approved" value={countOf(s.approved.cards, 'card')} sub={formatInrPaise(s.approved.amountPaise)} />
          <Tile label="Rejected" value={countOf(s.rejected.cards, 'card')} sub={formatInrPaise(s.rejected.amountPaise)} />
        </div>
      )}

      {outcome && (
        <div
          role={outcome.tone === 'bad' ? 'alert' : 'status'}
          className={
            outcome.tone === 'bad'
              ? 'rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800'
              : 'rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800'
          }
        >
          {outcome.text}
          <button type="button" className="ml-3 underline text-xs" onClick={() => setOutcome(null)}>
            Dismiss
          </button>
        </div>
      )}

      <BulkSection campaignId={campaign.id} filters={filters} onApplied={() => void load()} onForbidden={onForbidden} />

      <div className="flex flex-wrap gap-2" role="tablist" aria-label="Approval status">
        {STATUS_TABS.map((t, i) => {
          const selected = activeTab === t.value;
          return (
            <button
              key={t.value}
              ref={(el) => {
                tabRefs.current[t.value] = el;
              }}
              id={tabId(t.value)}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-controls={PANEL_ID}
              tabIndex={selected ? 0 : -1}
              onClick={() => setTab(t.value)}
              onKeyDown={(e) => onTabKey(e, i)}
              className={`min-h-11 rounded-full border px-4 text-sm sm:min-h-9 sm:px-3 ${selected ? 'border-gray-900 bg-gray-900 text-white' : 'border-gray-300 bg-white text-gray-700'}`}
            >
              {t.label}
            </button>
          );
        })}
      </div>

      <div role="tabpanel" id={PANEL_ID} aria-labelledby={tabId(activeTab)} className="space-y-4">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            setFilters({ ...draft });
          }}
          className="grid gap-3 rounded-xl border border-gray-200 bg-white p-3 sm:grid-cols-3"
          aria-label="Filters"
        >
          <label className="flex min-w-0 flex-col text-xs text-gray-600">
            Outlet list
            <select
              aria-label="Outlet list"
              className="mt-1 min-w-0 rounded-lg border border-gray-300 px-2 py-2 text-sm"
              value={draft.inList ?? ''}
              onChange={(e) => setDraft((d) => ({ ...d, inList: e.target.value as '' | 'true' | 'false' }))}
            >
              <option value="">All outlets</option>
              <option value="false">Not in list only</option>
              <option value="true">In list only</option>
            </select>
          </label>
          <label className="flex min-w-0 flex-col text-xs text-gray-600">
            Club
            <select aria-label="Club" className="mt-1 min-w-0 rounded-lg border border-gray-300 px-2 py-2 text-sm" value={draft.clubId ?? ''} onChange={(e) => setDraft((d) => ({ ...d, clubId: e.target.value }))}>
              <option value="">Any</option>
              {campaign.clubs.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
          <label className="flex min-w-0 flex-col text-xs text-gray-600">
            Search
            <input
              type="search"
              aria-label="Search"
              placeholder="Card number, ref, outlet ID or name"
              className="mt-1 min-w-0 rounded-lg border border-gray-300 px-2 py-2 text-sm"
              value={draft.q ?? ''}
              onChange={(e) => setDraft((d) => ({ ...d, q: e.target.value }))}
            />
          </label>
          <div className="flex gap-2 sm:col-span-3">
            <Button type="submit" size="sm">
              Apply filters
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => {
                const blank: ApprovalFilters = { status: filters.status, inList: '', clubId: '', q: '' };
                setDraft(blank);
                setFilters(blank);
              }}
            >
              Clear
            </Button>
          </div>
        </form>

        {list.status === 'loading' && <Loading label="Loading cards…" />}
        {list.status === 'error' && <ErrorBox message={list.message} onRetry={load} />}
        {list.status === 'ready' && (
          <>
            <p className="text-sm text-gray-600" role="status">
              {list.page.total.toLocaleString('en-IN')} card{list.page.total === 1 ? '' : 's'} · showing {list.items.length.toLocaleString('en-IN')}
            </p>
            {list.items.length === 0 ? (
              <Card>
                <CardContent className="py-6 text-sm text-gray-600">
                  {filters.status === 'PENDING' ? 'No card is waiting for approval with these filters.' : 'No card matches these filters.'}
                </CardContent>
              </Card>
            ) : (
              <ul className="space-y-2" aria-label="Cards">
                {list.items.map((r) => (
                  <CardRow key={r.cardId} row={r} onDecide={(decision) => setDialog({ row: r, decision })} />
                ))}
              </ul>
            )}
            {more.error && <ErrorBox message={more.error} onRetry={() => void loadMore()} />}
            {list.page.nextCursor && (
              <Button variant="outline" onClick={() => void loadMore()} disabled={more.busy}>
                {more.busy ? 'Loading…' : 'Show more'}
              </Button>
            )}
          </>
        )}
      </div>

      {dialog && (
        <DecisionDialog
          dialog={dialog}
          onClose={() => setDialog(null)}
          onDone={(res) => decided(dialog.row, res)}
          onConflict={(message) => {
            const row = dialog.row;
            setDialog(null);
            // The card was re-issued after a Gifsy delete: this row (and maybe others) is stale — say so loudly and
            // reload the whole list (the card now belongs to a different redemption).
            if (isReissuedCard({ status: 409, message })) {
              setOutcome({ tone: 'bad', text: `Your decision for card ${row.cardNumber} was NOT saved: ${message} The list has been reloaded.` });
              void load();
              return;
            }
            void refreshRow(row, message);
          }}
          onForbidden={(message) => {
            setDialog(null);
            onForbidden(message);
          }}
        />
      )}
    </div>
  );
}

function Tile({ label, value, sub, warn }: { label: string; value: string; sub: string; warn?: boolean }) {
  return (
    <div className={`rounded-xl border px-3 py-2 ${warn ? 'border-amber-300 bg-amber-50' : 'border-gray-200 bg-white'}`}>
      <p className="text-xs text-gray-500">{label}</p>
      <p className="text-base font-semibold text-gray-900">{value}</p>
      <p className="text-xs text-gray-500">{sub}</p>
    </div>
  );
}

function CardRow({ row, onDecide }: { row: ApprovalRow; onDecide: (d: 'APPROVED' | 'REJECTED') => void }) {
  const msg = approvedMessageLabel(row.approvedMessage);
  return (
    <li className="rounded-xl border border-gray-200 bg-white p-3" data-testid={`card-${row.cardNumber}`}>
      <div className="flex flex-wrap items-start gap-x-4 gap-y-1">
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold text-gray-900">
            {row.cardNumber}
            <span className="ml-2 font-normal text-gray-500">
              {row.ref} · card {row.slot ?? '?'} of {row.cardCount}
            </span>
          </p>
          <p className="text-sm text-gray-700 break-words">
            {row.outletCode
              ? `${row.outletName ? `${row.outletName} · ` : ''}Outlet ${row.outletCode}`
              : outletListLabel(row.outletName, null)}
            {row.notInList && (
              <Badge variant="warning" className="ml-2">
                Not in list — check before approving
              </Badge>
            )}
          </p>
          <p className="text-xs text-gray-500">
            {row.club.name} · by {row.rep.name} ({row.rep.employeeCode}){row.rep.removed ? ' — removed' : ''} · {istDateTime(row.redeemedAt)}
          </p>
        </div>
        <div className="text-right">
          <p className="text-base font-semibold text-gray-900">{row.amountPaise == null ? '—' : formatInrPaise(row.amountPaise)}</p>
          <p className="text-xs text-gray-500">
            {row.revealed ? 'Scratched' : 'Not scratched yet'} · {row.upiCaptured ? 'UPI given' : 'No UPI yet'}
          </p>
        </div>
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <Badge variant={row.approvalStatus === 'APPROVED' ? 'success' : row.approvalStatus === 'REJECTED' ? 'danger' : 'default'}>
          {APPROVAL_STATUS_TEXT[row.approvalStatus] ?? row.approvalStatus}
        </Badge>
        {row.approvalStatus !== 'PENDING' && (
          <span className="text-xs text-gray-600">
            {row.decidedBy ? `by ${row.decidedBy}` : ''} {row.decidedAt ? `on ${istDateTime(row.decidedAt)}` : ''}
            {row.approvalRemark ? ` — “${row.approvalRemark}”` : ''}
          </span>
        )}
        {msg && (
          <span role={msg.tone === 'bad' ? 'alert' : undefined} className={`text-xs ${msg.tone === 'bad' ? 'font-medium text-red-700' : msg.tone === 'ok' ? 'text-emerald-700' : 'text-amber-700'}`}>
            {msg.text}
            {msg.hint ? <span className="block font-normal">{msg.hint}</span> : null}
          </span>
        )}
        {row.approvalStatus === 'PENDING' && (
          <span className="ml-auto flex gap-2">
            <Button size="sm" onClick={() => onDecide('APPROVED')} aria-label={`Approve ${row.cardNumber}`}>
              <CheckCircle2 className="w-4 h-4 mr-1" aria-hidden="true" />
              Approve
            </Button>
            <Button size="sm" variant="outline" onClick={() => onDecide('REJECTED')} aria-label={`Reject ${row.cardNumber}`}>
              <XCircle className="w-4 h-4 mr-1" aria-hidden="true" />
              Reject
            </Button>
          </span>
        )}
      </div>
    </li>
  );
}

function DecisionDialog({
  dialog,
  onClose,
  onDone,
  onConflict,
  onForbidden,
}: {
  dialog: NonNullable<Dialog>;
  onClose: () => void;
  onDone: (r: DecisionResult) => void;
  /** 403 — e.g. the approve right was turned off: the dialog closes, the page shows the reason + the note. */
  onForbidden: (message: string) => void;
  /** Any 409 (already decided, card not given to an outlet…) — the parent closes the dialog and shows the reason + fresh state. */
  onConflict: (message: string) => void;
}) {
  const { row, decision } = dialog;
  const [remark, setRemark] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const sending = useRef(false);
  const reject = decision === 'REJECTED';
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (sending.current) return; // one request per click, however fast the clicks
    if (reject && !remark.trim()) return setError('Write why the card is rejected — a rejection needs a remark.');
    sending.current = true;
    setBusy(true);
    setError(null);
    const r = reject ? await scratchApprovalsApi.reject(row.cardId, row.redemptionId, remark) : await scratchApprovalsApi.approve(row.cardId, row.redemptionId, remark);
    sending.current = false;
    setBusy(false);
    if (!r.ok) {
      if (isIdentityChanged(r)) return; // identity refusal: the full-screen notice takes over — no conflict handling
      // A 409 (already decided / not decidable): close (Approve / Reject must not stay live) and show the reason loudly.
      if (r.status === 409) return onConflict(r.message);
      if (r.status === 403) return onForbidden(r.message);
      setError(r.message);
      return;
    }
    onClose();
    onDone(r.data);
  };
  return (
    <Modal
      open
      onOpenChange={(o) => (!o && !busy ? onClose() : undefined)}
      title={reject ? `Reject card ${row.cardNumber}?` : `Approve card ${row.cardNumber}?`}
      description={`${row.ref} · ${row.outletCode ? `Outlet ${row.outletCode}${row.outletName ? ` (${row.outletName})` : ''}` : `Outlet ${outletListLabel(row.outletName, null)}`} ·${row.amountPaise == null ? '' : formatInrPaise(row.amountPaise)}`}
    >
      <form onSubmit={submit} className="space-y-3">
        {row.notInList && (
          <p role="alert" className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
            This outlet is not in the uploaded outlet list (the rep added it). Approve only if it bought from you in your own sales records.
          </p>
        )}
        <p className="text-sm text-gray-700">
          {reject
            ? 'A rejected card stays used — it does not go back to stock. The decision cannot be changed.'
            : 'The decision cannot be changed. The outlet gets one “approved” WhatsApp once every card of this redemption is decided.'}
        </p>
        <label className="flex flex-col text-sm text-gray-700">
          {reject ? 'Remark (required)' : 'Remark (optional)'}
          <textarea
            aria-label="Remark"
            maxLength={500}
            rows={3}
            className="mt-1 min-w-0 rounded-lg border border-gray-300 px-2 py-2 text-sm"
            value={remark}
            onChange={(e) => setRemark(e.target.value)}
          />
        </label>
        {error && <ErrorBox message={error} />}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" disabled={busy}>
            {busy ? <Loader2 className="w-4 h-4 animate-spin mr-1" aria-hidden="true" /> : null}
            {reject ? 'Reject card' : 'Approve card'}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

// ── Bulk via Excel ────────────────────────────────────────────────────────────────────────────────────────────────

type Bulk =
  | { step: 'idle' }
  | { step: 'previewing' }
  | { step: 'preview'; file: File; preview: ApprovalPreview }
  | { step: 'applying'; file: File; preview: ApprovalPreview }
  | { step: 'done'; result: ApprovalConfirmResult };

function BulkSection({
  campaignId,
  filters,
  onApplied,
  onForbidden,
}: {
  campaignId: string;
  filters: ApprovalFilters;
  onApplied: () => void;
  onForbidden: (message: string) => void;
}) {
  const [bulk, setBulk] = useState<Bulk>({ step: 'idle' });
  const [error, setError] = useState<string | null>(null);
  const [dl, setDl] = useState<{ busy: boolean; done: string | null }>({ busy: false, done: null });
  const [notApplied, setNotApplied] = useState<{ busy: boolean; error: string | null }>({ busy: false, error: null });
  const fileRef = useRef<HTMLInputElement>(null);
  const applying = useRef(false);

  const download = async () => {
    setDl({ busy: true, done: null });
    setError(null);
    const r = await scratchApprovalsApi.exportXlsx(campaignId, { ...filters, status: filters.status ?? 'ALL' });
    if (!r.ok) {
      setDl({ busy: false, done: null });
      if (r.status === 403) return onForbidden(r.message);
      return setError(`Excel download failed: ${r.message}`);
    }
    downloadBlob(r.data.blob, r.data.fileName);
    setDl({ busy: false, done: `Downloaded ${r.data.fileName}. Fill the “Decision” column (APPROVED or REJECTED) and upload it here.` });
  };

  const choose = async (file: File | undefined) => {
    if (!file) return;
    setError(null);
    setNotApplied({ busy: false, error: null });
    setBulk({ step: 'previewing' });
    const r = await scratchApprovalsApi.preview(campaignId, file);
    if (fileRef.current) fileRef.current.value = '';
    if (!r.ok) {
      setBulk({ step: 'idle' });
      if (r.status === 403) return onForbidden(r.message);
      return setError(`The file was not read: ${r.message}`);
    }
    setBulk({ step: 'preview', file, preview: r.data });
  };

  const apply = async () => {
    if (bulk.step !== 'preview' || applying.current) return; // never twice, however fast the clicks
    applying.current = true;
    setBulk({ step: 'applying', file: bulk.file, preview: bulk.preview });
    const r = await scratchApprovalsApi.confirm(campaignId, bulk.file, bulk.preview.fileSha256, bulk.preview.previewId);
    applying.current = false;
    if (!r.ok) {
      setBulk({ step: 'preview', file: bulk.file, preview: bulk.preview });
      if (r.status === 403) return onForbidden(`nothing from your file was applied. ${r.message}`);
      return setError(`Nothing was applied: ${r.message}`);
    }
    setNotApplied({ busy: false, error: null });
    setBulk({ step: 'done', result: r.data });
    onApplied();
  };

  /** The FULL not-applied list, built on the server (the screen shows the first rows only). */
  const saveNotApplied = async (source: { file: File } | { importId: string }) => {
    setNotApplied({ busy: true, error: null });
    const r = 'file' in source ? await scratchApprovalsApi.previewNotAppliedXlsx(campaignId, source.file) : await scratchApprovalsApi.importNotAppliedXlsx(campaignId, source.importId);
    if (!r.ok && r.status === 403) return onForbidden(r.message);
    if (!r.ok) return setNotApplied({ busy: false, error: `The list of rows not applied could not be downloaded: ${r.message}` });
    downloadBlob(r.data.blob, r.data.fileName);
    setNotApplied({ busy: false, error: null });
  };

  const notAppliedButton = (source: { file: File } | { importId: string }) => (
    <Button variant="outline" onClick={() => void saveNotApplied(source)} disabled={notApplied.busy}>
      {notApplied.busy ? <Loader2 className="w-4 h-4 animate-spin mr-1" aria-hidden="true" /> : null}
      Download rows not applied
    </Button>
  );

  return (
    <section className="rounded-xl border border-gray-200 bg-white p-3 space-y-3" aria-label="Approve in bulk with Excel">
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-sm font-medium text-gray-900 mr-auto">Approve in bulk with Excel</p>
        <Button size="sm" variant="outline" onClick={() => void download()} disabled={dl.busy}>
          {dl.busy ? <Loader2 className="w-4 h-4 animate-spin mr-1" aria-hidden="true" /> : <Download className="w-4 h-4 mr-1" aria-hidden="true" />}
          Download Excel
        </Button>
        <label className="inline-flex rounded-lg focus-within:outline-none focus-within:ring-2 focus-within:ring-[var(--brand-primary)] focus-within:ring-offset-2">
          <input
            ref={fileRef}
            type="file"
            accept=".xlsx"
            aria-label="Upload filled Excel"
            className="sr-only"
            onChange={(e) => void choose(e.target.files?.[0])}
            disabled={bulk.step === 'previewing' || bulk.step === 'applying'}
          />
          <span
            data-testid="approvals-upload-button"
            className={`inline-flex min-h-11 items-center rounded-lg border border-gray-300 px-3 py-1.5 text-sm sm:min-h-0 ${
              bulk.step === 'previewing' || bulk.step === 'applying'
                ? 'cursor-not-allowed bg-gray-100 text-gray-400'
                : 'cursor-pointer text-gray-700 hover:bg-gray-50'
            }`}
          >
            {bulk.step === 'previewing' ? <Loader2 className="w-4 h-4 animate-spin mr-1" aria-hidden="true" /> : <Upload className="w-4 h-4 mr-1" aria-hidden="true" />}
            {bulk.step === 'previewing' ? 'Reading the file…' : 'Upload filled Excel'}
          </span>
        </label>
      </div>
      <p className="text-xs text-gray-500">
        The download has the cards for the status tab and the filters last applied below (press “Apply filters” first if you changed them). Only “Card number”, “Redemption ref”, “Decision” and “Decision
        remark” are read from your file — amounts and status columns are ignored.
      </p>
      {dl.done && (
        <p role="status" className="text-sm text-emerald-700">
          {dl.done}
        </p>
      )}
      {error && <ErrorBox message={error} />}
      {notApplied.error && <ErrorBox message={notApplied.error} />}

      {(bulk.step === 'preview' || bulk.step === 'applying') && (
        <div className="space-y-2" data-testid="approvals-preview">
          <p className="text-sm text-gray-800">
            <strong>{bulk.preview.fileName}</strong>: {bulk.preview.rowsInFile.toLocaleString('en-IN')} rows.
          </p>
          <ul className="text-sm text-gray-800 list-disc pl-5">
            <li>
              To approve: <strong>{bulk.preview.counts.approve}</strong> card{bulk.preview.counts.approve === 1 ? '' : 's'} ({formatInrPaise(bulk.preview.totals.approvePaise)})
            </li>
            <li>
              To reject: <strong>{bulk.preview.counts.reject}</strong> card{bulk.preview.counts.reject === 1 ? '' : 's'} ({formatInrPaise(bulk.preview.totals.rejectPaise)})
            </li>
            <li>Already decided (no change): {bulk.preview.counts.alreadyDone}</li>
            <li className={bulk.preview.counts.refused ? 'font-medium text-red-700' : ''}>Refused: {bulk.preview.counts.refused}</li>
            {bulk.preview.counts.noDecision > 0 && <li className="text-gray-600">{noDecisionText(bulk.preview.counts.noDecision)}</li>}
          </ul>
          <SkippedTable rows={bulk.preview.skipped} total={bulk.preview.skippedTotal} />
          <NoDecisionList rows={bulk.preview.noDecision} total={bulk.preview.noDecisionTotal} />
          <div className="flex flex-wrap gap-2">
            <Button onClick={() => void apply()} disabled={bulk.step === 'applying' || bulk.preview.counts.approve + bulk.preview.counts.reject === 0}>
              {bulk.step === 'applying' ? <Loader2 className="w-4 h-4 animate-spin mr-1" aria-hidden="true" /> : null}
              Apply {bulk.preview.counts.approve + bulk.preview.counts.reject} decision{bulk.preview.counts.approve + bulk.preview.counts.reject === 1 ? '' : 's'}
            </Button>
            {bulk.preview.skippedTotal + bulk.preview.noDecisionTotal > 0 && notAppliedButton({ file: bulk.file })}
            <Button variant="outline" onClick={() => setBulk({ step: 'idle' })} disabled={bulk.step === 'applying'}>
              Cancel
            </Button>
          </div>
        </div>
      )}

      {bulk.step === 'done' && (
        <div className="space-y-2" data-testid="approvals-result">
          <p role="status" className="text-sm text-emerald-800">
            Applied: {bulk.result.approved} approved ({formatInrPaise(bulk.result.approvedPaise)}), {bulk.result.rejected} rejected (
            {formatInrPaise(bulk.result.rejectedPaise)}). {bulk.result.messageNote}
          </p>
          {bulk.result.partsNote && (
            <p role="alert" className="text-sm font-medium text-red-700">
              {bulk.result.partsNote}
            </p>
          )}
          {bulk.result.skippedTotal > 0 && (
            <p role="alert" className="text-sm font-medium text-red-700">
              {bulk.result.skippedTotal.toLocaleString('en-IN')} row{bulk.result.skippedTotal === 1 ? ' was' : 's were'} not applied — see the reasons below.
            </p>
          )}
          {bulk.result.noDecisionTotal > 0 && <p className="text-sm text-gray-600">{noDecisionText(bulk.result.noDecisionTotal)}</p>}
          <SkippedTable rows={bulk.result.skipped} total={bulk.result.skippedTotal} />
          <div className="flex gap-2">
            {bulk.result.skippedTotal + bulk.result.noDecisionTotal > 0 && notAppliedButton({ importId: bulk.result.importId })}
            <Button variant="outline" onClick={() => setBulk({ step: 'idle' })}>
              Done
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}

function SkippedTable({ rows, total }: { rows: ApprovalSkippedRow[]; total: number }) {
  if (!rows.length) return null;
  return (
    <div className="overflow-x-auto">
      {total > rows.length && (
        <p className="text-xs text-gray-600">
          Showing the first {rows.length.toLocaleString('en-IN')} of {total.toLocaleString('en-IN')} rows — “Download rows not applied” has every row.
        </p>
      )}
      <table className="min-w-full text-sm" aria-label="Rows not applied">
        <thead>
          <tr className="text-left text-xs text-gray-500">
            <th className="py-1 pr-3">Row</th>
            <th className="py-1 pr-3">Card</th>
            <th className="py-1 pr-3">Decision</th>
            <th className="py-1 pr-3">Result</th>
            <th className="py-1">Reason</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={`${r.rowNumber}-${r.cardNumber}`} className="border-t border-gray-100 align-top">
              <td className="py-1 pr-3">{r.rowNumber}</td>
              <td className="py-1 pr-3">{r.cardNumber || '—'}</td>
              <td className="py-1 pr-3">{r.decision}</td>
              <td className={`py-1 pr-3 ${r.kind === 'REFUSED' ? 'font-medium text-red-700' : 'text-gray-600'}`}>{r.kind === 'REFUSED' ? 'Refused' : 'Already done'}</td>
              <td className="py-1">{r.reason}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function NoDecisionList({ rows, total }: { rows: { rowNumber: number; cardNumber: string }[]; total: number }) {
  if (!rows.length) return null;
  return (
    <details className="text-sm text-gray-700">
      <summary>Rows with no decision ({total.toLocaleString('en-IN')})</summary>
      <p className="mt-1 text-xs text-gray-600">
        {rows.map((n) => `row ${n.rowNumber}${n.cardNumber ? ` (${n.cardNumber})` : ''}`).join(', ')}
        {total > rows.length ? ` … and ${(total - rows.length).toLocaleString('en-IN')} more (in “Download rows not applied”).` : ''}
      </p>
    </details>
  );
}
