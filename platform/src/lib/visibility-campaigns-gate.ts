'use client';

/**
 * Whether the signed-in tenant has Visibility CAMPAIGNS on (VISIBILITY-CAMPAIGNS-DESIGN.md "Switch").
 *
 * The SAME rule the backend uses to admit any /v1/visibility/campaigns/* call: visibility enabled + PHOTO_APPROVAL
 * capture mode + `visibilityConfig.campaigns === true` (strict). Anything else — absent, false, malformed, amount-upload
 * mode, or settings not applied yet (hydration) — is OFF, so a tenant without the switch (Bajaj) sees no campaign
 * screen, tab or nav entry. The ONLY copy of this rule on the FE: the admin nav, the report filter and the sales capture
 * sheet all import `isCampaignsOnFor` / `useVisibilityCampaignsOn` from here.
 */

import { useGifsySettings, useGifsySettingsReady } from '@/lib/gifsy-settings';
import type { GifsySettings } from '@/types';

/** The campaign screens' route (CLIENT_ADMIN). Lane C wires the nav entry to this. */
export const VISIBILITY_CAMPAIGNS_ROUTE = '/admin/visibility-campaigns';

export function isCampaignsOnFor(
  s: Pick<GifsySettings, 'visibilityEnabled' | 'visibilityCaptureMode' | 'visibilityConfig'> | null | undefined,
): boolean {
  return (
    !!s &&
    s.visibilityEnabled === true &&
    (s.visibilityCaptureMode ?? 'PHOTO_APPROVAL') === 'PHOTO_APPROVAL' &&
    s.visibilityConfig?.campaigns === true
  );
}

/** `{ ready, on }` — `ready` false while hydrating (render a neutral skeleton, never the "off" note). */
export function useVisibilityCampaignsOn(): { ready: boolean; on: boolean } {
  const settings = useGifsySettings();
  const ready = useGifsySettingsReady();
  return { ready, on: ready && isCampaignsOnFor(settings) };
}
