'use client';

/**
 * The outlets and winners lists: search, filters and paging, all kept in the address bar so a list can be shared, reloaded
 * and returned to with Back. On a phone each row is one block (name, then its details) with the status beside it; from
 * `md` up the same details are columns.
 */
import React, { Suspense, useId, useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { AlertTriangle } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { ErrorBox, Loading } from '../../../scratch/_components/scratch-shared';
import { listPath, listUrl, outletPath, summaryUrl, useLoad, type Load, type ListReply, type OutletIdentity, type SummaryReply } from '../_lib/results-api';
import { CLAIM_TEXT, count, DELIVERY_OPTIONS, noOutletsText, plural, readFilters, readPage, salesPersonText, toQuery, type Filters } from '../_lib/results-text';
import { CampaignHeader, Empty, ExcelDownload, LINK, Mobile } from './results-ui';

export interface Column<Row> {
  head: string;
  cell: (row: Row) => React.ReactNode;
}
interface ListProps<Row> {
  list: 'outlets' | 'winners';
  /** Shown as columns from `md` up, and under the outlet's name on a phone. */
  columns: Column<Row>[];
  /** Shown beside the name at every size. */
  status: Column<Row>;
}

export function ResultsList<Row extends OutletIdentity>(props: ListProps<Row>) {
  return (
    <Suspense fallback={<Loading label="Loading…" />}>
      <ListScreen {...props} />
    </Suspense>
  );
}

function ListScreen<Row extends OutletIdentity>({ list, columns, status }: ListProps<Row>) {
  const { campaignId } = useParams<{ campaignId: string }>();
  const params = useSearchParams();
  const router = useRouter();
  const filters = readFilters(params, list);
  const page = readPage(params);
  const filterQuery = toQuery(filters);
  const { load, retry } = useLoad<ListReply<Row>>(listUrl(campaignId, list, toQuery(filters, page)));
  // Names of the tiers and zones this person's outlets are in.
  const summary = useLoad<SummaryReply>(summaryUrl(campaignId));
  const reply = load.status === 'ready' ? load.data : undefined;
  // Both replies name the campaign: the heading stays while another page or filter loads.
  const head = reply ?? (summary.load.status === 'ready' ? summary.load.data : undefined);
  const noun =list === 'outlets' ? 'outlet' : 'winner';
  const go = (f: Filters) => router.push(listPath(campaignId, list, toQuery(f)), { scroll: false });

  let body: React.ReactNode = null;
  if (load.status === 'loading') body = <Loading label={`Loading ${list}…`} />;
  else if (load.status === 'error') body = <ErrorBox message={`Couldn't load the ${list}: ${load.message}`} onRetry={retry} />;
  else if (load.data.total === 0) {
    body = filterQuery ? (
      <Empty title={`No ${list} match your search and filters`}>
        <Button variant="outline" className="mt-2 min-h-11" onClick={() => go({})}>
          Clear search and filters
        </Button>
      </Empty>
    ) : (
      <Empty title={list === 'winners' && !load.data.scope.notice ? 'No winners yet' : noOutletsText(load.data.scope)} />
    );
  } else if (load.data.items.length === 0) {
    body = (
      <Empty title={`Page ${count(page)} is past the end of this list`}>
        <Link href={listPath(campaignId, list, filterQuery)} className={cn(LINK, 'inline-flex min-h-11 items-center')}>
          Go to the first page
        </Link>
      </Empty>
    );
  } else {
    const { items, total, limit } = load.data;
    const first = (page - 1) * limit + 1;
    body = (
      <>
        <p role="status" className="text-sm text-gray-600">
          Showing {count(first)} to {count(first + items.length - 1)} of {plural(total, noun)}
        </p>
        <div className="overflow-x-auto rounded-xl border border-gray-200 bg-white">
          <table className="w-full text-sm">
            <caption className="sr-only">{list === 'outlets' ? 'Outlets' : 'Winners'}</caption>
            <thead>
              <tr className="border-b border-gray-200 text-left text-xs font-medium text-gray-600">
                <th scope="col" className="px-3 py-2">
                  Outlet
                </th>
                {columns.map((c) => (
                  <th key={c.head} scope="col" className="hidden px-3 py-2 md:table-cell">
                    {c.head}
                  </th>
                ))}
                <th scope="col" className="px-3 py-2">
                  {status.head}
                </th>
              </tr>
            </thead>
            <tbody>
              {items.map((row) => (
                <tr key={row.entryId} className="border-b border-gray-100 align-top last:border-0">
                  <th scope="row" className="px-3 py-2 text-left font-normal">
                    <Link href={outletPath(campaignId, row.entryId, list, toQuery(filters, page))} className={cn(LINK, 'inline-block break-words py-1')}>
                      {row.name}
                    </Link>
                    <span className="block break-words text-xs text-gray-600">
                      {row.outletCode !== null && (
                        <>
                          ID {row.outletCode}
                          {row.mobileProblem === null && ' · '}
                        </>
                      )}
                      <Mobile outlet={row} className="inline-block py-1 hover:underline" />
                    </span>
                    <span className="mt-1 block space-y-0.5 text-xs text-gray-600 md:hidden">
                      {columns.map((c) => (
                        <span key={c.head} className="block break-words">
                          {c.head}: {c.cell(row)}
                        </span>
                      ))}
                    </span>
                  </th>
                  {columns.map((c) => (
                    <td key={c.head} className="hidden px-3 py-3 text-gray-700 md:table-cell">
                      {c.cell(row)}
                    </td>
                  ))}
                  <td className="w-2/5 break-words px-3 py-3 text-gray-900 md:w-auto">{status.cell(row)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <Pages page={page} pages={Math.ceil(total / limit)} href={(n) => listPath(campaignId, list, toQuery(filters, n))} />
      </>
    );
  }

  return (
    <div className="space-y-4">
      <CampaignHeader
        campaignId={campaignId}
        tab={list === 'outlets' ? 'Outlets' : 'Winners'}
        reply={head}
        actions={
          head && (
            <ExcelDownload
              // A finished or failed download belongs to the filters it was made with.
              key={filterQuery}
              campaign={head.campaign}
              scope={head.scope}
              // The file has an Outlets sheet too; from the winners list it holds the same outlets as the screen.
              query={toQuery(list === 'winners' ? { ...filters, won: 'yes' } : filters)}
              filtered={filterQuery !== ''}
            />
          )
        }
      />
      <FilterForm list={list} filters={filters} filterQuery={filterQuery} summary={summary.load} onRetryOptions={summary.retry} onApply={go} />
      {body}
    </div>
  );
}

function Pages({ page, pages, href }: { page: number; pages: number; href: (n: number) => string }) {
  if (pages <= 1) return null;
  const style = 'inline-flex min-h-11 items-center rounded-lg border border-gray-300 bg-white px-4 text-sm font-medium text-gray-700 hover:bg-gray-50';
  return (
    <nav aria-label="Pages" className="flex items-center justify-between gap-3">
      {page > 1 ? (
        <Link href={href(page - 1)} className={style}>
          Previous
        </Link>
      ) : (
        <span />
      )}
      <span className="text-sm text-gray-600">
        Page {count(page)} of {count(pages)}
      </span>
      {page < pages ? (
        <Link href={href(page + 1)} className={style}>
          Next
        </Link>
      ) : (
        <span />
      )}
    </nav>
  );
}

type Option = [value: string, label: string];
const CLAIM_OPTIONS: Option[] = [['WON,CHOSEN,SENT_BACK', 'Any unfinished claim'], ...Object.entries(CLAIM_TEXT)];
const FIELD = 'mt-1 min-h-11 w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900';

function FilterForm({
  list,
  filters,
  filterQuery,
  summary,
  onRetryOptions,
  onApply,
}: {
  list: 'outlets' | 'winners';
  filters: Filters;
  filterQuery: string;
  summary: Load<SummaryReply>;
  onRetryOptions: () => void;
  onApply: (f: Filters) => void;
}) {
  const [draft, setDraft] = useState<Filters>(filters);
  // Back, Clear or a link changed the address: show its filters. (Not a remount, which would lose the keyboard focus.)
  const [shownQuery, setShownQuery] = useState(filterQuery);
  if (shownQuery !== filterQuery) {
    setShownQuery(filterQuery);
    setDraft(filters);
  }
  const [open, setOpen] = useState(false);
  const moreId = useId();
  const set = (name: keyof Filters) => (value: string) => setDraft((d) => ({ ...d, [name]: value }));
  const active = Object.keys(filters).filter((name) => name !== 'q').length;
  const data = summary.status === 'ready' ? summary.data : undefined;
  const select = (name: keyof Filters, label: string, options: Option[], unlisted?: string) => (
    <Choice label={label} value={draft[name] ?? ''} options={options} unlisted={unlisted} onChange={set(name)} />
  );

  return (
    <form
      role="search"
      aria-label={`Search ${list}`}
      className="space-y-3 rounded-xl border border-gray-200 bg-white p-3"
      onSubmit={(e) => {
        e.preventDefault();
        const next: Filters = {};
        for (const [name, value] of Object.entries(draft) as [keyof Filters, string][]) if (value.trim()) next[name] = value.trim();
        onApply(next);
      }}
    >
      <label className="block text-xs text-gray-600">
        Outlet name, outlet ID or mobile
        <input type="search" maxLength={100} className={FIELD} value={draft.q ?? ''} onChange={(e) => set('q')(e.target.value)} />
      </label>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={moreId}
        onClick={() => setOpen((o) => !o)}
        className="min-h-11 text-sm font-medium text-[var(--brand-primary)] underline md:hidden"
      >
        {open ? 'Hide filters' : active ? `Show filters (${active} in use)` : 'Show filters'}
      </button>
      <div id={moreId} className={cn('grid-cols-2 gap-3 md:grid lg:grid-cols-4', open ? 'grid' : 'hidden')}>
        {select('tierId', 'Tier', (data?.byTier ?? []).map((t): Option => [t.tierId, t.tierName]), 'Chosen tier')}
        {select('zone', 'Zone', (data?.byZone ?? []).map((z): Option => [z.zoneKey, z.zoneName]))}
        {list === 'outlets' && (
          <>
            {select('spins', 'Spins', [
              ['NOT_STARTED', 'Not spun yet'],
              ['UNUSED', 'Spins left'],
              ['FINISHED', 'No spins left'],
            ])}
            {select('won', 'Won a gift', [
              ['yes', 'Yes'],
              ['no', 'No'],
            ])}
          </>
        )}
        {select('claimStatus', 'Gift status', CLAIM_OPTIONS)}
        {select('fulfilmentStatus', 'Delivery', DELIVERY_OPTIONS)}
        {list === 'outlets' && data?.totals.notMappedToAnyone !== undefined && select('mapping', 'Sales person', [['none', 'Not mapped to anyone']])}
      </div>
      {summary.status === 'error' && (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-amber-900">
          <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>Couldn&apos;t load the tier and zone choices: {summary.message}</span>
          <Button size="sm" variant="outline" onClick={onRetryOptions} type="button">
            Load choices again
          </Button>
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" className="min-h-11">
          Apply
        </Button>
        {filterQuery && (
          <Button type="button" variant="outline" className="min-h-11" onClick={() => onApply({})}>
            Clear
          </Button>
        )}
      </div>
    </form>
  );
}

/** A value from the address that is not among the choices (still loading, or no longer there) stays visible. */
function Choice({ label, value, options, unlisted, onChange }: { label: string; value: string; options: Option[]; unlisted?: string; onChange: (v: string) => void }) {
  return (
    <label className="block min-w-0 text-xs text-gray-600">
      {label}
      <select className={FIELD} value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">Any</option>
        {value !== '' && !options.some(([v]) => v === value) && <option value={value}>{unlisted ?? value}</option>}
        {options.map(([v, text]) => (
          <option key={v} value={v}>
            {text}
          </option>
        ))}
      </select>
    </label>
  );
}

/** Columns both lists share. */
export const tierAndZone = <Row extends OutletIdentity>(): Column<Row> => ({ head: 'Tier and zone', cell: (r) => `${r.tier.name}, ${r.zoneName}` });
export const salesPerson = <Row extends OutletIdentity>(): Column<Row> => ({ head: 'Sales person', cell: (r) => salesPersonText(r.salesPerson) });
