/** Wheel claims in plain words, and the queue's address. A code this screen does not know is shown as it came. */
import { formatISTDate } from '@/lib/ist-date';
import { claimText, deliveryText, readPage } from '../../results/_lib/results-text';
import { VIEWS, type ClaimRow, type View } from './claims-api';

export const VIEW_TEXT: Record<View, { tab: string; todo: string; empty: string }> = {
  TO_CHECK: { tab: 'To check', todo: 'Compare the name, the PAN number and the PAN photo, then mark the details as checked or send them back.', empty: 'Nothing to check' },
  WAITING_OUTLET: { tab: 'Waiting for outlet', todo: 'The outlet still has to send or correct its details. You can also enter them here.', empty: 'No outlet is keeping us waiting' },
  TO_SEND: { tab: 'To send', todo: 'The details are checked. Send the gift, then record the courier and tracking number.', empty: 'No gift is waiting to be sent' },
  ON_THE_WAY: { tab: 'On the way', todo: 'Record when a parcel is delivered, or that the delivery failed. A parcel whose details must be checked again is under "To check".', empty: 'No parcel is on its way' },
  FAILED: { tab: 'Failed', todo: 'Find out where each parcel is and record if it came back or is lost. It then moves to "To send", to be sent again.', empty: 'No failed parcel needs a decision' },
  DELIVERED: { tab: 'Delivered', todo: 'Nothing to do.', empty: 'Nothing is delivered yet' },
  NO_GIFT_CHOSEN: { tab: 'No gift chosen', todo: 'The outlet has won and must still choose its gift before the campaign stops.', empty: 'Every winner has chosen a gift' },
  FORFEITED: { tab: 'Lost the gift', todo: 'Nothing to do: no gift was chosen before the campaign stopped.', empty: 'Nobody has lost a gift' },
  CANCELLED: { tab: 'Cancelled', todo: 'Nothing to do.', empty: 'No claim is cancelled' },
  ALL: { tab: 'All', todo: 'Every winner of this campaign.', empty: 'No winners yet' },
};

const AFTER_STOP: Partial<Record<View, (typeof VIEW_TEXT)[View]>> = {
  WAITING_OUTLET: {
    tab: 'Gifsy must enter details',
    todo: 'The campaign has stopped, so the outlet can no longer send or correct its details. Only Gifsy can enter them now: open the claim and edit the details.',
    empty: 'No details are missing',
  },
};
export const viewText = (view: View, stopped: boolean) => (stopped && AFTER_STOP[view]) || VIEW_TEXT[view];

/** The one next step of a claim, for its row in the queue. `stopped` = the campaign is over, so the outlet can do nothing more. */
export function nextStep(r: Pick<ClaimRow, 'claimStatus' | 'fulfilmentStatus' | 'recheckNeeded' | 'mobileProblem' | 'failedParcel'>, stopped: boolean): string {
  if (r.recheckNeeded) return 'Check again: the details changed after the gift was sent';
  if (r.claimStatus === 'SUBMITTED') return 'Check the details';
  if ((r.claimStatus === 'CHOSEN' || r.claimStatus === 'SENT_BACK') && (stopped || r.mobileProblem !== null)) {
    return `${r.claimStatus === 'CHOSEN' ? 'Enter' : 'Correct'} the details here: ${stopped ? 'only Gifsy can after the stop' : 'the outlet cannot sign in'}`;
  }
  if (r.claimStatus !== 'CHECKED') return claimText(r.claimStatus);
  if (r.fulfilmentStatus === 'NOT_SENT') return 'Send the gift';
  if (r.fulfilmentStatus === 'DISPATCHED') return 'Record the outcome of the delivery';
  if (r.fulfilmentStatus === 'FAILED') {
    return r.failedParcel === 'RETURNED' ? 'Send the gift again: the parcel came back' : r.failedParcel === 'LOST' ? 'Send another unit: the parcel is lost' : 'Find out where the failed parcel is';
  }
  return deliveryText(r);
}

const SORTED_BY: Partial<Record<View, string>> = { TO_CHECK: 'Submitted', TO_SEND: 'Checked', ON_THE_WAY: 'Sent', FAILED: 'Failed' };
/** The date the list is sorted by, with what happened then. */
export function waitingText(r: Pick<ClaimRow, 'claimStatus' | 'waitingSince' | 'sentBackAt'>, view: View): string {
  const what = view === 'WAITING_OUTLET' ? (r.claimStatus === 'SENT_BACK' ? 'Sent back' : 'Gift chosen') : (SORTED_BY[view] ?? 'Won');
  const also = view !== 'WAITING_OUTLET' && r.sentBackAt ? `, sent back on ${formatISTDate(r.sentBackAt)}` : '';
  return `${what} on ${formatISTDate(r.waitingSince)}${also}`;
}

/* ── The queue's address. It also travels with a claim, so the way back and "next claim" use the same list. ── */

export interface QueueFilters {
  view: View;
  q: string;
  tierId: string;
  zone: string;
  page: number;
}
export const PAGE_SIZE = 25;

export function readQueue(params: { get(name: string): string | null }): QueueFilters {
  const text = (name: string, max: number) => (params.get(name) ?? '').trim().slice(0, max);
  const view = params.get('view');
  return { view: VIEWS.includes(view as View) ? (view as View) : 'TO_CHECK', q: text('q', 100), tierId: text('tierId', 64), zone: text('zone', 120), page: readPage(params) };
}

/** Page 1 and empty filters are left out. */
export function queueQuery(f: QueueFilters): string {
  const p = new URLSearchParams({ view: f.view });
  for (const name of ['q', 'tierId', 'zone'] as const) if (f[name]) p.set(name, f[name]);
  if (f.page > 1) p.set('page', String(f.page));
  return p.toString();
}
export const queueApiQuery = (f: QueueFilters): string => `${queueQuery(f)}&pageSize=${PAGE_SIZE}`;

/** Asks for the one claim after `winId` in this list. `since` = the `waitingSince` of its row, kept from before it was dealt with. */
export function afterQuery(f: QueueFilters, winId: string, since?: string): string {
  const p = new URLSearchParams(queueQuery({ ...f, page: 1 }));
  p.set('after', winId);
  if (since) p.set('afterSince', since);
  p.set('pageSize', '1');
  return p.toString();
}
/** The claim's own address carries that date, so the next claim is also found after a reload. */
export const claimQuery = (f: QueueFilters, r: Pick<ClaimRow, 'waitingSince'>): string => `${queueQuery(f)}&since=${encodeURIComponent(r.waitingSince)}`;
export const readSince = (params: { get(name: string): string | null }): string | undefined => {
  const since = params.get('since') ?? '';
  return /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(since) ? since : undefined;
};
