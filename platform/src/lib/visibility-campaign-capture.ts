/**
 * Visibility campaigns — the SALES app side (VISIBILITY-CAMPAIGNS-DESIGN.md, "Scope + capture").
 *
 * Only ever used on a campaigns tenant (`visibilityConfig.campaigns === true`). The backend adds the campaign keys to
 * the sales payloads ONLY when the switch is on (api/src/visibility/visibility-capture.service.ts):
 *   - GET /v1/visibility/sales/eligible → each outlet row gets `campaign` (the live campaign card, or null) and the
 *     response gets `notInCampaign` (team outlets in visibility scope but in no live campaign this month);
 *   - GET /v1/visibility/outlet/:id/status → `campaign`;
 *   - GET /v1/visibility/sales/form?outletId= → the outlet's live CAMPAIGN form (+ `campaignId`); the outlet is
 *     required on a campaigns tenant (400 without it).
 * Switch off (Bajaj and every other tenant): none of these keys exist, so nothing here changes what those tenants see.
 *
 * Copy mirrors api/src/visibility/campaigns/campaigns.contract.ts (the FE cannot import the API package) — keep the
 * wording identical.
 */
import type { SalesEligibleOutlet, SalesEligibleResponse } from '@/lib/visibility-types';

/** One live campaign as the sales app shows it (api `SalesCampaignCard`). */
export interface SalesCampaignCard {
  id: string;
  name: string;
  /** 'YYYY-MM', whole months, end inclusive. */
  startMonth: string;
  endMonth: string;
  instructions: string | null;
  /** Reference images: the media key + its auth-gated view path (`/v1/visibility/captures/media?key=…`). */
  sampleImages: Array<{ key: string; url: string }>;
}

/** A sales eligible row on a campaigns tenant (the `campaign` key is present only when the switch is on). */
export type CampaignAwareOutlet = SalesEligibleOutlet & { campaign?: SalesCampaignCard | null };

/** GET /sales/eligible on a campaigns tenant. */
export type CampaignAwareEligible = Omit<SalesEligibleResponse, 'outlets'> & {
  outlets: CampaignAwareOutlet[];
  /** Campaigns on only: team outlets in visibility scope that are in NO live campaign this month. */
  notInCampaign?: number;
};

/** True when the server sent the campaign key on this row/response (= the tenant has campaigns on). */
export function hasCampaignKey(row: object | null | undefined): boolean {
  return !!row && Object.prototype.hasOwnProperty.call(row, 'campaign');
}

/** True when the eligible response came from a campaigns tenant. */
export function isCampaignEligible(res: object | null | undefined): boolean {
  return !!res && Object.prototype.hasOwnProperty.call(res, 'notInCampaign');
}

const MONTHS_LONG = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

/** 'YYYY-MM' → 'January 2027' (api formatCampaignMonth); anything else unchanged. */
export function formatCampaignMonth(month: string): string {
  const m = /^(\d{4})-(\d{2})$/.exec(month);
  if (!m) return month;
  const i = Number(m[2]) - 1;
  return i >= 0 && i < 12 ? `${MONTHS_LONG[i]} ${m[1]}` : month;
}

/** 'January 2027 – March 2027'; a single month reads as that month only (api formatCampaignMonthRange). */
export function formatCampaignMonthRange(fromMonth: string, toMonth: string): string {
  return fromMonth === toMonth
    ? formatCampaignMonth(fromMonth)
    : `${formatCampaignMonth(fromMonth)} – ${formatCampaignMonth(toMonth)}`;
}

/** Sales banner (api notInCampaignBanner). */
export function notInCampaignBanner(count: number): string {
  return count === 1
    ? '1 outlet in your team is not in a campaign this month.'
    : `${count} outlets in your team are not in a campaign this month.`;
}

/**
 * Browser-facing view URL of a campaign reference image: the backend's `/v1/…` path on the same-origin `/api/…` proxy
 * (same rule as lib/visibility `rewriteMediaViewPath`; kept local so this file has no dependency on the API client).
 */
export function campaignImageUrl(img: { key: string; url: string }): string {
  if (typeof img.url === 'string' && img.url) return img.url.replace(/^\/v1\//, '/api/');
  return `/api/visibility/captures/media?key=${encodeURIComponent(img.key)}`;
}

/**
 * Group the (already sorted) rows by their live campaign, keeping the row order inside each group. Groups are ordered
 * by campaign name. A row without a campaign (should not happen — the server lists only campaign members) goes into
 * a trailing `campaign: null` group so it is never dropped.
 */
export function groupByCampaign<T extends CampaignAwareOutlet>(
  rows: T[],
): Array<{ campaign: SalesCampaignCard | null; rows: T[] }> {
  const groups = new Map<string, { campaign: SalesCampaignCard | null; rows: T[] }>();
  for (const r of rows) {
    const c = r.campaign ?? null;
    const key = c ? c.id : '';
    const g = groups.get(key);
    if (g) g.rows.push(r);
    else groups.set(key, { campaign: c, rows: [r] });
  }
  return [...groups.values()].sort((a, b) => {
    if (!a.campaign) return 1;
    if (!b.campaign) return -1;
    return a.campaign.name.localeCompare(b.campaign.name);
  });
}
