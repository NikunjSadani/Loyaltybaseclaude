'use client';

/**
 * /scratch/card-history — "where did this card go?" (old app `CardHistory.tsx`, SCRATCH-OLD-VS-NEW-UI.md §7, owner
 * approved "take old"). Two tabs (owner decision B, "best of both"):
 *  - Cards: search by card number, a person's name / employee code, an outlet ID / name or a ref; filter by club and
 *    where the card is now; click a card → its whole trail, oldest first, in plain words.
 *  - All actions: the old screen's flat feed — Card · Action · From → To · Performed by · Date & time, newest first,
 *    filters for action, person, card, club and dates. A card number opens that card's trail.
 *
 * Who: head office, Gifsy, MIS (view only — nothing here changes anything) and sales managers. A rep with nobody below
 * them is told plainly (the server refuses too). SALES see only cards / actions that touch their team; once a card
 * leaves the team they see "With another team" / "Moved to another team" and nothing about the other team; never an
 * amount before the outlet scratched (the SERVER scopes and masks — this page only shows the answer).
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, Search } from 'lucide-react';
import { Card, CardContent } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { zoneIsSet, type ScratchMe, type ScratchMeCampaign } from '@/lib/scratch/me';
import { istDateTime } from '@/lib/scratch/reports';
import {
  actionLabel,
  amountText,
  CARD_ACTION_TYPES,
  GIFSY_FIX_ACTION_TYPES,
  CARD_STAGES,
  cardHistoryApi,
  eventText,
  LONE_REP_TEXT,
  ZONE_NOT_SET_TEXT,
  partyLabel,
  personLabel,
  STAGE_TONE,
  stageLabel,
  whenLabel,
  type CardActionFilters,
  type CardActionRow,
  type CardActionsPage,
  type CardActionType,
  type CardHistoryDetail,
  type CardHistoryFilters,
  type CardHistoryPage,
  type CardHistoryRow,
  type CardStage,
  type TrailEvent,
} from '@/lib/scratch/card-history';
import { appendUnique, useLatestRequest } from '@/lib/scratch/paging';
import { ErrorBox, Loading, WithScratchCampaign } from '../_components/scratch-shared';
import { outletListLabel } from '@/lib/scratch/outlet-id';

export default function ScratchCardHistoryPage() {
  return (
    <WithScratchCampaign>{(me, campaign, picker) => <CardHistory key={campaign.id} me={me} campaign={campaign} picker={picker} />}</WithScratchCampaign>
  );
}

const INPUT = 'mt-1 min-h-11 rounded-lg border border-gray-300 px-2 py-2 text-base sm:text-sm';
const SEARCH_LABEL = 'Card number, person, outlet ID or ref';

type Tab = 'cards' | 'actions';
type CardRef = { id: string; cardNumber: string };
type DetailState = { status: 'loading'; row: CardRef } | { status: 'error'; row: CardRef; message: string } | { status: 'ready'; data: CardHistoryDetail };

function CardHistory({ me, campaign, picker }: { me: ScratchMe; campaign: ScratchMeCampaign; picker: React.ReactNode }) {
  const sales = me.kind === 'SALES';
  // The zonal admin (ZTMSE) with no zone set is told so — not the lone-rep text (it has a zone to wait for).
  const zoneNotSet = !!me.sales?.zonal && !zoneIsSet(me.sales.zonal);
  const loneRep = sales && me.sales?.hasTeam !== true;
  const [tab, setTab] = useState<Tab>('cards');
  const [detail, setDetail] = useState<DetailState | null>(null);
  const beginDetail = useLatestRequest();
  const detailHeading = useRef<HTMLHeadingElement>(null);
  const rowButtons = useRef(new Map<string, HTMLButtonElement>());
  /** The row to return focus to once the trail closes (Back / Close). */
  const returnTo = useRef<string | null>(null);

  const open = useCallback(
    async (row: CardRef) => {
      const req = beginDetail();
      returnTo.current = row.id;
      setDetail({ status: 'loading', row });
      const r = await cardHistoryApi.detail(campaign.id, row.id, req.signal);
      if (!req.isLatest()) return; // closed or another card opened meanwhile — never reopen a stale trail
      setDetail(r.ok ? { status: 'ready', data: r.data } : { status: 'error', row, message: r.message });
    },
    [campaign.id, beginDetail],
  );

  /** Close the trail and supersede any trail request still in flight. `restoreFocus`: back to the opened row. */
  const close = useCallback(
    (restoreFocus: boolean) => {
      beginDetail(); // aborts the in-flight detail request; its reply is dropped
      setDetail(null);
      if (!restoreFocus) returnTo.current = null;
    },
    [beginDetail],
  );

  const openId = detail ? (detail.status === 'ready' ? detail.data.card.id : detail.row.id) : null;
  // Move focus to the trail when it opens (keyboard + screen-reader users; on a phone it scrolls into view) …
  useEffect(() => {
    if (!openId) return;
    detailHeading.current?.focus();
    detailHeading.current?.scrollIntoView?.({ block: 'start', behavior: 'smooth' });
  }, [openId]);
  // … and back to the card's row when it closes.
  useEffect(() => {
    if (openId || !returnTo.current) return;
    const el = rowButtons.current.get(returnTo.current);
    returnTo.current = null;
    if (el) {
      el.focus();
      el.scrollIntoView?.({ block: 'nearest' });
    }
  }, [openId]);

  const openFromFeed = (c: CardRef) => {
    setTab('cards');
    void open(c);
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <div>
          <h1 className="text-xl font-semibold text-gray-900">Card history</h1>
          <p className="text-sm text-gray-500">
            Where each card went — created, handed down the team, taken back, sent to an outlet, scratched, approved and paid.
            {me.sales?.zonal
              ? ' Cards that are or were with you or anyone in your zone; what happens outside your zone is not shown.'
              : sales
                ? ' Cards that are or were with you or your team; what happens in another team is not shown.'
                : ' Every card in the brand.'}
            {me.readOnly ? ' View only.' : ''}
          </p>
        </div>
        <div className="w-full min-w-0 sm:ml-auto sm:w-auto">{picker}</div>
      </div>

      {loneRep ? (
        <Card>
          <CardContent className="py-6 text-sm text-gray-700" role="status">
            {zoneNotSet ? ZONE_NOT_SET_TEXT : LONE_REP_TEXT}
          </CardContent>
        </Card>
      ) : (
        <>
          <div role="tablist" aria-label="Card history views" className="flex border-b border-gray-200">
            {(
              [
                ['cards', 'Cards'],
                ['actions', 'All actions'],
              ] as const
            ).map(([value, label]) => (
              <button
                key={value}
                type="button"
                role="tab"
                id={`tab-${value}`}
                aria-selected={tab === value}
                aria-controls={`panel-${value}`}
                onClick={() => setTab(value)}
                className={`min-h-11 px-4 py-2 text-sm font-medium border-b-2 -mb-px focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${tab === value ? 'border-[var(--brand-primary)] text-[var(--brand-primary)]' : 'border-transparent text-gray-500 hover:text-gray-700'}`}
              >
                {label}
              </button>
            ))}
          </div>

          <div role="tabpanel" id="panel-cards" aria-labelledby="tab-cards" hidden={tab !== 'cards'}>
            <CardsTab
              me={me}
              campaign={campaign}
              openId={openId}
              hideListOnPhone={!!detail}
              onOpen={(r) => void open(r)}
              onSearch={() => close(false)}
              registerRow={(id, el) => {
                if (el) rowButtons.current.set(id, el);
                else rowButtons.current.delete(id);
              }}
              trail={
                detail && (
                  <section aria-labelledby="card-trail-heading" className="space-y-3 rounded-xl border border-gray-200 bg-white p-3" data-testid="card-trail">
                    <div className="flex flex-wrap items-center gap-2">
                      <Button type="button" size="sm" variant="outline" className="min-h-11 lg:hidden" onClick={() => close(true)}>
                        <ArrowLeft className="w-4 h-4 mr-1" aria-hidden="true" />
                        Back to the list
                      </Button>
                      <h2 id="card-trail-heading" ref={detailHeading} tabIndex={-1} className="font-mono text-lg font-semibold text-gray-900 outline-none">
                        {detail.status === 'ready' ? detail.data.card.cardNumber : detail.row.cardNumber}
                      </h2>
                      <Button type="button" size="sm" variant="outline" className="ml-auto hidden lg:inline-flex" onClick={() => close(true)}>
                        Close
                      </Button>
                    </div>
                    {detail.status === 'loading' && <Loading label="Loading this card's history…" />}
                    {detail.status === 'error' && <ErrorBox message={detail.message} onRetry={() => void open(detail.row)} />}
                    {detail.status === 'ready' && <Trail data={detail.data} />}
                  </section>
                )
              }
            />
          </div>
          <div role="tabpanel" id="panel-actions" aria-labelledby="tab-actions" hidden={tab !== 'actions'}>
            {/* Loaded only once the tab is first opened (no feed query for people who never look at it). */}
            <ActionsTab me={me} campaign={campaign} active={tab === 'actions'} onOpenCard={openFromFeed} />
          </div>
        </>
      )}
    </div>
  );
}

// ── Cards tab ─────────────────────────────────────────────────────────────────────────────────────────────────

type ListState = { status: 'loading' } | { status: 'error'; message: string } | { status: 'ready'; page: CardHistoryPage; items: CardHistoryRow[]; total: number };

function CardsTab({
  me,
  campaign,
  openId,
  hideListOnPhone,
  onOpen,
  onSearch,
  registerRow,
  trail,
}: {
  me: ScratchMe;
  campaign: ScratchMeCampaign;
  openId: string | null;
  hideListOnPhone: boolean;
  onOpen: (r: CardRef) => void;
  onSearch: () => void;
  registerRow: (id: string, el: HTMLButtonElement | null) => void;
  trail: React.ReactNode;
}) {
  const sales = me.kind === 'SALES';
  const [draft, setDraft] = useState<CardHistoryFilters>({});
  const [filters, setFilters] = useState<CardHistoryFilters>({});
  const [list, setList] = useState<ListState>({ status: 'loading' });
  const [more, setMore] = useState<{ busy: boolean; error: string | null }>({ busy: false, error: null });
  const begin = useLatestRequest();

  const load = useCallback(async () => {
    const req = begin();
    setList({ status: 'loading' });
    setMore({ busy: false, error: null });
    const r = await cardHistoryApi.list(campaign.id, filters, null, req.signal);
    if (!req.isLatest()) return;
    if (!r.ok) return setList({ status: 'error', message: r.message });
    setList({ status: 'ready', page: r.data, items: r.data.items, total: r.data.total ?? r.data.items.length });
    // A search that finds exactly one card opens its trail straight away (the usual "look up this card" case).
    if (filters.q?.trim() && r.data.items.length === 1 && !r.data.nextCursor) onOpen(r.data.items[0]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [campaign.id, filters, begin]);
  useEffect(() => {
    void load();
  }, [load]);

  const loadMore = async () => {
    if (list.status !== 'ready' || !list.page.nextCursor) return;
    const req = begin();
    setMore({ busy: true, error: null });
    const r = await cardHistoryApi.list(campaign.id, filters, list.page.nextCursor, req.signal);
    if (!req.isLatest()) return;
    if (!r.ok) return setMore({ busy: false, error: r.message });
    // `total` comes with the first page only — keep it.
    setList((s) => (s.status === 'ready' ? { status: 'ready', page: r.data, items: appendUnique(s.items, r.data.items, (i) => i.id), total: s.total } : s));
    setMore({ busy: false, error: null });
  };

  const apply = (e?: React.FormEvent) => {
    e?.preventDefault();
    onSearch();
    setFilters({ ...draft, q: draft.q?.trim() || undefined });
  };
  const clear = () => {
    onSearch();
    setDraft({});
    setFilters({});
  };
  const filtered = !!(filters.q?.trim() || filters.clubId || filters.stage);
  const countText =
    list.status === 'ready'
      ? `${list.total.toLocaleString('en-IN')} card${list.total === 1 ? '' : 's'}${list.total > 0 ? ` · showing ${list.items.length.toLocaleString('en-IN')} · sorted by card number` : ''}`
      : '';

  return (
    <div className="space-y-4">
      <form onSubmit={apply} className="grid gap-3 rounded-xl border border-gray-200 bg-white p-3 sm:grid-cols-2 lg:grid-cols-4" aria-label="Search cards" role="search">
        <label className="flex flex-col text-xs text-gray-600 sm:col-span-2">
          {SEARCH_LABEL}
          <input type="search" className={INPUT} value={draft.q ?? ''} onChange={(e) => setDraft((d) => ({ ...d, q: e.target.value }))} />
        </label>
        <label className="flex flex-col text-xs text-gray-600">
          Club
          <select className={INPUT} value={draft.clubId ?? ''} onChange={(e) => setDraft((d) => ({ ...d, clubId: e.target.value }))}>
            <option value="">Any</option>
            {campaign.clubs.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col text-xs text-gray-600">
          Where the card is now
          <select className={INPUT} value={draft.stage ?? ''} onChange={(e) => setDraft((d) => ({ ...d, stage: e.target.value as CardStage | '' }))}>
            <option value="">Anywhere</option>
            {CARD_STAGES.map((s) => (
              <option key={s} value={s}>
                {stageLabel(s)}
              </option>
            ))}
          </select>
        </label>
        <div className="flex flex-wrap gap-2 sm:col-span-2 lg:col-span-4">
          <Button type="submit" size="sm" className="min-h-11 sm:min-h-0">
            <Search className="w-4 h-4 mr-1" aria-hidden="true" />
            Search
          </Button>
          <Button type="button" size="sm" variant="outline" className="min-h-11 sm:min-h-0" onClick={clear}>
            Clear
          </Button>
        </div>
      </form>

      <div className="grid gap-4 lg:grid-cols-2 lg:items-start">
        <section aria-label="Cards" className={`space-y-2 ${hideListOnPhone ? 'hidden lg:block' : ''}`}>
          {/* Always mounted, so screen readers hear every new count. */}
          <p className="text-sm text-gray-600" role="status" aria-live="polite" data-testid="card-count">
            {countText}
          </p>
          {list.status === 'loading' && <Loading label="Loading cards…" />}
          {list.status === 'error' && <ErrorBox message={list.message} onRetry={load} />}
          {list.status === 'ready' && (
            <>
              {list.items.length === 0 ? (
                <Card>
                  <CardContent className="py-6 text-sm text-gray-600">
                    {filtered
                      ? 'No cards match this search. Check the card number, or clear the filters. (Cards of a batch cancelled before the campaign went live are deleted and cannot be looked up.)'
                      : sales
                        ? 'No card has been with you or your team in this campaign yet.'
                        : 'No cards have been created in this campaign yet.'}
                  </CardContent>
                </Card>
              ) : (
                <ul className="space-y-2" aria-label="Card results">
                  {list.items.map((r) => (
                    <li key={r.id}>
                      <CardRowButton row={r} selected={openId === r.id} onOpen={() => onOpen(r)} buttonRef={(el) => registerRow(r.id, el)} />
                    </li>
                  ))}
                </ul>
              )}
              {more.error && <ErrorBox message={more.error} onRetry={() => void loadMore()} />}
              {list.page.nextCursor && (
                <Button variant="outline" size="sm" className="min-h-11 sm:min-h-0" onClick={() => void loadMore()} disabled={more.busy}>
                  {more.busy ? 'Loading…' : 'Load more'}
                </Button>
              )}
            </>
          )}
        </section>
        {trail}
      </div>
    </div>
  );
}

function whereNow(r: CardHistoryRow): string {
  if (r.otherTeam) return '';
  if (r.stage === 'HELD' && r.holder) return `With ${personLabel(r.holder)}`;
  if (r.outlet) return `Outlet ${outletListLabel(r.outlet.name, r.outlet.code)}${r.ref ? ` · ${r.ref}` : ''} · ${amountText(r, true)}`;
  return '';
}

function CardRowButton({ row, selected, onOpen, buttonRef }: { row: CardHistoryRow; selected: boolean; onOpen: () => void; buttonRef: (el: HTMLButtonElement | null) => void }) {
  const where = whereNow(row);
  return (
    <button
      type="button"
      ref={buttonRef}
      onClick={onOpen}
      aria-current={selected ? 'true' : undefined}
      data-testid={`card-${row.cardNumber}`}
      className={`w-full min-h-11 rounded-xl border px-3 py-3 text-left space-y-1 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${selected ? 'border-blue-400 bg-blue-50' : 'border-gray-200 bg-white hover:bg-gray-50'}`}
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="font-mono font-medium text-gray-900">{row.cardNumber}</span>
        <Badge variant={STAGE_TONE[row.stage] ?? 'default'}>{stageLabel(row.stage)}</Badge>
        <span className="text-xs text-gray-500">{row.club.name}</span>
      </div>
      {where && <div className="text-xs text-gray-600 break-words">{where}</div>}
      {row.lastChangedAt && <div className="text-xs text-gray-500">Last change {istDateTime(row.lastChangedAt)}</div>}
    </button>
  );
}

const DOT: Partial<Record<TrailEvent['type'], string>> = {
  REJECTED: 'bg-red-500',
  PAYMENT_FAILED: 'bg-red-500',
  PAYMENT_RETURNED: 'bg-red-500',
  PAID: 'bg-emerald-500',
  PAYMENT_CORRECTED: 'bg-emerald-500',
  APPROVED: 'bg-purple-500',
  SCRATCHED: 'bg-amber-500',
  OUTSIDE_TEAM: 'bg-gray-400',
  REDEMPTION_DELETED: 'bg-red-500',
  REDEMPTION_EDITED: 'bg-amber-500',
};

function Trail({ data }: { data: CardHistoryDetail }) {
  const c = data.card;
  return (
    <div className="space-y-3">
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
        <dt className="text-gray-500">Now</dt>
        <dd>
          <Badge variant={STAGE_TONE[c.stage] ?? 'default'}>{stageLabel(c.stage)}</Badge>
        </dd>
        <dt className="text-gray-500">Club</dt>
        <dd className="text-gray-900">{c.club.name}</dd>
        {c.holder && (
          <>
            <dt className="text-gray-500">Held by</dt>
            <dd className="text-gray-900 break-words">{personLabel(c.holder)}</dd>
          </>
        )}
        {c.outlet && (
          <>
            <dt className="text-gray-500">Outlet</dt>
            <dd className="text-gray-900 break-words">
              {outletListLabel(c.outlet.name, c.outlet.code)}
              {c.ref ? ` · ${c.ref}` : ''}
            </dd>
          </>
        )}
        {!c.otherTeam && (
          <>
            <dt className="text-gray-500">Amount</dt>
            <dd className="text-gray-900">{amountText(c)}</dd>
          </>
        )}
      </dl>
      {data.trail.length === 0 ? (
        <p className="text-sm text-gray-600">Nothing has been recorded for this card yet.</p>
      ) : (
        <ol className="relative ml-2 border-l border-gray-200 space-y-4" aria-label={`History of card ${c.cardNumber}, oldest first`}>
          {data.trail.map((e, i) => {
            const t = eventText(e, { internal: data.seesAmounts });
            return (
              <li key={`${e.type}-${e.at}-${i}`} className="ml-4" data-testid="trail-step">
                <span className={`absolute -left-1.5 mt-1.5 h-3 w-3 rounded-full border border-white ${DOT[e.type] ?? 'bg-blue-500'}`} aria-hidden="true" />
                <p className="text-sm font-medium text-gray-900">{t.title}</p>
                {/* OUTSIDE_TEAM carries no time of its own — none is shown (it would tell when another team acted). */}
                {!e.noTime && (
                  <p className="text-xs text-gray-500">
                    <time dateTime={e.at}>{whenLabel(e)}</time>
                    {e.by ? ` · by ${e.by}` : ''}
                  </p>
                )}
                {t.lines.map((l) => (
                  <p key={l} className="text-xs text-gray-700 break-words">
                    {l}
                  </p>
                ))}
              </li>
            );
          })}
        </ol>
      )}
      <p className="text-xs text-gray-500">
        {c.lastChangedAt ? `Last change ${istDateTime(c.lastChangedAt)}. ` : ''}Times are India time.
      </p>
    </div>
  );
}

// ── All actions tab ───────────────────────────────────────────────────────────────────────────────────────────

type FeedState = { status: 'idle' } | { status: 'loading' } | { status: 'error'; message: string } | { status: 'ready'; page: CardActionsPage; items: CardActionRow[] };

function ActionsTab({ me, campaign, active, onOpenCard }: { me: ScratchMe; campaign: ScratchMeCampaign; active: boolean; onOpenCard: (c: CardRef) => void }) {
  const sales = me.kind === 'SALES';
  // The Gifsy redemption fixes (Deleted / Edited by Gifsy) are offered only once the server lists them for this viewer.
  const [serverTypes, setServerTypes] = useState<CardActionType[] | null>(null);
  const baseTypes = sales ? CARD_ACTION_TYPES.filter((t) => t !== 'CREATED') : CARD_ACTION_TYPES;
  const types = [...baseTypes, ...GIFSY_FIX_ACTION_TYPES.filter((t) => serverTypes?.includes(t) && !baseTypes.includes(t))];
  const [draft, setDraft] = useState<CardActionFilters>({});
  const [filters, setFilters] = useState<CardActionFilters>({});
  const [feed, setFeed] = useState<FeedState>({ status: 'idle' });
  const [more, setMore] = useState<{ busy: boolean; error: string | null }>({ busy: false, error: null });
  const [started, setStarted] = useState(false);
  const begin = useLatestRequest();

  useEffect(() => {
    if (active) setStarted(true);
  }, [active]);

  const load = useCallback(async () => {
    const req = begin();
    setFeed({ status: 'loading' });
    setMore({ busy: false, error: null });
    const r = await cardHistoryApi.actions(campaign.id, filters, null, req.signal);
    if (!req.isLatest()) return;
    setFeed(r.ok ? { status: 'ready', page: r.data, items: r.data.items } : { status: 'error', message: r.message });
    if (r.ok && Array.isArray(r.data.types)) setServerTypes(r.data.types);
  }, [campaign.id, filters, begin]);
  useEffect(() => {
    if (started) void load();
  }, [load, started]);

  const loadMore = async () => {
    if (feed.status !== 'ready' || !feed.page.nextCursor) return;
    const req = begin();
    setMore({ busy: true, error: null });
    const r = await cardHistoryApi.actions(campaign.id, filters, feed.page.nextCursor, req.signal);
    if (!req.isLatest()) return;
    if (!r.ok) return setMore({ busy: false, error: r.message });
    setFeed((s) => (s.status === 'ready' ? { status: 'ready', page: r.data, items: appendUnique(s.items, r.data.items, (i) => i.key) } : s));
    setMore({ busy: false, error: null });
  };

  const set = (patch: Partial<CardActionFilters>) => setDraft((d) => ({ ...d, ...patch }));
  const dateError = draft.from && draft.to && draft.from > draft.to ? '“From” is after “To” — pick a From date on or before the To date.' : null;
  const apply = (e?: React.FormEvent) => {
    e?.preventDefault();
    if (dateError) return;
    setFilters({ ...draft });
  };
  const clear = () => {
    setDraft({});
    setFilters({});
  };
  const filtered = Object.values(filters).some((v) => v && String(v).trim());

  return (
    <div className="space-y-4">
      <form onSubmit={apply} className="grid gap-3 rounded-xl border border-gray-200 bg-white p-3 sm:grid-cols-2 lg:grid-cols-3" aria-label="Filter actions">
        <label className="flex flex-col text-xs text-gray-600">
          Action
          <select className={INPUT} value={draft.type ?? ''} onChange={(e) => set({ type: e.target.value as CardActionType | '' })}>
            <option value="">Every action</option>
            {types.map((t) => (
              <option key={t} value={t}>
                {actionLabel(t)}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col text-xs text-gray-600">
          Person (name or employee code)
          <input type="search" className={INPUT} value={draft.person ?? ''} onChange={(e) => set({ person: e.target.value })} />
        </label>
        <label className="flex flex-col text-xs text-gray-600">
          Card number
          <input type="search" className={INPUT} value={draft.card ?? ''} onChange={(e) => set({ card: e.target.value })} />
        </label>
        <label className="flex flex-col text-xs text-gray-600">
          Club
          <select className={INPUT} value={draft.clubId ?? ''} onChange={(e) => set({ clubId: e.target.value })}>
            <option value="">Any</option>
            {campaign.clubs.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col text-xs text-gray-600">
          From
          <input
            type="date"
            aria-invalid={dateError ? true : undefined}
            aria-describedby={dateError ? 'actions-date-error' : undefined}
            className={`${INPUT} ${dateError ? 'border-red-400' : ''}`}
            value={draft.from ?? ''}
            onChange={(e) => set({ from: e.target.value })}
          />
        </label>
        <label className="flex flex-col text-xs text-gray-600">
          To
          <input
            type="date"
            aria-invalid={dateError ? true : undefined}
            aria-describedby={dateError ? 'actions-date-error' : undefined}
            className={`${INPUT} ${dateError ? 'border-red-400' : ''}`}
            value={draft.to ?? ''}
            onChange={(e) => set({ to: e.target.value })}
          />
        </label>
        {dateError && (
          <p id="actions-date-error" role="alert" className="text-xs text-red-700 sm:col-span-2 lg:col-span-3">
            {dateError} Filters not applied.
          </p>
        )}
        <div className="flex flex-wrap gap-2 sm:col-span-2 lg:col-span-3">
          <Button type="submit" size="sm" className="min-h-11 sm:min-h-0">
            Apply filters
          </Button>
          <Button type="button" size="sm" variant="outline" className="min-h-11 sm:min-h-0" onClick={clear}>
            Clear
          </Button>
        </div>
      </form>

      <p className="text-sm text-gray-600" role="status" aria-live="polite" data-testid="actions-count">
        {feed.status === 'ready' && feed.items.length > 0
          ? `Showing ${feed.items.length.toLocaleString('en-IN')} action${feed.items.length === 1 ? '' : 's'}, newest first${feed.page.nextCursor ? ' — more below' : ''}.`
          : ''}
        {sales && feed.status === 'ready' ? ' Only actions that involve you or your team.' : ''}
      </p>
      {feed.status === 'loading' && <Loading label="Loading actions…" />}
      {feed.status === 'error' && <ErrorBox message={feed.message} onRetry={load} />}
      {feed.status === 'ready' &&
        (feed.items.length === 0 ? (
          <Card>
            <CardContent className="py-6 text-sm text-gray-600">
              {filtered ? 'No actions match these filters.' : sales ? 'No card has been with you or your team yet.' : 'Nothing has happened to any card in this campaign yet.'}
            </CardContent>
          </Card>
        ) : (
          <div className="rounded-xl border border-gray-200 bg-white">
            <div className="hidden lg:grid lg:grid-cols-[10rem_8rem_1fr_12rem_10rem] gap-3 border-b border-gray-200 px-3 py-2 text-xs font-medium text-gray-500" aria-hidden="true">
              <span>Card</span>
              <span>Action</span>
              <span>From → To</span>
              <span>Performed by</span>
              <span>Date &amp; time</span>
            </div>
            <ul aria-label="All actions, newest first" className="divide-y divide-gray-100">
              {feed.items.map((a) => (
                <li key={a.key} data-testid="action-row" className="grid gap-1 px-3 py-3 text-sm lg:grid-cols-[10rem_8rem_1fr_12rem_10rem] lg:gap-3">
                  <span>
                    <button
                      type="button"
                      className="min-h-11 lg:min-h-0 font-mono font-medium text-blue-700 underline-offset-2 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
                      onClick={() => onOpenCard(a.card)}
                    >
                      {a.card.cardNumber}
                    </button>
                    {a.club && <span className="ml-2 text-xs text-gray-500 lg:ml-0 lg:block">{a.club.name}</span>}
                  </span>
                  <span>
                    <Badge variant={a.type === 'REJECTED' || a.type === 'PAYMENT_FAILED' || a.type === 'PAYMENT_RETURNED' || a.type === 'REDEMPTION_DELETED' ? 'danger' : a.type === 'PAID' || a.type === 'PAYMENT_CORRECTED' ? 'success' : 'default'}>
                      {actionLabel(a.type)}
                    </Badge>
                  </span>
                  <span className="break-words text-gray-800">
                    <span className="lg:hidden text-xs text-gray-500">From → To: </span>
                    {fromTo(a)}
                    {a.utr ? <span className="block text-xs text-gray-500">{a.type === 'PAYMENT_RETURNED' ? 'Returned UTR' : 'UTR'} {a.utr}</span> : null}
                    {a.note ? (
                      <span className="block text-xs text-gray-700" data-testid="action-note">
                        {a.note}
                      </span>
                    ) : null}
                  </span>
                  <span className="break-words text-gray-700">
                    <span className="lg:hidden text-xs text-gray-500">By: </span>
                    {a.by ?? '—'}
                  </span>
                  <span className="text-gray-600">
                    <time dateTime={a.at}>{istDateTime(a.at)}</time>
                  </span>
                </li>
              ))}
            </ul>
          </div>
        ))}
      {more.error && <ErrorBox message={more.error} onRetry={() => void loadMore()} />}
      {feed.status === 'ready' && feed.page.nextCursor && (
        <Button variant="outline" size="sm" className="min-h-11 sm:min-h-0" onClick={() => void loadMore()} disabled={more.busy}>
          {more.busy ? 'Loading…' : 'Load more'}
        </Button>
      )}
    </div>
  );
}

function fromTo(a: CardActionRow): string {
  const from = a.from.kind === 'NONE' ? null : partyLabel(a.from);
  const to = a.to.kind === 'NONE' ? null : partyLabel(a.to);
  if (from && to) return `${from} → ${to}`;
  return from ?? to ?? '—';
}
