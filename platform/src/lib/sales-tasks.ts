import { KYCStatus } from '@/types';
import {
  isChangesRequested,
  salesRowCampaignId,
  salesRowKey,
  visibilityFlaggedPhotos,
  visibilityFlaggedPhotosSummary,
  visibilityRejectionText,
  VISIBILITY_NO_REASON,
  VISIBILITY_STATUS_WORDS,
  type SalesEligibleResponse,
  type VisibilityRejectionPhoto,
} from '@/lib/visibility-types';

/**
 * Shared sales-task derivation — consumed by BOTH the sales dashboard
 * (/sales/dashboard) and the Tasks page (/sales/tasks) so their task counts can
 * never drift (the owner-reported "Approval Required is different in both views"
 * came from each page computing this independently).
 */

/** A KYC SUBMISSION (from /api/kyc) — the unit of approval. Approval/Rejected
 *  task counts derive from these so they match the KYC Submissions list exactly,
 *  INCLUDING submissions whose partner has no linked outlet (those never appear
 *  in /api/sales/outlets, so an outlet-derived count silently drops them). */
export interface KycSubRow {
  id: string;
  title: string;
  outletCode: string;
  status: KYCStatus;
  updatedAt: string;
  /** Live hierarchy (2026-12-22): the server says THIS caller is the live approver ("Approval Required"). */
  canAct: boolean;
}

/** Map + dedupe the /api/kyc payload into the rows used for Approval Required +
 *  Rejected KYC. Title mirrors the KYC list (outlet name → firm → rep). Collapsed
 *  to one row per outlet (latest by updatedAt); no-outlet submissions are kept
 *  individually (the Anil-Sharma case). Returns [] on a failed/empty payload. */
export function buildKycSubRows(kycResult: unknown): KycSubRow[] {
  const res = kycResult as { success?: boolean; data?: { submissions?: unknown[] } } | null;
  if (!res?.success) return [];
  const subs: KycSubRow[] = (res.data?.submissions ?? []).map((raw) => {
    const s = raw as {
      id: string; status?: string; updatedAt?: string; createdAt?: string; canAct?: boolean;
      partner?: { businessName?: string; outlets?: { name?: string; outletCode?: string }[] };
      user?: { name?: string };
    };
    return {
      id:         s.id,
      title:      s.partner?.outlets?.[0]?.name ?? s.partner?.businessName ?? s.user?.name ?? 'KYC submission',
      outletCode: s.partner?.outlets?.[0]?.outletCode ?? '',
      status:     (s.status ?? '') as KYCStatus,
      updatedAt:  s.updatedAt ?? s.createdAt ?? '',
      canAct:     s.canAct === true,
    };
  });
  const latestByOutlet = new Map<string, KycSubRow>();
  const noOutlet: KycSubRow[] = [];
  for (const e of subs) {
    if (!e.outletCode) { noOutlet.push(e); continue; }
    const cur = latestByOutlet.get(e.outletCode);
    if (!cur || new Date(e.updatedAt || 0).getTime() >= new Date(cur.updatedAt || 0).getTime()) {
      latestByOutlet.set(e.outletCode, e);
    }
  }
  return [...latestByOutlet.values(), ...noOutlet];
}

/** Minimal outlet shape needed to build a visibility task item. */
export interface VisibilityOutlet {
  id: string;
  name: string;
  location: string;
  outletCode: string;
}

export interface VisibilityTaskItem {
  id: string;
  title: string;
  subtitle: string;
  href: string;
  priority: 'high' | 'medium' | 'low';
  /**
   * Photo beside the reason (owner 2026-12-22): a sent-back capture's photos (only when the backend sent them — the
   * caller may view this capture). The Tasks page shows each beside its reason; absent → the text subtitle alone.
   */
  rejection?: { captureId: string | null; photos: VisibilityRejectionPhoto[]; captureReason: string | null };
}

/** Build the per-outlet Visibility task items for the AMOUNT_UPLOAD capture mode:
 *  visibility-eligible outlets whose OutletVisibilityRecord for the month is NOT yet
 *  APPROVED. UNDER_REVIEW → medium priority ("awaiting approval"); anything else → high
 *  ("capture pending"). Shared so the dashboard + Tasks page show the same Visibility
 *  count. The mode-aware PHOTO_APPROVAL path is `buildPhotoCaptureTaskItems` below —
 *  both live here so the two surfaces can never drift. */
export function buildVisibilityTaskItems(
  eligibleOutlets: VisibilityOutlet[],
  statusMap: Record<string, { status?: string } | undefined>,
  visibilityEnabled?: boolean,
): VisibilityTaskItem[] {
  // Master Visibility switch (per-tenant, default OFF). When off, no visibility tasks surface.
  if (visibilityEnabled !== true) return [];
  return eligibleOutlets
    .filter((o) => statusMap[o.outletCode]?.status !== 'APPROVED')
    .map((o) => {
      const s = statusMap[o.outletCode]?.status;
      return {
        id:       `vis-${o.id}`,
        title:    o.name,
        subtitle: s === 'UNDER_REVIEW'
          ? `Visibility · ${VISIBILITY_STATUS_WORDS.SUBMITTED}`
          : `${o.location} · Visibility ${VISIBILITY_STATUS_WORDS.NOT_CAPTURED.toLowerCase()} this month`,
        href:     '/sales/visibility',
        priority: s === 'UNDER_REVIEW' ? 'medium' : 'high',
      };
    });
}

/**
 * Build the per-outlet Visibility task items for the PHOTO_APPROVAL capture mode
 * (VISIBILITY-POSM-DESIGN.md D14). Source = the rep's current-window `getSalesEligible`
 * response: an outlet is a pending capture TASK only when THIS rep may capture it
 * (`canCapture`) AND the window is not satisfied — windowState `due` / `rejected` /
 * `late`. An `awaiting` (SUBMITTED) or `approved` window, and any view-only outlet
 * (`canCapture:false`, D8), are NOT tasks. Each item deep-links to the capture sheet
 * preselected on the outlet (`/sales/visibility?outletId=`). Returns [] for a null
 * response (endpoint disabled / 403 / not photo-mode) so the caller renders no group.
 *
 * Shared with `buildVisibilityTaskItems` (amount-upload) so the dashboard + Tasks page
 * derive the SAME Visibility count from one place; the page picks the builder by the
 * tenant's `visibilityCaptureMode`.
 */
export function buildPhotoCaptureTaskItems(
  eligible: SalesEligibleResponse | null | undefined,
): VisibilityTaskItem[] {
  if (!eligible || !Array.isArray(eligible.outlets)) return [];
  const ACTIONABLE = new Set(['due', 'rejected', 'changes_requested', 'late']);
  return eligible.outlets
    .filter((o) => o.canCapture && (ACTIONABLE.has(o.windowState) || isChangesRequested(o)))
    .map((o) => {
      // Photo beside the reason: when the backend sent the sent-back photos, each reason is shown NEXT TO its photo —
      // a CHANGES_REQUESTED subtitle then gives only the status words (never the same reasons twice).
      const besidePhotos = isChangesRequested(o) && Array.isArray(o.rejectionPhotos) && o.rejectionPhotos.length > 0;
      // Lead word = the shared plain status words (VISIBILITY_STATUS_WORDS).
      const subtitle = besidePhotos
        ? `${VISIBILITY_STATUS_WORDS.CHANGES_REQUESTED}`
        : isChangesRequested(o)
        ? `${VISIBILITY_STATUS_WORDS.CHANGES_REQUESTED} — ${
            visibilityFlaggedPhotosSummary(visibilityFlaggedPhotos(o)) || VISIBILITY_NO_REASON
          }`
        // A late row is still actionable here (it is in this task list) → never "Missed" (owner: Missed
        // only once the window closes for good); it reads by its capture status instead.
        : o.windowState === 'rejected' || (o.windowState === 'late' && o.status === 'REJECTED')
          ? `${VISIBILITY_STATUS_WORDS.REJECTED} — re-take the photos: ${visibilityRejectionText(o)}`
          : o.windowState === 'late' && o.status === 'SUBMITTED'
            ? `${VISIBILITY_STATUS_WORDS.SUBMITTED}`
            : o.windowState === 'late'
              ? `${VISIBILITY_STATUS_WORDS.NOT_CAPTURED} — overdue, capture visibility now`
              : `${VISIBILITY_STATUS_WORDS.NOT_CAPTURED} — capture visibility this period`;
      const sentBack = isChangesRequested(o) || o.status === 'REJECTED';
      const photos = sentBack && Array.isArray(o.rejectionPhotos) ? o.rejectionPhotos : [];
      // Visibility campaigns tenants: one row PER CAPTURE STREAM (a standing outlet also in a live campaign is listed
      // twice) → the item id + deep link carry the stream, and a campaign task names its campaign. Every other tenant
      // (Bajaj): no stream keys → `vis-<outletId>`, the plain title and link of before.
      const campaignId = salesRowCampaignId(o);
      const campaignName = campaignId ? (o as { campaign?: { name?: string } | null }).campaign?.name : undefined;
      return {
        id:       `vis-${salesRowKey(o)}`,
        title:    campaignName ? `${o.outletName} · ${campaignName}` : o.outletName,
        subtitle,
        href:     `/sales/visibility?outletId=${encodeURIComponent(o.outletId)}${
          campaignId ? `&campaignId=${encodeURIComponent(campaignId)}` : ''
        }`,
        priority: 'high' as const,
        ...(photos.length > 0
          ? {
              rejection: {
                captureId: o.captureId ?? null,
                photos,
                captureReason: o.status === 'REJECTED' ? visibilityRejectionText(o) : null,
              },
            }
          : {}),
      };
    });
}
