/** Wheel claims in plain words, and the queue's address. A code this screen does not know is shown as it came. */
import { formatISTDate } from '@/lib/ist-date';
import { claimText, deliveryText, readPage } from '../../results/_lib/results-text';
import { VIEWS, type ClaimRow, type View } from './claims-api';

export const VIEW_TEXT: Record<View, { tab: string; todo: string; empty: string }> = {
  TO_CHECK: { tab: 'To check', todo: 'Compare the name, the PAN number and the PAN photo, then mark the details as checked or send them back.', empty: 'Nothing to check' },
  WAITING_OUTLET: { tab: 'Waiting for outlet', todo: 'The outlet still has to send or correct its details. You can also enter them here.', empty: 'No outlet is keeping us waiting' },
  TO_SEND: { tab: 'To send', todo: 'The details are checked. Send the gift, then record the courier and tracking number.', empty: 'No gift is waiting to be sent' },
  ON_THE_WAY: { tab: 'On the way', todo: 'Record when a parcel is delivered, or that the delivery failed.', empty: 'No parcel is on its way' },
  FAILED: { tab: 'Failed', todo: 'Find out where each parcel is and record if it came back or is lost. Then it can be sent again.', empty: 'No failed parcel needs a decision' },
  DELIVERED: { tab: 'Delivered', todo: 'Nothing to do.', empty: 'Nothing is delivered yet' },
  NO_GIFT_CHOSEN: { tab: 'No gift chosen', todo: 'The outlet has won and must still choose its gift before the campaign stops.', empty: 'Every winner has chosen a gift' },
  FORFEITED: { tab: 'Lost the gift', todo: 'Nothing to do: no gift was chosen before the campaign stopped.', empty: 'Nobody has lost a gift' },
  CANCELLED: { tab: 'Cancelled', todo: 'Nothing to do.', empty: 'No claim is cancelled' },
  ALL: { tab: 'All', todo: 'Every winner of this campaign.', empty: 'No winners yet' },
};

/** The one next step of a claim, for its row in the queue. */
export function nextStep(r: Pick<ClaimRow, 'claimStatus' | 'fulfilmentStatus' | 'recheckNeeded'>): string {
  if (r.recheckNeeded) return 'Check again: the details changed after the gift was sent';
  if (r.claimStatus === 'SUBMITTED') return 'Check the details';
  if (r.claimStatus !== 'CHECKED') return claimText(r.claimStatus);
  if (r.fulfilmentStatus === 'NOT_SENT') return 'Send the gift';
  if (r.fulfilmentStatus === 'DISPATCHED') return 'Record the delivery';
  return deliveryText(r);
}

/** "submitted 12 Jan 2027": since when it has been waiting. */
export function waitingSince(r: Pick<ClaimRow, 'claimStatus' | 'fulfilmentStatus' | 'wonAt' | 'submittedAt' | 'checkedAt' | 'dispatchedAt'>): string {
  const [what, at] =
    r.claimStatus === 'SUBMITTED'
      ? ['Submitted', r.submittedAt]
      : r.claimStatus !== 'CHECKED'
        ? ['Won', r.wonAt]
        : r.fulfilmentStatus === 'NOT_SENT'
          ? ['Checked', r.checkedAt]
          : ['Sent', r.dispatchedAt];
  return at ? `${what} on ${formatISTDate(at)}` : `Won on ${formatISTDate(r.wonAt)}`;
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

/**
 * The claim to open after `current`. `before` is the order of the list when `current` was opened, `now` the list after it was
 * dealt with. First the ones that followed it, then new ones, and only then the ones the person had passed over.
 */
export function nextClaim(current: string, before: readonly string[], now: readonly ClaimRow[]): ClaimRow | null {
  const others = now.filter((r) => r.winId !== current);
  const following = before.slice(before.indexOf(current) + 1);
  return others.find((r) => following.includes(r.winId)) ?? others.find((r) => !before.includes(r.winId)) ?? others[0] ?? null;
}
