'use client';

/**
 * /wheel/setup/[campaignId]/outlets — the outlet list, 50 at a time from the server, with search and filters in the address
 * bar. `?outlet=<id>` opens one outlet in place of the list; Back returns to the same page of the list.
 */
import React, { useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { ErrorBox, Loading } from '../../../../scratch/_components/scratch-shared';
import { Empty, LINK, TableBox } from '../../../results/_components/results-ui';
import { claimText, count, plural, readPage } from '../../../results/_lib/results-text';
import { CampaignScreen } from '../../_components/campaign-screen';
import { chanceText, EntryPanel } from '../../_components/entry-panel';
import { failureText, PageButtons, SelectField, STACK, STACK_CELL, TextField } from '../../_components/setup-ui';
import { nameKey } from '../../_lib/convert';
import { useFetch } from '../../_lib/hooks';
import { paths, setupApi, type Detail, type Entry } from '../../_lib/setup-api';

const FILTERS = ['q', 'tierId', 'zone', 'linked', 'won'] as const;
type Filters = Record<(typeof FILTERS)[number], string>;
const PAGE_SIZE = 50;

function toQuery(filters: Filters, page: number, outlet?: string): string {
  const p = new URLSearchParams();
  for (const name of FILTERS) if (filters[name].trim()) p.set(name, filters[name].trim());
  if (page > 1) p.set('page', String(page));
  if (outlet) p.set('outlet', outlet);
  return p.toString();
}
const apiQuery = (filters: Filters, page: number) => {
  const p = new URLSearchParams(toQuery(filters, 1));
  p.set('page', String(page));
  p.set('pageSize', String(PAGE_SIZE));
  return p.toString();
};

export default function SetupOutletsPage() {
  return <CampaignScreen tab="Outlets">{(store, stopped) => <Outlets detail={store.data} stopped={stopped} />}</CampaignScreen>;
}

function Outlets({ detail, stopped }: { detail: Detail; stopped: boolean }) {
  const params = useSearchParams();
  const campaignId = detail.campaign.id;
  const filters = Object.fromEntries(FILTERS.map((f) => [f, params.get(f) ?? ''])) as Filters;
  const page = readPage(params);
  const outletId = params.get('outlet');
  const [opened, setOpened] = useState<Entry | null>(null);

  if (outletId) {
    return (
      <div className="space-y-3">
        <Link href={paths.outlets(campaignId, toQuery(filters, page))} className={cn(LINK, 'inline-flex min-h-11 items-center text-sm')}>
          ← Back to the outlet list
        </Link>
        {opened?.id === outletId ? (
          <EntryPanel key={outletId} campaignId={campaignId} initial={opened} tiers={detail.tiers} stopped={stopped} />
        ) : (
          <OpenedFromAddress key={outletId} id={outletId} query={apiQuery(filters, page)} detail={detail} stopped={stopped} />
        )}
      </div>
    );
  }
  return <OutletList detail={detail} filters={filters} page={page} onOpen={setOpened} />;
}

/** The page was reloaded or shared: the outlet is on the page of the list that is in the same address. */
function OpenedFromAddress({ id, query, detail, stopped }: { id: string; query: string; detail: Detail; stopped: boolean }) {
  const { load, retry } = useFetch(query, () => setupApi.outlets(detail.campaign.id, query));
  if (load.status === 'loading') return <Loading label="Loading the outlet…" />;
  if (load.status === 'error') return <ErrorBox message={`Couldn't load the outlet: ${failureText(load.failure)}`} onRetry={retry} />;
  const entry = load.data.items.find((e) => e.id === id);
  if (!entry) return <Empty title="This outlet is no longer on that page of the list">Go back to the list and search for it.</Empty>;
  return <EntryPanel campaignId={detail.campaign.id} initial={entry} tiers={detail.tiers} stopped={stopped} />;
}

function OutletList({ detail, filters, page, onOpen }: { detail: Detail; filters: Filters; page: number; onOpen: (e: Entry) => void }) {
  const router = useRouter();
  const campaignId = detail.campaign.id;
  const query = apiQuery(filters, page);
  const { load, retry } = useFetch(query, () => setupApi.outlets(campaignId, query));
  const filtered = FILTERS.some((f) => filters[f]);
  const go = (f: Filters, n = 1) => router.push(paths.outlets(campaignId, toQuery(f, n)), { scroll: false });
  const clear = () => go({ q: '', tierId: '', zone: '', linked: '', won: '' });

  let body: React.ReactNode;
  if (load.status === 'loading') body = <Loading label="Loading outlets…" />;
  else if (load.status === 'error') body = <ErrorBox message={`Couldn't load the outlets: ${failureText(load.failure)}`} onRetry={retry} />;
  else if (load.data.total === 0) {
    body = filtered ? (
      <Empty title="No outlets match your search and filters">
        <Button variant="outline" className="mt-2 min-h-11" onClick={clear}>
          Clear search and filters
        </Button>
      </Empty>
    ) : (
      <Empty title="No outlets in this campaign yet">
        <Link href={paths.add(campaignId)} className={cn(LINK, 'inline-flex min-h-11 items-center')}>
          Add outlets
        </Link>
      </Empty>
    );
  } else if (load.data.items.length === 0) {
    body = (
      <Empty title={`Page ${count(page)} is past the end of this list`}>
        <Button variant="outline" className="mt-2 min-h-11" onClick={() => go(filters)}>
          Go to the first page
        </Button>
      </Empty>
    );
  } else {
    const { items, total } = load.data;
    const first = (page - 1) * PAGE_SIZE + 1;
    body = (
      <>
        <p role="status" className="text-sm text-gray-600">
          Showing {count(first)} to {count(first + items.length - 1)} of {plural(total, 'outlet')}
        </p>
        <TableBox label="Outlets">
          <table {...STACK.table}>
            <caption className="sr-only">Outlets</caption>
            <thead {...STACK.head}>
              <tr role="row" className="border-b border-gray-200 text-left text-xs font-medium text-gray-600">
                {['Outlet', 'Tier and zone', 'Spins used', 'Win chance', 'Registered outlet', 'Result'].map((h) => (
                  <th key={h} scope="col" className="px-3 py-2">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody {...STACK.body}>
              {items.map((e) => (
                <tr key={e.id} {...STACK.row}>
                  <th scope="row" role="rowheader" className={cn(STACK_CELL, 'font-normal')}>
                    <Link href={paths.outlets(campaignId, toQuery(filters, page, e.id))} onClick={() => onOpen(e)} className={cn(LINK, 'inline-block break-words py-1')}>
                      {e.name}
                    </Link>
                    <span className="block text-xs text-gray-600">
                      {e.outletCode && `ID ${e.outletCode} · `}
                      {e.mobile || 'No usable mobile'}
                    </span>
                    {e.mobileProblem && <span className="block text-xs font-medium text-amber-800">Cannot sign in: {e.mobileProblem}</span>}
                  </th>
                  <td role="cell" data-label="Tier and zone" className={STACK_CELL}>{e.tierName}, {e.zoneName}</td>
                  <td role="cell" data-label="Spins used" className={cn(STACK_CELL, 'whitespace-nowrap tabular-nums')}>{count(e.spinsUsed)} of {count(e.spinsTotal)}</td>
                  <td role="cell" data-label="Win chance" className={STACK_CELL}>{chanceText(e, detail.tiers)}</td>
                  <td role="cell" data-label="Registered outlet" className={STACK_CELL}>{e.linkedOutlet ? e.linkedOutlet.outletCode : 'Not linked'}</td>
                  <td role="cell" data-label="Result" className={STACK_CELL}>
                    {e.win ? claimText(e.win.claimStatus) : 'Not won'}
                    {e.win?.prizeName && <span className="block text-xs text-gray-600">{e.win.prizeName}</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableBox>
        <PageButtons page={page} pages={Math.ceil(total / PAGE_SIZE)} onPage={(n) => go(filters, n)} />
      </>
    );
  }

  return (
    <div className="space-y-4">
      <FilterForm key={toQuery(filters, 1)} detail={detail} filters={filters} filtered={filtered} onApply={go} onClear={clear} />
      {body}
    </div>
  );
}

function FilterForm({ detail, filters, filtered, onApply, onClear }: { detail: Detail; filters: Filters; filtered: boolean; onApply: (f: Filters) => void; onClear: () => void }) {
  const [v, setV] = useState(filters);
  const set = (name: keyof Filters) => (value: string) => setV((old) => ({ ...old, [name]: value }));
  // One line per zone, however it is spelled in each tier.
  const zones = [...new Map(detail.tiers.flatMap((t) => t.rules).map((r) => [nameKey(r.zoneName), r.zoneName])).values()].sort();
  return (
    <form
      role="search"
      aria-label="Search outlets"
      className="space-y-3 rounded-xl border border-gray-200 bg-white p-3"
      onSubmit={(e) => {
        e.preventDefault();
        onApply(v);
      }}
    >
      <TextField label="Outlet name, outlet ID or mobile" type="search" value={v.q} onChange={set('q')} maxLength={100} />
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <SelectField label="Tier" empty="Any" value={v.tierId} onChange={set('tierId')} options={detail.tiers.map((t) => [t.id, t.name])} />
        <SelectField label="Zone" empty="Any" value={v.zone} onChange={set('zone')} options={zones.map((z) => [z, z])} />
        <SelectField label="Registered outlet" empty="Any" value={v.linked} onChange={set('linked')} options={[['true', 'Linked'], ['false', 'Not linked']]} />
        <SelectField label="Won" empty="Any" value={v.won} onChange={set('won')} options={[['true', 'Yes'], ['false', 'No']]} />
      </div>
      <div className="flex gap-2">
        <Button type="submit" className="min-h-11">
          Apply
        </Button>
        {filtered && (
          <Button type="button" variant="outline" className="min-h-11" onClick={onClear}>
            Clear
          </Button>
        )}
      </div>
    </form>
  );
}
