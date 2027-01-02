'use client';

/**
 * /wheel/results/[campaignId]/outlets/[entryId] — one outlet: its details, every spin, and how far its gift has got.
 * A line is drawn only for a field the API sent (`'field' in …`); a sent but empty one reads "Not given".
 */
import React, { Suspense } from 'react';
import Link from 'next/link';
import { useParams, useSearchParams } from 'next/navigation';
import { Card } from '@/components/ui/card';
import { formatISTDate, formatISTDateTime } from '@/lib/ist-date';
import { cn } from '@/lib/utils';
import { ErrorBox, Loading } from '../../../../../scratch/_components/scratch-shared';
import { claimPaths } from '../../../../claims/_lib/claims-api';
import { PanPhoto } from '../../../_components/pan-photo';
import { CampaignHeader, LINK, Mobile, TableBox } from '../../../_components/results-ui';
import { listPath, outletUrl, useLoad, type Claim, type Delivery, type OutletReply, type OutletRow, type Play } from '../../../_lib/results-api';
import {
  claimText,
  count,
  deliveryText,
  doorText,
  failedParcelText,
  lossReasonText,
  parcelText,
  percent,
  readFilters,
  readPage,
  rupees,
  salesPersonText,
  sourceText,
  toQuery,
} from '../../../_lib/results-text';

export default function WheelOutletPage() {
  return (
    <Suspense fallback={<Loading label="Loading the outlet…" />}>
      <OutletScreen />
    </Suspense>
  );
}

function OutletScreen() {
  const { campaignId, entryId } = useParams<{ campaignId: string; entryId: string }>();
  // The address carries the list this was opened from, with its search, filters and page.
  const params = useSearchParams();
  const list = params.get('from') === 'winners' ? 'winners' : 'outlets';
  const { load, retry } = useLoad<OutletReply>(outletUrl(campaignId, entryId));
  const reply = load.status === 'ready' ? load.data : undefined;
  return (
    <div className="space-y-5">
      <CampaignHeader campaignId={campaignId} tab={list === 'winners' ? 'Winners' : 'Outlets'} reply={reply} />
      <Link href={listPath(campaignId, list, toQuery(readFilters(params, list), readPage(params)))} className={cn(LINK, 'inline-flex min-h-11 items-center text-sm')}>
        ← Back to {list}
      </Link>
      {load.status === 'loading' && <Loading label="Loading the outlet…" />}
      {load.status === 'error' && <ErrorBox message={`Couldn't load this outlet: ${load.message}`} onRetry={retry} />}
      {reply && (
        <>
          <h2 className="break-words text-lg font-semibold text-gray-900">{reply.outlet.name}</h2>
          <OutletCard outlet={reply.outlet} />
          <GiftSection campaignId={campaignId} outlet={reply.outlet} claim={reply.claim} />
          <Plays plays={reply.plays} />
        </>
      )}
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section aria-label={title} className="space-y-2">
      <h3 className="text-base font-semibold text-gray-900">{title}</h3>
      {children}
    </section>
  );
}

const Lines = ({ children }: { children: React.ReactNode }) => <dl className="grid gap-x-6 gap-y-3 sm:grid-cols-2 lg:grid-cols-3">{children}</dl>;
function Line({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-gray-600">{label}</dt>
      <dd className="break-words text-sm text-gray-900">{children === null || children === undefined || children === '' ? 'Not given' : children}</dd>
    </div>
  );
}

function OutletCard({ outlet: o }: { outlet: OutletRow }) {
  return (
    <Section title="Outlet details">
      <Card className="p-4">
        <Lines>
          <Line label="Outlet ID">{o.outletCode}</Line>
          <Line label="Mobile">
            <Mobile outlet={o} className={LINK} />
          </Line>
          <Line label="Tier">{o.tier.name}</Line>
          <Line label="Zone">{o.zoneName}</Line>
          <Line label="State">{o.state}</Line>
          <Line label="Linked to a registered outlet">{o.linked ? 'Yes' : 'No'}</Line>
          <Line label="Sales person">
            {salesPersonText(o.salesPerson)}
            {o.salesPerson && (
              <span className="block text-xs text-gray-600">{o.salesPerson.mappedBy === 'OUTLET' ? 'From the outlet’s sales assignment' : 'From the employee code in the uploaded list'}</span>
            )}
          </Line>
          <Line label="Spins used">
            {count(o.spinsUsed)} of {count(o.spinsTotal)} ({count(o.spinsUnused)} left)
          </Line>
          {'email' in o && <Line label="Email">{o.email}</Line>}
          {'casesPurchased' in o && <Line label="Cases purchased">{o.casesPurchased == null ? null : count(o.casesPurchased)}</Line>}
          {'employeeCode' in o && <Line label="Employee code in the uploaded list">{o.employeeCode}</Line>}
          {'ownWinChanceBp' in o && <Line label="Own win chance">{o.ownWinChanceBp == null ? 'None set: the tier and zone chance is used' : percent(o.ownWinChanceBp)}</Line>}
          {o.forcedLosses !== undefined && <Line label="Spins lost because the outlet had already won">{count(o.forcedLosses)}</Line>}
        </Lines>
      </Card>
    </Section>
  );
}

function GiftSection({ campaignId, outlet, claim }: { campaignId: string; outlet: OutletRow; claim: OutletReply['claim'] }) {
  if (!claim) {
    return (
      <Section title="Gift">
        <p className="text-sm text-gray-600">This outlet has not won a gift.</p>
      </Section>
    );
  }
  const place = [claim.address, claim.city, claim.addressState, claim.pincode].filter(Boolean).join(', ');
  return (
    <>
      <Section title="Gift">
        <Card className="space-y-4 p-4">
          <div>
            <p className="text-base font-semibold text-gray-900">{claimText(claim.claimStatus)}</p>
            {claim.recheckNeeded && <p className="text-sm font-semibold text-amber-800">Re-check needed: the details changed after the gift was sent.</p>}
            {claim.sentBackReason && <p className="text-sm text-gray-700">Reason sent back: {claim.sentBackReason}</p>}
            {claim.cancelReason && <p className="text-sm text-gray-700">Reason cancelled: {claim.cancelReason}</p>}
            {/* Only Gifsy is sent this field, and only Gifsy can open a claim. */}
            {'panNumber' in claim && (
              <Link href={claimPaths.claim(campaignId, claim.winId, 'view=ALL')} className={cn(LINK, 'inline-flex min-h-11 items-center text-sm')}>
                Open the claim
              </Link>
            )}
          </div>
          <Lines>
            <Line label="Gift">{claim.prizeName ?? 'Not chosen'}</Line>
            {'prizeValuePaise' in claim && claim.prizeValuePaise != null && <Line label="Gift value">{rupees(claim.prizeValuePaise)}</Line>}
            <Line label="Delivery">{deliveryText(claim)}</Line>
            {'claimantName' in claim && <Line label="Winner's name">{claim.claimantName}</Line>}
            {'address' in claim && <Line label="Address">{place}</Line>}
            {'detailsSource' in claim && <Line label="Who gave the details">{claim.detailsSource ? sourceText(claim.detailsSource) : null}</Line>}
          </Lines>
          <Steps claim={claim} />
        </Card>
      </Section>
      {'panNumber' in claim && <PanSection campaignId={campaignId} outlet={outlet} claim={claim} />}
      {claim.deliveries.length > 0 && <Deliveries deliveries={claim.deliveries} />}
    </>
  );
}

/** Only what has happened, in the order it happened. */
function Steps({ claim: c }: { claim: Claim }) {
  const steps = (
    [
      ['Won', c.wonAt],
      ['Gift chosen', c.chosenAt],
      ['Details submitted', c.submittedAt],
      ['Sent back for correction', c.sentBackAt],
      ['Details checked', c.checkedAt],
      ['Cancelled', c.cancelledAt],
    ] as [string, string | null][]
  )
    .filter((s): s is [string, string] => s[1] !== null)
    .sort((a, b) => new Date(a[1]).getTime() - new Date(b[1]).getTime());
  return (
    <ol aria-label="What has happened so far" className="space-y-1 border-l-2 border-gray-200 pl-4 text-sm">
      {steps.map(([label, at]) => (
        <li key={label}>
          <span className="font-medium text-gray-900">{label}</span> <span className="text-gray-600">{formatISTDateTime(at)}</span>
        </li>
      ))}
    </ol>
  );
}

function PanSection({ campaignId, outlet, claim }: { campaignId: string; outlet: OutletRow; claim: Claim }) {
  // After the clean-up the fields are empty because they were deleted, not because nobody gave them.
  const none = claim.panRemovedAt ? 'Deleted' : null;
  return (
    <Section title="PAN details">
      <Card className="space-y-4 p-4">
        {claim.panRemovedAt && <p className="text-sm text-amber-900">The PAN details were deleted on {formatISTDateTime(claim.panRemovedAt)}, as the storage period was over.</p>}
        <Lines>
          <Line label="PAN number">{claim.panNumber ?? none}</Line>
          <Line label="Where the PAN came from">{claim.panSource ? sourceText(claim.panSource) : null}</Line>
          {!claim.hasPanPhoto && <Line label="PAN card photo">{none}</Line>}
        </Lines>
        {claim.hasPanPhoto && <PanPhoto key={claim.winId} campaignId={campaignId} winId={claim.winId} name={claim.claimantName || outlet.name} />}
      </Card>
    </Section>
  );
}

function Deliveries({ deliveries }: { deliveries: Delivery[] }) {
  return (
    <Section title="Parcels">
      <ol className="space-y-3">
        {deliveries.map((d) => (
          <li key={d.attemptNo}>
            <Card className="p-4">
              <Lines>
                <Line label="Parcel">{count(d.attemptNo)}</Line>
                <Line label="Status">
                  {parcelText(d.outcome)}
                  {d.outcomeAt && <span className="block text-xs text-gray-600">{formatISTDate(d.outcomeAt)}</span>}
                </Line>
                <Line label="Sent on">{formatISTDate(d.dispatchedAt)}</Line>
                <Line label="Courier">{d.courier}</Line>
                <Line label="Tracking number">{d.trackingNumber}</Line>
                {'failedParcel' in d && d.outcome === 'FAILED' && <Line label="What happened to the parcel">{d.failedParcel ? failedParcelText(d.failedParcel) : 'Not known yet'}</Line>}
                {d.outcomeNote && <Line label={d.outcome === 'FAILED' ? 'Why it failed' : 'Note'}>{d.outcomeNote}</Line>}
              </Lines>
            </Card>
          </li>
        ))}
      </ol>
    </Section>
  );
}

function Plays({ plays }: { plays: Play[] }) {
  if (plays.length === 0) {
    return (
      <Section title="Spins">
        <p className="text-sm text-gray-600">This outlet has not spun yet.</p>
      </Section>
    );
  }
  const extra: [head: string, cell: (p: Play) => React.ReactNode][] = [];
  if ('lossReason' in plays[0]) extra.push(['Why it lost', (p) => (p.lossReason ? lossReasonText(p.lossReason) : '')]);
  if ('winChanceBp' in plays[0]) extra.push(['Win chance used', (p) => (p.winChanceBp === undefined ? '' : percent(p.winChanceBp))]);
  if ('door' in plays[0]) extra.push(['Opened from', (p) => (p.door ? doorText(p.door) : '')]);
  return (
    <Section title="Spins">
      <TableBox label="Spin history">
        <table className="w-full text-sm">
          <caption className="sr-only">Spin history</caption>
          <thead>
            <tr className="border-b border-gray-200 text-left text-xs font-medium text-gray-600">
              {['Spin', 'Result', 'Time', ...extra.map(([head]) => head)].map((head) => (
                <th key={head} scope="col" className="px-3 py-2">
                  {head}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {plays.map((p) => (
              <tr key={p.spinNo} className="border-b border-gray-100 last:border-0">
                <th scope="row" className="px-3 py-2 text-left font-medium text-gray-900">
                  {count(p.spinNo)}
                </th>
                <td className="px-3 py-2 text-gray-900">{p.result === 'WIN' ? 'Won' : 'Did not win'}</td>
                <td className="px-3 py-2 text-gray-700">{formatISTDateTime(p.playedAt)}</td>
                {extra.map(([head, cell]) => (
                  <td key={head} className="px-3 py-2 text-gray-700">
                    {cell(p)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </TableBox>
    </Section>
  );
}
