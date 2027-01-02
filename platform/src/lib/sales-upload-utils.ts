/** "Last updated on …" for the sales figures on the partner dashboard. The date comes from the server. */

import { istDateKey } from './ist-date';

const MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];

/**
 * Formats the time the figures last changed as an IST calendar day:
 *   "Last updated on 7 Jun"       — same (IST) year
 *   "Last updated on 7 Jun 2025"  — another year
 *   ""                            — null / undefined / invalid → show nothing
 */
export function formatLastUpdated(date: Date | string | null | undefined): string {
  const key = istDateKey(date);
  if (!key) return '';
  const [year, month, day] = key.split('-');
  const label = `Last updated on ${Number(day)} ${MONTHS[Number(month) - 1]}`;
  return year === istDateKey(new Date()).slice(0, 4) ? label : `${label} ${year}`;
}
