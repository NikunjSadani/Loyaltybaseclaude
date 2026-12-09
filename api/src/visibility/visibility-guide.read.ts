/**
 * visibility-guide.read.ts — READ PATHS of the Visibility Guide (Lane B): the reviewer's `capture.guide`, the rep's
 * `GET sales/outlets/:outletId/guide`, and the Visibility Excel "Expected POSM" column (D10).
 *
 * DISPLAY ONLY (D1). DORMANT: `loadEnabledGuide` returns null unless the client has a `VisibilityGuide` row with
 * `enabled = true`; every caller then emits nothing (no `guide` key, no export column) — Deoleo byte-identical.
 *
 * ⚠️ CONSOLIDATE with Lane A: `VisibilityGuideService.resolveForOutlet(clientId, outlet, month, fields)` (60 s cache,
 * bust on write) was not present when this was written, so the per-request callers load straight from the DB here.
 * The export keeps `loadEnabledGuide` + `resolveGuideFor` either way (ONE load per export, pure resolve per row — no N+1).
 *
 * Design: platform/docs/plans/VISIBILITY-GUIDE-DESIGN.md §3 / §4 / D10.
 */
import type { PrismaService } from '../prisma/prisma.service';
import { applicableCameraFields } from './visibility-form.helper';
import type { FormField, VisibilityFormSchema } from './visibility-types';
import { isGuideMediaKey, resolveExpectedPosm } from './visibility-guide.resolve';
import type {
  GuideCampaignInput,
  GuideOutletInput,
  GuidePhotoFieldInput,
  GuideResolution,
  GuideVersionInput,
  VisibilityGuideGrid,
} from './visibility-guide.types';

/** The client's guide data the resolver needs (enabled guides only). */
export interface EnabledGuide {
  versions: GuideVersionInput[];
  campaigns: GuideCampaignInput[];
}

type GuidePrisma = Pick<PrismaService, 'visibilityGuide' | 'visibilityGuideVersion' | 'visibilityGuideCampaign'>;

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : []);

/** The client's versions + live campaigns when its guide exists AND is enabled; null otherwise (feature dormant). */
export async function loadEnabledGuide(prisma: GuidePrisma, clientId: string): Promise<EnabledGuide | null> {
  const guide = await prisma.visibilityGuide.findUnique({ where: { clientId }, select: { enabled: true } });
  if (!guide?.enabled) return null;
  const [versions, campaigns] = await Promise.all([
    prisma.visibilityGuideVersion.findMany({
      where: { clientId },
      select: { id: true, validFromMonth: true, grid: true },
    }),
    prisma.visibilityGuideCampaign.findMany({
      where: { clientId, archivedAt: null },
      select: {
        id: true,
        name: true,
        brandCode: true,
        brandLabel: true,
        startMonth: true,
        endMonth: true,
        states: true,
        subPrograms: true,
        images: true,
        replaceSlot: true,
        archivedAt: true,
      },
    }),
  ]);
  return {
    versions: (versions ?? []).map((v) => ({
      id: v.id,
      validFromMonth: v.validFromMonth,
      grid: (v.grid ?? {}) as unknown as VisibilityGuideGrid,
    })),
    campaigns: (campaigns ?? []).map((c) => ({
      id: c.id,
      name: c.name,
      brandCode: c.brandCode,
      brandLabel: c.brandLabel,
      startMonth: c.startMonth,
      endMonth: c.endMonth,
      states: strings(c.states),
      subPrograms: strings(c.subPrograms),
      images:
        c.images && typeof c.images === 'object' && !Array.isArray(c.images)
          ? (c.images as GuideCampaignInput['images'])
          : {},
      replaceSlot: c.replaceSlot ?? null,
      archivedAt: c.archivedAt,
    })),
  };
}

/** Pure: resolve one outlet/capture against an already-loaded guide. */
export function resolveGuideFor(
  guide: EnabledGuide,
  outlet: GuideOutletInput,
  month: string,
  fields: GuidePhotoFieldInput[],
): GuideResolution {
  return resolveExpectedPosm(guide.versions, guide.campaigns, outlet, month, fields);
}

/** Load + resolve in one call (single-capture / single-outlet reads). null = the client has no enabled guide. */
export async function resolveGuideForOutlet(
  prisma: GuidePrisma,
  clientId: string,
  outlet: GuideOutletInput,
  month: string,
  fields: GuidePhotoFieldInput[],
): Promise<GuideResolution | null> {
  const guide = await loadEnabledGuide(prisma, clientId);
  return guide ? resolveGuideFor(guide, outlet, month, fields) : null;
}

/**
 * The CAMERA fields that apply to this outlet / capture, in FORM ORDER (`order`, then array position) — the resolver's
 * default slot → field mapping. Applicability is the review gate's own rule (`applicableCameraFields`: visible AND
 * (required OR a photo is present)); `evalValues` must carry the server outlet context (`outletContextValues`).
 * The rep (no capture yet) passes `storedValues = {}` → the photos the rep must take.
 */
export function guidePhotoFields(
  schema: { fields?: FormField[] } | null | undefined,
  evalValues: Record<string, unknown>,
  storedValues?: Record<string, unknown>,
): GuidePhotoFieldInput[] {
  const pos = new Map((schema?.fields ?? []).map((f, i) => [f, i] as const));
  const full: VisibilityFormSchema | null = schema ? { captureGpsOnSubmit: false, fields: schema.fields ?? [] } : null;
  return applicableCameraFields(full, evalValues, () => true, storedValues)
    .map((f) => ({ f, i: pos.get(f) ?? 0 }))
    .sort((a, b) => (a.f.order ?? a.i) - (b.f.order ?? b.i) || a.i - b.i)
    .map(({ f }) => ({ id: f.id, label: f.label }));
}

/**
 * True for a well-formed guide image key of ANY client — `visibility-media/<client>/guide/<safe segments>` (the
 * client segment is the key's own; tenant pinning stays with VisibilityMediaService.viewMedia).
 */
export function isGuideFolderKey(key: unknown): boolean {
  if (typeof key !== 'string') return false;
  const clientSeg = key.split('/')[1] ?? '';
  return !!clientSeg && isGuideMediaKey(key, clientSeg);
}

/** "Not applicable" for a photo that does not apply to the capture (same word as the export's Decision column). */
export const EXPECTED_POSM_NOT_APPLICABLE = 'Not applicable';
/** A photo the capture form has but the guide's rule does not ask for (e.g. photo 2 at a 1-photo programme). */
export const EXPECTED_POSM_NOT_IN_GUIDE = 'Not expected by the guide';

/**
 * D10 — the "<Photo> – Expected POSM" cell for one photo column of one capture (never blank):
 *   • the slot mapped to this field → "Self Talker — ADHO", plus " (or: <campaign> / <campaign>)" for active campaigns;
 *     a slot with no brand → its own "No guide yet for photo n (…)" message;
 *   • the photo does not apply to this capture → "Not applicable";
 *   • the guide is not OK for the outlet (NO_VERSION, state / programme missing or not in the guide) → its message;
 *   • otherwise (the rule expects fewer photos) → "Not expected by the guide".
 */
export function expectedPosmCellText(res: GuideResolution, fieldId: string, photoApplies: boolean): string {
  const slot = res.slots.find((s) => s.fieldId === fieldId);
  if (slot) {
    if (!slot.expected.brandName) return slot.message ?? res.message ?? 'No guide yet';
    const base = `${slot.expected.posmLabel} — ${slot.expected.brandName}`;
    const alts = slot.alternatives.map((a) => a.name).filter((n) => typeof n === 'string' && n.trim());
    return alts.length > 0 ? `${base} (or: ${alts.join(' / ')})` : base;
  }
  if (!photoApplies) return EXPECTED_POSM_NOT_APPLICABLE;
  if (res.status !== 'OK' && res.status !== 'BRAND_MISSING') return res.message ?? 'No guide yet';
  return EXPECTED_POSM_NOT_IN_GUIDE;
}
