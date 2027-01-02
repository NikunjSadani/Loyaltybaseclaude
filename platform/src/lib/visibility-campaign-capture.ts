/**
 * Visibility campaigns — the SALES app side (VISIBILITY-CAMPAIGNS-DESIGN.md, "Scope + capture").
 *
 * Only ever used on a campaigns tenant (`visibilityConfig.campaigns === true`). Campaigns are ADDITIVE (owner
 * 2027-01-01): the tenant's STANDING outlets (its normal visibility scope) always stay in the rep's list, and a live
 * campaign ADDS its outlets for its months. TWO CAPTURE STREAMS (owner 2027-01-01): a standing outlet that is ALSO in a
 * live campaign is captured TWICE that month — a STANDING capture (tenant form) and a CAMPAIGN capture (campaign form) —
 * so it is listed twice: in the standing section AND under its campaign card, each row with its own status / capture.
 * The backend adds the campaign keys to the sales payloads ONLY when the switch is on
 * (api/src/visibility/visibility-capture.service.ts):
 *   - GET /v1/visibility/sales/eligible → one row PER STREAM: `campaign` (the live campaign card, or null = the standing
 *     stream, shown exactly like the plain list), `campaignId` (null = standing) and `rowKey` (`${outletId}` standing,
 *     `${outletId}:${campaignId}` campaign) — rows are keyed by rowKey, never by outletId alone (`salesRowKey`);
 *   - GET /v1/visibility/outlet/:id/status[?campaignId=] → that stream's status + `campaign`;
 *   - GET /v1/visibility/sales/form?outletId=[&campaignId=] → the campaign's form for a campaign row, else the tenant
 *     form (standing row); POST /capture carries `campaignId` only for a campaign row.
 * Switch off (Bajaj and every other tenant): none of these keys exist, so nothing here changes what those tenants see.
 *
 * Copy mirrors api/src/visibility/campaigns/campaigns.contract.ts (the FE cannot import the API package) — keep the
 * wording identical.
 */
import type { SalesEligibleOutlet, SalesEligibleResponse } from '@/lib/visibility-types';
import { toBrowserPath } from '@/lib/visibility-campaigns-shared';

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

/**
 * A sales eligible row on a campaigns tenant (the `campaign` key is present only when the switch is on). `campaign`
 * null = a STANDING outlet (the tenant's normal visibility scope).
 */
export type CampaignAwareOutlet = SalesEligibleOutlet & { campaign?: SalesCampaignCard | null };

/** GET /sales/eligible on a campaigns tenant. */
export type CampaignAwareEligible = Omit<SalesEligibleResponse, 'outlets'> & {
  outlets: CampaignAwareOutlet[];
};

/** True when the server sent the campaign key on this row/response (= the tenant has campaigns on). */
export function hasCampaignKey(row: object | null | undefined): boolean {
  return !!row && Object.prototype.hasOwnProperty.call(row, 'campaign');
}

/**
 * True when at least one row of the eligible response is in a live campaign — only then does the list group rows
 * under campaign cards. Standing-only (or switch off — Bajaj) → the plain list of before.
 */
export function hasCampaignRows(res: { outlets?: object[] } | null | undefined): boolean {
  return !!res && Array.isArray(res.outlets) && res.outlets.some((r) => !!(r as CampaignAwareOutlet).campaign);
}

// Month wording: lib/visibility-campaigns-shared (formatCampaignMonth / formatCampaignMonthRange — one copy).

/**
 * Browser-facing view URL of a campaign reference image: the backend's `/v1/…` path on the same-origin `/api/…` proxy
 * (the shared `toBrowserPath` rule).
 */
export function campaignImageUrl(img: { key: string; url: string }): string {
  if (typeof img.url === 'string' && img.url) return toBrowserPath(img.url);
  return `/api/visibility/captures/media?key=${encodeURIComponent(img.key)}`;
}

/**
 * Group the (already sorted) rows by their live campaign, keeping the row order inside each group. Campaign groups are
 * ordered by campaign name; the STANDING rows (no campaign) form a trailing `campaign: null` group.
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
