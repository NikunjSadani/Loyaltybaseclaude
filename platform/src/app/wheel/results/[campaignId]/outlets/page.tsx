'use client';

/** /wheel/results/[campaignId]/outlets — every listed outlet this person may see. */
import { ResultsList, salesPerson, tierAndZone, type Column } from '../../_components/results-list';
import type { OutletRow } from '../../_lib/results-api';
import { claimText, count } from '../../_lib/results-text';

const COLUMNS: Column<OutletRow>[] = [
  tierAndZone(),
  salesPerson(),
  { head: 'Spins used', cell: (r) => `${count(r.spinsUsed)} of ${count(r.spinsTotal)} (${count(r.spinsUnused)} left)` },
];
const RESULT: Column<OutletRow> = {
  head: 'Result',
  cell: (r) => (
    <>
      {r.claimStatus ? claimText(r.claimStatus) : r.won ? 'Won' : 'Not won'}
      {r.prizeName && <span className="block text-xs text-gray-600">{r.prizeName}</span>}
    </>
  ),
};

export default function WheelOutletsPage() {
  return <ResultsList<OutletRow> list="outlets" columns={COLUMNS} status={RESULT} />;
}
