/**
 * visibility-sales-guide.ts — the rep-side read of the Visibility GUIDE (Lane D, display only — D1/D2).
 *
 * GET /api/visibility/sales/outlets/:outletId/guide (→ backend /v1/…; current IST month, same reach check as the
 * outlet status). Kept OUT of `lib/visibility.ts` so the capture sheet's guide card can be mocked on its own seam.
 *
 * The answer is normalised to three outcomes so the card can never be blank by accident:
 *   - `{ kind: 'ok', guide }`   — a resolved guide (any status; a non-OK status renders the amber "No guide yet …"),
 *   - `{ kind: 'none' }`        — this client has no enabled guide (Deoleo, …) → render NOTHING,
 *   - `{ kind: 'error', error }`— the read failed (offline / 5xx / unreadable reply) → "Couldn't load the guide · Retry".
 *
 * Accepted response shapes (`data`): `{ guide: GuideResolution | null }` (the contract), or a bare GuideResolution,
 * or null / `{ configured: false }` for "no guide". ONLY the two feature-off 403s (visibility not enabled / not in
 * photo-approval mode — `isFeatureOff403`) read as "no guide"; every other 403 / 404 (e.g. "This outlet is not within
 * your team.", "Outlet not found.") is an error carrying the server's own message (no silent pass-through). Any other
 * shape is a contract break → error (loud, never silently empty).
 */
import { api } from '@/lib/api-client';
import type { GuideResolution } from '@/lib/visibility-guide-types';

export type SalesGuideResult =
  | { kind: 'ok'; guide: GuideResolution }
  | { kind: 'none' }
  | { kind: 'error'; error: string };

export const GUIDE_LOAD_FAILED_MESSAGE = "Couldn't load the guide";

function isResolution(v: unknown): v is GuideResolution {
  return !!v && typeof v === 'object' && (v as { configured?: unknown }).configured === true
    && typeof (v as { status?: unknown }).status === 'string'
    && Array.isArray((v as { slots?: unknown }).slots);
}

/** Normalise the endpoint's `data` into ok / none / error (exported for tests). */
export function readSalesGuide(data: unknown): SalesGuideResult {
  if (data == null) return { kind: 'none' };
  if (isResolution(data)) return { kind: 'ok', guide: data };
  if (typeof data === 'object') {
    const d = data as { guide?: unknown; configured?: unknown };
    if ('guide' in d) {
      if (d.guide == null) return { kind: 'none' };
      if (isResolution(d.guide)) return { kind: 'ok', guide: d.guide };
      if (typeof d.guide === 'object' && (d.guide as { configured?: unknown }).configured === false) return { kind: 'none' };
    } else if (d.configured === false) {
      return { kind: 'none' };
    }
  }
  return { kind: 'error', error: GUIDE_LOAD_FAILED_MESSAGE };
}

/**
 * The `visibilityGuideEnabled` flag on GET /api/sales/me (session-cached read). `false` → the client has no enabled
 * guide → the sheet makes NO guide request. `true` → fetch. Absent (older API) / unreadable / failed read → undefined
 * → keep the old behaviour (fetch; the endpoint answers `{ guide: null }` for a client without a guide).
 * Read at `data.visibilityGuideEnabled` (or `data.features.visibilityGuideEnabled`, tolerated).
 */
export function readGuideEnabledFlag(envelope: unknown): boolean | undefined {
  const data = (envelope as { data?: unknown } | null)?.data as
    | { visibilityGuideEnabled?: unknown; features?: { visibilityGuideEnabled?: unknown } | null }
    | null
    | undefined;
  const v = data?.visibilityGuideEnabled ?? data?.features?.visibilityGuideEnabled;
  return typeof v === 'boolean' ? v : undefined;
}

/**
 * Audit r2 — whether the capture sheet should ask for the guide:
 *   'on'      → `visibilityGuideEnabled: true`;
 *   'off'     → `false`, or the key ABSENT (older API / non-guide client) → no request, no loading, no flash;
 *   'unknown' → explicit `null` (the server couldn't tell, D-F3) or the /sales/me read itself failed → ask the guide
 *               route (it answers "none" for a client without a guide).
 */
export function readGuideEnabledState(envelope: unknown): 'on' | 'off' | 'unknown' {
  const env = envelope as { success?: unknown; data?: unknown } | null | undefined;
  if (!env || env.success === false || !env.data || typeof env.data !== 'object') return 'unknown';
  const data = env.data as { visibilityGuideEnabled?: unknown; features?: { visibilityGuideEnabled?: unknown } | null };
  const top = data.visibilityGuideEnabled;
  const nested = data.features?.visibilityGuideEnabled;
  const v = top !== undefined ? top : nested;
  if (v === true) return 'on';
  if (v === null) return 'unknown';
  return 'off';
}

/**
 * The guide route's feature-off 403s (VisibilityCaptureService.assertEnabled / assertPhotoMode) — the ONLY denials that
 * mean "this client has no guide here". Matched on the server's message (the API sends no error code); any other 403
 * (outlet outside the team, missing permission) is a real error the rep must see.
 */
const FEATURE_OFF_403 = /visibility is not enabled for this tenant|photo-approval mode is not active/i;

export function isFeatureOff403(status: number | undefined, error: string | undefined): boolean {
  return status === 403 && FEATURE_OFF_403.test(error ?? '');
}

export async function fetchSalesOutletGuide(outletId: string): Promise<SalesGuideResult> {
  const res = await api.get<unknown>(`/api/visibility/sales/outlets/${encodeURIComponent(outletId)}/guide`);
  if (!res.success) {
    if (isFeatureOff403(res.status, res.error)) return { kind: 'none' };
    return { kind: 'error', error: res.error || GUIDE_LOAD_FAILED_MESSAGE };
  }
  return readSalesGuide(res.data);
}
