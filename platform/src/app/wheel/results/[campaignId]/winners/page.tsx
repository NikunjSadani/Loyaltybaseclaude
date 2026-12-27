'use client';

/** /wheel/results/[campaignId]/winners — the outlets that won, latest first, and how far each gift has got. */
import { formatISTDateTime } from '@/lib/ist-date';
import { ResultsList, salesPerson, tierAndZone, type Column } from '../../_components/results-list';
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
    </>
  ),
};

export default function WheelWinnersPage() {
  return <ResultsList<WinnerRow> list="winners" columns={COLUMNS} status={STATUS} />;
}
