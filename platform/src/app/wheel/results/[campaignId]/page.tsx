'use client';

/** /wheel/results/[campaignId] — counts of one campaign, how far the claims are, and the split by tier and zone. */
import React, { useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { Card } from '@/components/ui/card';
import { cn } from '@/lib/utils';
import { ErrorBox, Loading } from '../../../scratch/_components/scratch-shared';
import { CaListDownload, CampaignHeader, Empty, ExcelDownload, LINK, TableBox } from '../_components/results-ui';
import { listPath, listUrl, summaryUrl, useLoad, type ClaimStatus, type Counts, type ListReply, type OutletRow, type SummaryReply } from '../_lib/results-api';
import { CLAIM_TEXT, count, noOutletsText, plural } from '../_lib/results-text';

const NOT_SPUN = 'spins=NOT_STARTED';

export default function WheelSummaryPage() {
  const { campaignId } = useParams<{ campaignId: string }>();
  const { load, retry } = useLoad<SummaryReply>(summaryUrl(campaignId));
  const reply = load.status === 'ready' ? load.data : undefined;
  return (
    <div className="space-y-5">
      <CampaignHeader
        campaignId={campaignId}
        tab="Summary"
        reply={reply}
        actions={
          reply && (
            <div className="flex w-full flex-col gap-4 sm:w-auto">
              <ExcelDownload campaign={reply.campaign} scope={reply.scope} query="" filtered={false} />
              <CaListDownload campaign={reply.campaign} />
            </div>
          )
        }
      />
      {load.status === 'loading' && <Loading label="Loading the summary…" />}
      {load.status === 'error' && <ErrorBox message={`Couldn't load the summary: ${load.message}`} onRetry={retry} />}
      {reply && <Summary reply={reply} campaignId={campaignId} />}
    </div>
  );
}

const CLAIM_ROWS: [keyof Counts, ClaimStatus][] = [
  ['notChosen', 'WON'],
  ['chosen', 'CHOSEN'],
  ['sentBack', 'SENT_BACK'],
  ['submitted', 'SUBMITTED'],
  ['checked', 'CHECKED'],
  ['forfeited', 'FORFEITED'],
  ['cancelled', 'CANCELLED'],
];

function Summary({ reply, campaignId }: { reply: SummaryReply; campaignId: string }) {
  const { totals, scope } = reply;
  if (totals.outletsListed === 0) return <Empty title={noOutletsText(scope)} />;
  const outlets = (query = '') => listPath(campaignId, 'outlets', query);
  return (
    <>
      <NotSpunYet campaignId={campaignId} />
      <ul aria-label="Totals" className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Tile label="Outlets listed" value={totals.outletsListed} href={outlets()} />
        <Tile label="Outlets that have spun" value={totals.outletsSpun} />
        <Tile label="Spins used" value={totals.spinsUsed} note={`of ${count(totals.spinsTotal)} given`} />
        <Tile label="Spins not used" value={totals.spinsUnused} href={outlets('spins=UNUSED')} />
        <Tile label="Winners" value={totals.wins} href={listPath(campaignId, 'winners')} />
        {totals.notMappedToAnyone !== undefined && <Tile label="Outlets not mapped to anyone" value={totals.notMappedToAnyone} href={outlets('mapping=none')} />}
      </ul>

      <section aria-labelledby="claims-heading" className="space-y-2">
        <h2 id="claims-heading" className="text-base font-semibold text-gray-900">
          Winners and their gifts
        </h2>
        {totals.wins === 0 ? (
          <p className="text-sm text-gray-600">No winners yet.</p>
        ) : (
          <Card>
            <ul className="divide-y divide-gray-100">
              {CLAIM_ROWS.map(([key, status]) => (
                <li key={key} className="flex min-h-11 items-center justify-between gap-3 px-4 py-2 text-sm">
                  {totals[key] > 0 ? (
                    <Link href={listPath(campaignId, 'winners', `claimStatus=${status}`)} className={LINK}>
                      {CLAIM_TEXT[status]}
                    </Link>
                  ) : (
                    <span className="text-gray-600">{CLAIM_TEXT[status]}</span>
                  )}
                  <span className="font-semibold tabular-nums text-gray-900">{count(totals[key])}</span>
                </li>
              ))}
            </ul>
          </Card>
        )}
      </section>

      <Breakdown reply={reply} />
    </>
  );
}

/**
 * The outlets to call. The number is the filtered list's own total, not a subtraction of the totals, so it is counted the
 * same way as the list it opens. The list can be opened even when the number could not be loaded.
 */
function NotSpunYet({ campaignId }: { campaignId: string }) {
  const { load, retry } = useLoad<ListReply<OutletRow>>(listUrl(campaignId, 'outlets', `${NOT_SPUN}&limit=1`));
  const none = load.status === 'ready' && load.data.total === 0;
  return (
    <div className="space-y-2">
      {none ? (
        <Card className="p-4 text-base font-semibold text-gray-900">Not spun yet: 0 outlets</Card>
      ) : (
        <Link
          href={listPath(campaignId, 'outlets', NOT_SPUN)}
          className="block rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand-primary)] focus-visible:ring-offset-2"
        >
          <Card className="flex min-h-11 items-center justify-between gap-3 p-4">
            <span className="text-base font-semibold text-gray-900">
              Not spun yet{load.status === 'ready' ? `: ${plural(load.data.total, 'outlet')}` : load.status === 'loading' ? ': counting…' : ''}
            </span>
            <span className="shrink-0 text-sm font-medium text-[var(--brand-primary)]">See the list →</span>
          </Card>
        </Link>
      )}
      {load.status === 'error' && <ErrorBox message={`Couldn't count the outlets that have not spun: ${load.message}`} onRetry={retry} />}
    </div>
  );
}

function Tile({ label, value, note, href }: { label: string; value: number; note?: string; href?: string }) {
  const card = (
    <Card className="h-full p-4">
      <span className="block text-sm text-gray-600">{label}</span>
      <span className="block text-2xl font-bold tabular-nums text-gray-900">{count(value)}</span>
      {note && <span className="block text-xs text-gray-500">{note}</span>}
    </Card>
  );
  return (
    <li>
      {href ? (
        <Link href={href} className="block h-full rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand-primary)] focus-visible:ring-offset-2">
          {card}
        </Link>
      ) : (
        card
      )}
    </li>
  );
}

const FIGURES: [keyof Counts, string][] = [
  ['outletsListed', 'Outlets'],
  ['outletsSpun', 'Have spun'],
  ['spinsTotal', 'Spins given'],
  ['spinsUsed', 'Spins used'],
  ['spinsUnused', 'Spins not used'],
  ['wins', 'Winners'],
  ['notChosen', 'Gift not chosen yet'],
  ['forfeited', 'Lost the gift'],
];
const SPLITS = ['Tier', 'Zone', 'Tier and zone'] as const;

function Breakdown({ reply }: { reply: SummaryReply }) {
  const [split, setSplit] = useState<(typeof SPLITS)[number]>('Tier');
  const rows: { key: string; names: string[]; counts: Counts }[] =
    split === 'Tier'
      ? reply.byTier.map((r) => ({ key: r.tierId, names: [r.tierName], counts: r }))
      : split === 'Zone'
        ? reply.byZone.map((r) => ({ key: r.zoneKey, names: [r.zoneName], counts: r }))
        : reply.byTierAndZone.map((r) => ({ key: `${r.tierId} ${r.zoneKey}`, names: [r.tierName, r.zoneName], counts: r }));
  const heads = split === 'Tier and zone' ? ['Tier', 'Zone'] : [split];
  return (
    <section aria-labelledby="split-heading" className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="split-heading" className="text-base font-semibold text-gray-900">
          Split by {split.toLowerCase()}
        </h2>
        <div role="group" aria-label="Split by" className="flex gap-1">
          {SPLITS.map((s) => (
            <button
              key={s}
              type="button"
              aria-pressed={s === split}
              onClick={() => setSplit(s)}
              className={cn('min-h-11 rounded-lg border px-3 text-sm', s === split ? 'border-gray-900 bg-gray-900 text-white' : 'border-gray-300 bg-white text-gray-700')}
            >
              {s}
            </button>
          ))}
        </div>
      </div>
      <TableBox label={`Results by ${split.toLowerCase()}`}>
        <table className="w-full text-sm">
          <caption className="sr-only">Results by {split.toLowerCase()}</caption>
          <thead>
            <tr className="border-b border-gray-200 text-left text-xs font-medium text-gray-600">
              {heads.map((h) => (
                <th key={h} scope="col" className="px-3 py-2">
                  {h}
                </th>
              ))}
              {FIGURES.map(([key, label]) => (
                <th key={key} scope="col" className="px-3 py-2 text-right">
                  {label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.key} className="border-b border-gray-100 last:border-0">
                {r.names.map((name, i) => (
                  <th key={i} scope="row" className="px-3 py-2 text-left font-medium text-gray-900">
                    {name}
                  </th>
                ))}
                {FIGURES.map(([key]) => (
                  <td key={key} className="px-3 py-2 text-right tabular-nums text-gray-700">
                    {count(r.counts[key])}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </TableBox>
    </section>
  );
}
