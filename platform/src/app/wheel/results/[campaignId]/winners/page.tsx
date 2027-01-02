'use client';

/** /wheel/results/[campaignId]/winners — the outlets that won, latest first, and how far each gift has got. */
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { formatISTDateTime } from '@/lib/ist-date';
import { ResultsList, salesPerson, tierAndZone, type Column } from '../../_components/results-list';
import { claimPaths } from '../../../claims/_lib/claims-api';
import { LINK } from '../../_components/results-ui';
import type { WinnerRow } from '../../_lib/results-api';
import { claimText, deliveryText, rupees } from '../../_lib/results-text';

const COLUMNS: Column<WinnerRow>[] = [
  tierAndZone(),
  salesPerson(),
  { head: 'Won on', cell: (r) => formatISTDateTime(r.wonAt) },
  {
    head: 'Gift',
    cell: (r) => (r.prizeName === null ? 'Not chosen' : r.prizeValuePaise == null ? r.prizeName : `${r.prizeName} (${rupees(r.prizeValuePaise)})`),
  },
  { head: 'Delivery', cell: (r) => deliveryText(r) },
];
const STATUS: Column<WinnerRow> = {
  head: 'Gift status',
  cell: (r) => (
    <>
      {claimText(r.claimStatus)}
      {r.recheckNeeded && <span className="block text-xs font-semibold text-amber-800">Re-check needed</span>}
      {/* Only Gifsy is sent this field, and only Gifsy can open a claim. */}
      {'panNumber' in r && <ClaimLink winId={r.winId} outlet={r.name} />}
    </>
  ),
};

function ClaimLink({ winId, outlet }: { winId: string; outlet: string }) {
  const { campaignId } = useParams<{ campaignId: string }>();
  return (
    <Link href={claimPaths.claim(campaignId, winId, 'view=ALL')} aria-label={`Open the claim of ${outlet}`} className={`${LINK} block w-fit py-2 text-xs md:py-1`}>
      Open the claim
    </Link>
  );
}

export default function WheelWinnersPage() {
  return <ResultsList<WinnerRow> list="winners" columns={COLUMNS} status={STATUS} />;
}
