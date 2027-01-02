/** Wheel results — every status and figure in plain words. All dates and times are India time. */
import { formatISTDateTime } from '@/lib/ist-date';
import type { Campaign, CampaignState, Claim, ClaimStatus, DeliveryStatus, OutletIdentity, Scope } from './results-api';

/** A code this version of the screen does not know is shown as it came, never dropped or guessed. */
const say = (words: Record<string, string>, code: string): string => (Object.hasOwn(words, code) ? words[code] : code);

export const CLAIM_TEXT: Record<ClaimStatus, string> = {
  WON: 'Won, gift not chosen yet',
  CHOSEN: 'Gift chosen, details not submitted yet',
  SUBMITTED: 'Details submitted, waiting for Gifsy to check',
  CHECKED: 'Details checked by Gifsy',
  SENT_BACK: 'Sent back, details need correcting',
  FORFEITED: 'Lost the gift: not chosen before the campaign closed',
  CANCELLED: 'Cancelled by Gifsy',
};
export const claimText = (s: ClaimStatus) => say(CLAIM_TEXT, s);

const DELIVERY_TEXT: Record<DeliveryStatus, string> = {
  NOT_SENT: 'Not sent yet',
  DISPATCHED: 'Sent, on its way',
  DELIVERED: 'Delivered',
  FAILED: 'Delivery failed',
};
export const DELIVERY_OPTIONS: [DeliveryStatus, string][] = [
  ['NOT_SENT', 'Not sent'],
  ['DISPATCHED', DELIVERY_TEXT.DISPATCHED],
  ['DELIVERED', DELIVERY_TEXT.DELIVERED],
  ['FAILED', DELIVERY_TEXT.FAILED],
];
/** A lost or cancelled gift that never left is not "not sent YET". */
export function deliveryText(c: Pick<Claim, 'claimStatus' | 'fulfilmentStatus'>): string {
  const over = c.claimStatus === 'FORFEITED' || c.claimStatus === 'CANCELLED';
  return over && c.fulfilmentStatus === 'NOT_SENT' ? 'No gift will be sent' : say(DELIVERY_TEXT, c.fulfilmentStatus);
}

export const parcelText = (outcome: string | null) => (outcome === null ? 'On its way' : say({ DELIVERED: 'Delivered', FAILED: 'Delivery failed' }, outcome));
export const failedParcelText = (v: string) => say({ RETURNED: 'Came back', LOST: 'Lost' }, v);
export const lossReasonText = (v: string) =>
  say(
    {
      ALREADY_WON: 'The outlet had already won, so this spin could not win',
      CAP_FULL: 'The winner limit for this tier and zone was reached',
      NO_STOCK: 'No free gift was left in this tier',
      CHANCE: 'Lost the draw',
    },
    v,
  );
export const doorText = (v: string) => say({ PORTAL: 'Partner app', LINK: 'Campaign link' }, v);
export const sourceText = (v: string) => say({ OUTLET: 'Entered by the outlet', GIFSY: 'Entered by Gifsy', KYC: 'Taken from the approved KYC' }, v);

export const STATE_TEXT: Record<CampaignState, string> = {
  LIVE: 'Live',
  PAUSED: 'Paused',
  MODULE_OFF: 'Paused',
  NOT_STARTED: 'Not started yet',
  STOPPED: 'Closed',
  DRAFT: 'Draft',
};
/** `closedAt` is set only when Gifsy closed the campaign; null means it simply reached its end date. */
export const stateText = (s: CampaignState, closedAt?: string | null) => (s === 'STOPPED' && closedAt === null ? 'Ended' : say(STATE_TEXT, s));

export function campaignDates(c: Pick<Campaign, 'startAt' | 'endAt' | 'closedAt'>): string {
  if (!c.startAt && !c.endAt) return 'Dates not set yet';
  const range = !c.startAt
    ? `Ends ${formatISTDateTime(c.endAt)}. Start date not set yet`
    : !c.endAt
      ? `Starts ${formatISTDateTime(c.startAt)}. End date not set yet`
      : `${formatISTDateTime(c.startAt)} to ${formatISTDateTime(c.endAt)}`;
  const early = c.closedAt && c.endAt && new Date(c.closedAt) < new Date(c.endAt);
  return early ? `${range}. Closed early on ${formatISTDateTime(c.closedAt)}` : range;
}

export const coversText = (s: Scope) =>
  s.covers === 'TEAM' ? 'Showing outlets of you and your team.' : s.covers === 'ZONE' ? 'Showing outlets in your zone.' : 'Showing all outlets.';

/** With a notice, the screen's header has already given the reason. */
export const noOutletsText = (s: Scope) =>
  s.notice ? 'No outlets to show' : s.covers === 'CLIENT' ? 'No outlets in this campaign yet' : s.covers === 'ZONE' ? 'No outlets of your zone are in this campaign' : 'No outlets of your team are in this campaign';

export const count =(n: number) => n.toLocaleString('en-IN');
export const plural = (n: number, one: string) => `${count(n)} ${one}${n === 1 ? '' : 's'}`;
export const percent = (bp: number) => `${(bp / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 })}%`;
/** The one money format of the wheel's results and setup screens: two decimals when there are paise, none when there are not. */
export const rupees = (paise: string | number) => {
  const digits = Number(paise) % 100 === 0 ? 0 : 2;
  return (Number(paise) / 100).toLocaleString('en-IN', { style: 'currency', currency: 'INR', minimumFractionDigits: digits, maximumFractionDigits: digits });
};
export const salesPersonText = (p: OutletIdentity['salesPerson']) => (p ? `${p.name} (${p.employeeCode})` : 'Not mapped to anyone');

/* ── Filters: the address bar uses the API's own names, so the address IS the query. ── */

export type FilterName = 'q' | 'tierId' | 'zone' | 'claimStatus' | 'fulfilmentStatus' | 'spins' | 'won' | 'mapping';
const SHARED: FilterName[] = ['q', 'tierId', 'zone', 'claimStatus', 'fulfilmentStatus'];
/** The winners API refuses the outlet-only filters. */
export const LIST_FILTERS: Record<'outlets' | 'winners', FilterName[]> = { outlets: [...SHARED, 'spins', 'won', 'mapping'], winners: SHARED };
export type Filters = Partial<Record<FilterName, string>>;

export function readFilters(params: { get(name: string): string | null }, list: 'outlets' | 'winners'): Filters {
  const f: Filters = {};
  for (const name of LIST_FILTERS[list]) {
    const value = params.get(name)?.trim();
    if (value) f[name] = value;
  }
  return f;
}

export function readPage(params: { get(name: string): string | null }): number {
  const raw = params.get('page') ?? '';
  return /^[1-9]\d{0,4}$/.test(raw) ? Number(raw) : 1;
}

/** Page 1 is left out, so an address stays short and equal lists have equal addresses. */
export function toQuery(filters: Filters, page = 1): string {
  const p = new URLSearchParams();
  for (const [name, value] of Object.entries(filters)) if (value) p.set(name, value);
  if (page > 1) p.set('page', String(page));
  return p.toString();
}
