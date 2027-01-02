/**
 * Visibility campaigns — the ONE home of what the campaign screens (lane A), the audit screens (lane B) and the sales /
 * report / nav pieces (lane C) share: month wording, the `/v1 → /api` view-path rule, and the small shapes they all
 * read. No API client import, so the sales bundle can use it too.
 *
 * Month wording mirrors api/src/visibility/campaigns/campaigns.contract.ts (`formatCampaignMonth` /
 * `formatCampaignMonthRange`: "January 2027", "January 2027 – March 2027") so a screen never words a month differently
 * from the server's own messages.
 */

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

/**
 * WHERE a duplicate photo was used before (owner sign-off 2027-01-01): "<outletCode> · <stream> · <month> (<windowKey>)".
 * The month comes from the windowKey's 'YYYY-MM' prefix (monthly '2027-01' and period '2026-07-P1' keys alike); a key
 * with no month prefix shows once (never "X (X)"). Callers keep their legacy wording when `stream` is absent (Bajaj
 * payloads carry no stream).
 */
export function formatDuplicateWhere(d: { outletCode: string; windowKey: string; stream: string }): string {
  const prefix = d.windowKey.slice(0, 7);
  const month = formatCampaignMonth(prefix);
  const when = month === prefix ? d.windowKey : `${month} (${d.windowKey})`;
  return `${d.outletCode} · ${d.stream} · ${when}`;
}

/** 'January 2027 – March 2027'; a single month reads as that month only (api formatCampaignMonthRange). */
export function formatCampaignMonthRange(fromMonth: string, toMonth: string): string {
  return fromMonth === toMonth
    ? formatCampaignMonth(fromMonth)
    : `${formatCampaignMonth(fromMonth)} – ${formatCampaignMonth(toMonth)}`;
}

/** A count in Indian digit grouping (1,23,456) — every campaign / audit / sales-campaign number goes through this. */
export function formatCampaignCount(n: number | null | undefined): string {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '0';
  return n.toLocaleString('en-IN');
}

/** An ISO instant as an IST date + time ("1 Jan 2027, 2:05 pm IST"); bad input → '—'. */
export function formatCampaignIstDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const s = d.toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  });
  return `${s} IST`;
}

/** Backend view paths are `/v1/…`; the browser calls the same-origin `/api/…` proxy. Idempotent. */
export function toBrowserPath(p: string): string {
  return p.replace(/^\/v1\//, '/api/');
}

/** Who did something (api ActorRef). */
export interface ActorRef {
  id: string;
  name: string | null;
  role: string | null;
}

/**
 * Campaign-filter value for the STANDING outlets / captures (the tenant's normal visibility scope, no campaign) —
 * sent as `campaignId=STANDING` by the report and the audit queue. Campaigns are ADDITIVE (owner 2027-01-01).
 */
export const STANDING_CAMPAIGN_FILTER = 'STANDING';
/** Its option label in both Campaign filters. */
export const STANDING_CAMPAIGN_OPTION_LABEL = 'Standing (no campaign)';

/** One campaign as a filter lists it (report filter, audit queue filter). */
export interface CampaignOption {
  id: string;
  name: string;
  startMonth: string;
  endMonth: string;
  status: string;
  statusLabel: string;
}
