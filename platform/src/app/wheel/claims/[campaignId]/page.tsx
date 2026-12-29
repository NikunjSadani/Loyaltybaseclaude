'use client';

/**
 * /wheel/claims/[campaignId] — the claim queue. One view per kind of work, with its count; oldest waiting first. View, search,
 * filters and page are in the address, so Back and a shared link show the same list.
 */
import React, { useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { ErrorBox, Loading } from '../../../scratch/_components/scratch-shared';
import { Empty, LINK, Mobile, TableBox } from '../../results/_components/results-ui';
import { summaryUrl, useLoad, type SummaryReply } from '../../results/_lib/results-api';
import { count, plural } from '../../results/_lib/results-text';
import { failureText, PageButtons, SelectField, STACK, STACK_CELL, TextField } from '../../setup/_components/setup-ui';
import { useFetch } from '../../setup/_lib/hooks';
import { heldReason, isWaiting, kindText, messageState, WAITING_TEXT } from '../../setup/_lib/records-text';
import { ClaimsHeader } from '../_components/claims-ui';
import { claimPaths, claimsApi, VIEWS, type ClaimRow, type Queue, type View } from '../_lib/claims-api';
import { claimQuery, nextStep, PAGE_SIZE, queueApiQuery, queueQuery, readQueue, viewText, waitingText, type QueueFilters } from '../_lib/claims-text';

/** Someone at Gifsy has to do something about these. */
const WORK: readonly View[] = ['TO_CHECK', 'TO_SEND', 'FAILED'];

export default function ClaimQueuePage() {
  const { campaignId } = useParams<{ campaignId: string }>();
  const router = useRouter();
  const filters = readQueue(useSearchParams());
  const query = queueQuery(filters);
  const { load, retry } = useFetch(`${campaignId} ${query}`, () => claimsApi.queue(campaignId, queueApiQuery(filters)));
  // The heading and the views stay while another list loads. Counts belong to one search, so they go when that changes.
  const search = JSON.stringify([campaignId, filters.q, filters.tierId, filters.zone]);
  const [last, setLast] = useState<{ search: string; data: Queue } | null>(null);
  if (load.status === 'ready' && last?.data !== load.data) setLast({ search, data: load.data });
  const campaign = last?.data.campaign.id === campaignId ? last.data.campaign : undefined;
  const counts = last?.search === search ? last.data.counts : undefined;
  const go = (f: Partial<QueueFilters>) => router.push(claimPaths.queue(campaignId, queueQuery({ ...filters, page: 1, ...f })), { scroll: false });
  const stopped = campaign?.stopped ?? false;
  // After the stop, nobody but Gifsy can finish these.
  const work = (v: View) => WORK.includes(v) || (stopped && v === 'WAITING_OUTLET');
  const filtered = !!(filters.q || filters.tierId || filters.zone);

  return (
    <div className="space-y-4">
      <ClaimsHeader campaignId={campaignId} tab="Claims" campaign={campaign} />
      <SearchForm campaignId={campaignId} filters={filters} onApply={go} />
      <nav aria-label="Kinds of claims" className="flex flex-wrap gap-2">
        {VIEWS.map((v) => {
          const n = counts?.[v];
          return (
            <Link
              key={v}
              href={claimPaths.queue(campaignId, queueQuery({ ...filters, view: v, page: 1 }))}
              scroll={false}
              aria-current={v === filters.view ? 'page' : undefined}
              className={cn(
                'inline-flex min-h-11 items-center gap-1.5 rounded-full border px-3 text-sm',
                v === filters.view ? 'border-gray-900 bg-gray-900 text-white' : n && work(v) ? 'border-amber-400 bg-amber-50 font-semibold text-amber-900' : 'border-gray-300 bg-white text-gray-700',
              )}
            >
              {viewText(v, stopped).tab} {n !== undefined && <span className="tabular-nums">({count(n)})</span>}
            </Link>
          );
        })}
      </nav>
      <p className="text-sm text-gray-700">{viewText(filters.view, stopped).todo}</p>

      {load.status === 'loading' && <Loading label="Loading claims…" />}
      {load.status === 'error' && <ErrorBox message={`Couldn't load the claims: ${failureText(load.failure)}`} onRetry={retry} />}
      {load.status === 'ready' &&
        (load.data.total === 0 ? (
          <Empty title={filtered ? 'No claim here matches your search' : viewText(filters.view, stopped).empty}>
            {filtered && (
              <Button variant="outline" className="mt-2 min-h-11" onClick={() => go({ q: '', tierId: '', zone: '' })}>
                Clear the search
              </Button>
            )}
          </Empty>
        ) : load.data.items.length === 0 ? (
          <Empty title={`Page ${count(filters.page)} is past the end of this list`}>
            <Button variant="outline" className="mt-2 min-h-11" onClick={() => go({})}>
              Go to the first page
            </Button>
          </Empty>
        ) : (
          <>
            <p role="status" className="text-sm text-gray-600">
              {plural(load.data.total, 'claim')}, oldest first
            </p>
            <Rows campaignId={campaignId} filters={filters} stopped={stopped} items={load.data.items} />
            <PageButtons page={filters.page} pages={Math.ceil(load.data.total / PAGE_SIZE)} onPage={(page) => go({ page })} />
          </>
        ))}
    </div>
  );
}

function Rows({ campaignId, filters, stopped, items }: { campaignId: string; filters: QueueFilters; stopped: boolean; items: ClaimRow[] }) {
  return (
    <TableBox label="Claims">
      <table {...STACK.table}>
        <caption className="sr-only">Claims</caption>
        <thead {...STACK.head}>
          <tr role="row" className="border-b border-gray-200 text-left text-xs font-medium text-gray-600">
            {['Outlet', 'Next step', 'Gift', 'Tier and zone', 'Parcel'].map((h) => (
              <th key={h} scope="col" className="px-3 py-2">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody {...STACK.body}>
          {items.map((r) => (
            <tr key={r.winId} {...STACK.row}>
              <th scope="row" role="rowheader" className={cn(STACK_CELL, 'font-normal')}>
                <Link href={claimPaths.claim(campaignId, r.winId, claimQuery(filters, r))} className={cn(LINK, 'inline-block break-words py-2 md:py-1')}>
                  {r.outletName}
                </Link>
                <span className="block break-words text-xs text-gray-600">
                  {r.outletCode && `ID ${r.outletCode}${r.mobileProblem === null ? ' · ' : ''}`}
                  <Mobile outlet={{ name: r.outletName, mobile: r.mobile, mobileProblem: r.mobileProblem }} className="inline-block py-1 hover:underline" />
                </span>
              </th>
              <td role="cell" data-label="Next step" className={STACK_CELL}>
                <span className={r.recheckNeeded ? 'font-semibold text-amber-800' : 'font-medium text-gray-900'}>{nextStep(r, stopped)}</span>
                <span className="block text-xs text-gray-600">{waitingText(r, filters.view)}</span>
                {r.lastMessage && (r.lastMessage.status !== 'SENT' || r.lastMessage.deliveryStatus === 'FAILED') && (
                  <span className={cn('block text-xs', isWaiting(r.lastMessage) && !heldReason(r.lastMessage) ? 'text-gray-600' : 'font-medium text-amber-800')}>
                    Message &quot;{kindText(r.lastMessage.kind)}&quot;: {messageState(r.lastMessage)}
                    {isWaiting(r.lastMessage) && `. ${heldReason(r.lastMessage) ?? WAITING_TEXT}`}
                  </span>
                )}
              </td>
              <td role="cell" data-label="Gift" className={STACK_CELL}>
                {r.giftName ?? 'Not chosen'}
              </td>
              <td role="cell" data-label="Tier and zone" className={STACK_CELL}>
                {r.tierName}, {r.zoneName}
              </td>
              <td role="cell" data-label="Parcel" className={STACK_CELL}>
                {r.fulfilmentStatus === 'NOT_SENT' ? 'None' : [r.courier || 'No courier given', r.trackingNumber || 'no tracking number'].join(', ')}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </TableBox>
  );
}

function SearchForm({ campaignId, filters, onApply }: { campaignId: string; filters: QueueFilters; onApply: (f: Partial<QueueFilters>) => void }) {
  const summary = useLoad<SummaryReply>(summaryUrl(campaignId));
  const data = summary.load.status === 'ready' ? summary.load.data : undefined;
  const { q, tierId, zone } = filters;
  const [draft, setDraft] = useState({ q, tierId, zone });
  // Back, Clear or a link changed the address: show its values.
  const shown = JSON.stringify([q, tierId, zone]);
  const [seen, setSeen] = useState(shown);
  if (seen !== shown) {
    setSeen(shown);
    setDraft({ q, tierId, zone });
  }
  const set = (name: keyof typeof draft) => (value: string) => setDraft((d) => ({ ...d, [name]: value }));
  return (
    <form
      role="search"
      aria-label="Search claims"
      className="space-y-3 rounded-xl border border-gray-200 bg-white p-3"
      onSubmit={(e) => {
        e.preventDefault();
        onApply({ ...draft, q: draft.q.trim() });
      }}
    >
      <div className="grid grid-cols-2 items-end gap-3 md:grid-cols-[2fr_1fr_1fr_auto]">
        <TextField className="col-span-2 md:col-span-1" label="Outlet name, outlet ID or mobile" type="search" maxLength={100} value={draft.q} onChange={set('q')} />
        <SelectField label="Tier" empty="Any" value={draft.tierId} onChange={set('tierId')} options={(data?.byTier ?? []).map((t) => [t.tierId, t.tierName])} />
        <SelectField label="Zone" empty="Any" value={draft.zone} onChange={set('zone')} options={(data?.byZone ?? []).map((z) => [z.zoneKey, z.zoneName])} />
        <div className="col-span-2 flex gap-2 md:col-span-1">
          <Button type="submit" className="min-h-11">
            Search
          </Button>
          {(q || tierId || zone) && (
            <Button type="button" variant="outline" className="min-h-11" onClick={() => onApply({ q: '', tierId: '', zone: '' })}>
              Clear
            </Button>
          )}
        </div>
      </div>
      {summary.load.status === 'error' && <ErrorBox message={`Couldn't load the tier and zone choices: ${summary.load.message}`} onRetry={summary.retry} />}
    </form>
  );
}
