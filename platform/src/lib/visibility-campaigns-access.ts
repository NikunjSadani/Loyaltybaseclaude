'use client';

/**
 * Visibility campaigns — who sees what in the admin menu + the report's campaign filter (VISIBILITY-CAMPAIGNS-DESIGN.md
 * "Screens"):
 *   - the tenant switch: `isCampaignsOnFor` (lib/visibility-campaigns-gate — the ONE rule, same as the API's gates),
 *   - the menu entries VISIBILITY_CAMPAIGNS_ROUTE (CLIENT_ADMIN) and VISIBILITY_AUDIT_ROUTE (CLIENT_ADMIN + an MIS_USER
 *     the server says may audit — GET /v1/visibility/audit/me, the same gate every audit route runs),
 *   - the campaign list behind the report's campaign filter.
 *
 * Switch off (Bajaj and every other tenant): no menu entry, no request, no filter.
 */
import { useEffect, useState } from 'react';
import { api } from '@/lib/api-client';
import { getCached, FEATURES_TTL_MS } from '@/lib/session-cache';
import type { CampaignOption } from '@/lib/visibility-campaigns-shared';

export type { CampaignOption };

/** The auditor self-check (GET /v1/visibility/audit/me → `{ canAudit, role, reason? }`). */
export const AUDITOR_SELF_CHECK_URL = '/api/visibility/audit/me';

/**
 * Whether an MIS user may open the Visibility audit — the server's own answer (`canAudit`), cached 60 s per session
 * (the project's settings freshness rule). A failed read (network / 5xx / an unexpected 403) keeps the entry
 * (fail-open): the page then shows the server's own refusal, so a flaky read never silently hides an auditor's work.
 */
export async function checkAuditorAccess(): Promise<boolean> {
  const res = await getCached(
    AUDITOR_SELF_CHECK_URL,
    () => api.get<{ canAudit: boolean; role: string; reason?: string }>(AUDITOR_SELF_CHECK_URL, { background: true }),
    { shouldCache: (r) => r.success, ttlMs: FEATURES_TTL_MS },
  );
  if (res.success) return res.data?.canAudit === true;
  return true;
}

/**
 * Menu visibility for the two campaign entries. `campaigns` = CLIENT_ADMIN only, and only while the switch is ON
 * (`campaignsOn` — isCampaignsOnFor). `audit` = CLIENT_ADMIN, or an MIS_USER the self-check admits (false while it is
 * in flight — the entry appears when it lands), whenever the audit is available (`auditOn` — hasCampaignAuditFor: the
 * switch on OR campaign history; owner 2027-01-02 — the audit keeps running after a switch-off). `auditOn` defaults to
 * `campaignsOn`. Every other role (GIFSY_ADMIN uses the existing Gifsy screens, GIFSY_STAFF, sales …): neither.
 */
export function useVisibilityCampaignNav(
  role: string | null | undefined,
  campaignsOn: boolean,
  auditOn: boolean = campaignsOn,
): { campaigns: boolean; audit: boolean } {
  const isMis = role === 'MIS_USER';
  const auditAvailable = campaignsOn || auditOn;
  const [misAuditor, setMisAuditor] = useState(false);
  useEffect(() => {
    if (!auditAvailable || !isMis) { setMisAuditor(false); return; }
    let live = true;
    void checkAuditorAccess().then((ok) => { if (live) setMisAuditor(ok); });
    return () => { live = false; };
  }, [auditAvailable, isMis]);
  if (!auditAvailable) return { campaigns: false, audit: false };
  if (role === 'CLIENT_ADMIN') return { campaigns: campaignsOn, audit: true };
  if (isMis) return { campaigns: false, audit: misAuditor };
  return { campaigns: false, audit: false };
}

/** The most campaigns the filter lists (the API's page limit). */
export const CAMPAIGN_OPTIONS_LIMIT = 100;

/** GET /v1/visibility/campaigns (CLIENT_ADMIN / assumed GIFSY_ADMIN — the report's roles) — every status. */
export function listCampaignOptions() {
  return api.get<{ campaigns: CampaignOption[]; pagination: { total: number } }>(
    `/api/visibility/campaigns?limit=${CAMPAIGN_OPTIONS_LIMIT}`,
  );
}
