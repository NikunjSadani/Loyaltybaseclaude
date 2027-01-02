/**
 * Wheel results — reply shapes and loading. The API (api/src/spin/results/results-rows.ts) decides which fields a person
 * receives; every field marked optional is simply ABSENT for the roles that may not have it. The screens therefore test
 * `'field' in row`, never the role, and say nothing about a field that did not come.
 */
import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api-client';

export type CampaignState = 'STOPPED' | 'DRAFT' | 'MODULE_OFF' | 'PAUSED' | 'NOT_STARTED' | 'LIVE';
export type ClaimStatus = 'WON' | 'CHOSEN' | 'SUBMITTED' | 'CHECKED' | 'SENT_BACK' | 'FORFEITED' | 'CANCELLED';
export type DeliveryStatus = 'NOT_SENT' | 'DISPATCHED' | 'DELIVERED' | 'FAILED';

export interface Campaign {
  id: string;
  code: string;
  name: string;
  startAt: string | null;
  endAt: string | null;
  closedAt: string | null;
  state: CampaignState;
}

/** Whose outlets these are; `notice` explains an unusable zone or a missing position. */
export interface Scope {
  covers: 'CLIENT' | 'TEAM' | 'ZONE';
  zone: { label: string; status: string } | null;
  notice: string | null;
}

export interface CampaignsReply {
  scope: Scope;
  campaigns: Campaign[];
}

export interface Counts {
  outletsListed: number;
  outletsSpun: number;
  spinsTotal: number;
  spinsUsed: number;
  spinsUnused: number;
  wins: number;
  notChosen: number;
  chosen: number;
  submitted: number;
  checked: number;
  sentBack: number;
  forfeited: number;
  cancelled: number;
}

export type TierRow = Counts & { tierId: string; tierName: string };
export type ZoneRow = Counts & { zoneKey: string; zoneName: string };

export interface SummaryReply {
  campaign: Campaign;
  scope: Scope;
  totals: Counts & { notMappedToAnyone?: number };
  byTier: TierRow[];
  byZone: ZoneRow[];
  byTierAndZone: (TierRow & ZoneRow)[];
}

export interface OutletIdentity {
  entryId: string;
  outletCode: string | null;
  name: string;
  /** The outlet's current number. Empty when the outlet cannot sign in; `mobileProblem` then says why. */
  mobile: string;
  mobileProblem: string | null;
  linked: boolean;
  tier: { id: string; name: string };
  zoneName: string;
  state: string | null;
  salesPerson: { id: string; name: string; employeeCode: string; mappedBy: 'OUTLET' | 'UPLOAD' } | null;
  email?: string | null;
  casesPurchased?: number | null;
}

export interface OutletRow extends OutletIdentity {
  spinsTotal: number;
  spinsUsed: number;
  spinsUnused: number;
  won: boolean;
  claimStatus: ClaimStatus | null;
  prizeName: string | null;
  fulfilmentStatus: DeliveryStatus | null;
  employeeCode?: string | null;
  ownWinChanceBp?: number | null;
  forcedLosses?: number;
}

export interface Claim {
  winId: string;
  claimStatus: ClaimStatus;
  fulfilmentStatus: DeliveryStatus;
  prizeName: string | null;
  wonAt: string;
  chosenAt: string | null;
  submittedAt: string | null;
  checkedAt: string | null;
  sentBackAt: string | null;
  sentBackReason: string | null;
  cancelledAt: string | null;
  cancelReason: string | null;
  /** Paise, as text (it is a big integer in the database). */
  prizeValuePaise?: string | null;
  claimantName?: string | null;
  address?: string | null;
  city?: string | null;
  addressState?: string | null;
  pincode?: string | null;
  panNumber?: string | null;
  hasPanPhoto?: boolean;
  panSource?: string | null;
  detailsSource?: string | null;
  panRemovedAt?: string | null;
  recheckNeeded?: boolean;
}

export type WinnerRow = OutletIdentity & Claim;

export interface Play {
  spinNo: number;
  result: 'WIN' | 'LOSE';
  playedAt: string;
  forcedLoss?: boolean;
  lossReason?: string | null;
  winChanceBp?: number;
  door?: string;
}

export interface Delivery {
  attemptNo: number;
  courier: string | null;
  trackingNumber: string | null;
  dispatchedAt: string;
  outcome: 'DELIVERED' | 'FAILED' | null;
  outcomeAt: string | null;
  outcomeNote?: string | null;
  failedParcel?: string | null;
}

export interface OutletReply {
  campaign: Campaign;
  scope: Scope;
  outlet: OutletRow;
  plays: Play[];
  claim: (Claim & { deliveries: Delivery[] }) | null;
}

export interface ListReply<Row> {
  campaign: Campaign;
  scope: Scope;
  total: number;
  page: number;
  limit: number;
  items: Row[];
}

const enc = encodeURIComponent;
const withQuery = (path: string, query: string) => (query ? `${path}?${query}` : path);
const campaignApi = (campaignId: string) => `/api/spin/results/campaigns/${enc(campaignId)}`;

export const CAMPAIGNS_URL = '/api/spin/results/campaigns';
export const summaryUrl = (campaignId: string) => `${campaignApi(campaignId)}/summary`;
export const listUrl = (campaignId: string, list: 'outlets' | 'winners', query: string) => withQuery(`${campaignApi(campaignId)}/${list}`, query);
export const outletUrl = (campaignId: string, entryId: string) => `${campaignApi(campaignId)}/outlets/${enc(entryId)}`;
export const exportUrl = (campaignId: string, query: string) => withQuery(`${campaignApi(campaignId)}/export.xlsx`, query);
/** The winners with PAN numbers, for the CA. Gifsy only; always the whole campaign. */
export const caWinnersUrl = (campaignId: string) => `${campaignApi(campaignId)}/ca-winners.xlsx`;
export const panPhotoLinkUrl = (campaignId: string, winId: string) => `${campaignApi(campaignId)}/winners/${enc(winId)}/pan-photo-link`;

/** The screens. */
const campaignPath = (campaignId: string) => `/wheel/results/${enc(campaignId)}`;
export const summaryPath = campaignPath;
export const listPath = (campaignId: string, list: 'outlets' | 'winners', query = '') => withQuery(`${campaignPath(campaignId)}/${list}`, query);
/** `query` is the address of the list it is opened from (filters and page), so the outlet's screen can lead back to it. */
export const outletPath = (campaignId: string, entryId: string, list: 'outlets' | 'winners', query = '') =>
  withQuery(`${campaignPath(campaignId)}/outlets/${enc(entryId)}`, [list === 'winners' ? 'from=winners' : '', query].filter(Boolean).join('&'));

/** The server's own words when it answered; a plain line when it could not be reached. */
export function failureText(r: { error: string; status?: number }): string {
  if (r.status === undefined) return 'The server could not be reached, or its reply was cut off. Check your connection and try again.';
  return r.error || `The server answered with error ${r.status}.`;
}

export type Load<T> = { status: 'loading' } | { status: 'error'; message: string } | { status: 'ready'; data: T };

/** Loads `url` (null = nothing to load yet). A reply to an earlier address or attempt is dropped, never shown. */
export function useLoad<T>(url: string | null): { load: Load<T>; retry: () => void } {
  const [attempt, setAttempt] = useState(0);
  const [answer, setAnswer] = useState<{ key: string; load: Load<T> } | null>(null);
  const key = `${attempt} ${url ?? ''}`;
  useEffect(() => {
    if (!url) return;
    let current = true;
    void api.get<T>(url).then((r) => {
      if (!current) return;
      let load: Load<T>;
      if (!r.success) load = { status: 'error', message: failureText(r) };
      else if (r.data == null) load = { status: 'error', message: 'The server sent an empty reply. Please try again.' };
      else load = { status: 'ready', data: r.data };
      setAnswer({ key, load });
    });
    return () => {
      current = false;
    };
  }, [key, url]);
  const retry = useCallback(() => setAttempt((a) => a + 1), []);
  return { load: answer?.key === key ? answer.load : { status: 'loading' }, retry };
}
