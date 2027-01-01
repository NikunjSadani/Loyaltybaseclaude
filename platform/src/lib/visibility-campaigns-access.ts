'use client';

/**
 * Visibility campaigns — who sees what (VISIBILITY-CAMPAIGNS-DESIGN.md "Screens"):
 *   - the tenant switch `visibilityConfig.campaigns` (GET /v1/settings, readable by every role of the tenant),
 *   - the admin menu entries /admin/visibility-campaigns (CLIENT_ADMIN) and /admin/visibility-audit (CLIENT_ADMIN +
 *     MIS_USER with a live Visibility Auditor grant),
 *   - the campaign list behind the report's campaign filter.
 *
 * Switch off (Bajaj and every other tenant): `isVisibilityCampaignsOn` is false → no menu entry, no request, no filter.
 */
import { useEffect, useState } from 'react';
import { api } from '@/lib/api-client';
import { getCached, FEATURES_TTL_MS } from '@/lib/session-cache';
import type { GifsySettings } from '@/types';

export const VISIBILITY_CAMPAIGNS_PATH = '/admin/visibility-campaigns';
export const VISIBILITY_AUDIT_PATH = '/admin/visibility-audit';

/**
 * The tenant has visibility campaigns on: visibility enabled, photo-approval mode, and the campaigns switch stored
 * true (the same three gates the API checks before every campaign / audit route).
 */
export function isVisibilityCampaignsOn(
  s: Pick<GifsySettings, 'visibilityEnabled' | 'visibilityCaptureMode' | 'visibilityConfig'> | null | undefined,
): boolean {
  if (!s || s.visibilityEnabled !== true) return false;
  if ((s.visibilityCaptureMode ?? 'PHOTO_APPROVAL') !== 'PHOTO_APPROVAL') return false;
  return s.visibilityConfig?.campaigns === true;
}

/** The auditor-access probe URL (the audit queue, one row). */
export const AUDITOR_PROBE_URL = '/api/visibility/audit/captures?limit=1';

/**
 * Whether an MIS user may open the Visibility audit. There is no "am I an auditor" read in the API, so this asks the
 * audit queue for one row: 200 = a live grant, 403 = no grant (or the switch went off) → no menu entry. Any other
 * failure (network / 5xx) keeps the entry (fail-open): the page itself then shows the server's own refusal, so a
 * flaky read never silently hides the auditor's work. Cached 60 s per session (the project's settings freshness rule).
 */
export async function probeAuditorAccess(): Promise<boolean> {
  const res = await getCached(
    AUDITOR_PROBE_URL,
    () => api.get<unknown>(AUDITOR_PROBE_URL, { background: true }),
    { shouldCache: (r) => r.success || r.status === 403, ttlMs: FEATURES_TTL_MS },
  );
  if (res.success) return true;
  return res.status !== 403;
}

/**
 * Menu visibility for the two campaign entries. `campaigns` = CLIENT_ADMIN only. `audit` = CLIENT_ADMIN, or an
 * MIS_USER whose probe says they hold a grant (false while the probe is in flight — the entry appears when it lands).
 * Every other role (GIFSY_ADMIN uses the existing Gifsy screens, GIFSY_STAFF, sales …): neither.
 */
export function useVisibilityCampaignNav(
  role: string | null | undefined,
  campaignsOn: boolean,
): { campaigns: boolean; audit: boolean } {
  const isMis = role === 'MIS_USER';
  const [misAuditor, setMisAuditor] = useState(false);
  useEffect(() => {
    if (!campaignsOn || !isMis) { setMisAuditor(false); return; }
    let live = true;
    void probeAuditorAccess().then((ok) => { if (live) setMisAuditor(ok); });
    return () => { live = false; };
  }, [campaignsOn, isMis]);
  if (!campaignsOn) return { campaigns: false, audit: false };
  if (role === 'CLIENT_ADMIN') return { campaigns: true, audit: true };
  if (isMis) return { campaigns: false, audit: misAuditor };
  return { campaigns: false, audit: false };
}

/** One campaign as the report filter lists it (a subset of the API CampaignDto). */
export interface CampaignOption {
  id: string;
  name: string;
  startMonth: string;
  endMonth: string;
  status: string;
  statusLabel: string;
}

/** The most campaigns the filter lists (the API's page limit). */
export const CAMPAIGN_OPTIONS_LIMIT = 100;

/** GET /v1/visibility/campaigns (CLIENT_ADMIN / assumed GIFSY_ADMIN) — every status, latest start month first. */
export function listCampaignOptions() {
  return api.get<{ campaigns: CampaignOption[]; pagination: { total: number } }>(
    `/api/visibility/campaigns?limit=${CAMPAIGN_OPTIONS_LIMIT}`,
  );
}
