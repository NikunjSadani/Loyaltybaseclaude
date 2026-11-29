import type { Prisma } from '@prisma/client';

/**
 * The parent–child group's INVOICING GSTIN + the group's GST registration TYPE (KYC-GOV-REGISTRATION-DESIGN.md §4.3;
 * used by Lane B (classification lock / gstDetails guard / approval) and Lane D (invoicing a non-GST child on the group
 * GSTIN, money path).
 *
 * Owner decisions 2026-11-28 (D1 / D2 — supersede the Step-0 "earliest-created" rule):
 *   GSTIN SOURCE (D1)
 *     1. the PARENT partner (`id = parentId`, `isParent`, approved = `onboardedAt != null`, active, not deleted) with a
 *        VALID gstNumber;
 *     2. else the grouped sibling whose GSTIN was APPROVED FIRST: `isParent = false`, active, not deleted, has an
 *        APPROVED (or Gifsy-re-opened RE_KYC_REQUIRED — LIVE_APPROVED_KYC_STATUSES) KycSubmission, owns a live outlet
 *        in this group, VALID gstNumber — ordered by the approval time of
 *        the KYC that made its CURRENT GSTIN live (see `gstinApprovedAt`), tie-break id asc (stable);
 *     3. else null.
 *   REGISTRATION TYPE (D2)
 *     The FIRST outlet (non-parent partner, same filters) approved holding the group's GSTIN (same value) with a
 *     Regular / Composition type sets the group's type; the parent and the non-GST children follow it. When the
 *     source is the PARENT and no member holds its GSTIN with a type, the parent's OWN Regular / Composition (set by
 *     Gifsy) is the type. None → `registrationType: null` (the caller must not charge GST on the group GSTIN, and
 *     must flag it).
 *   `excludePartnerId` (D1): a partner that must not count (the outlet under review whose own GSTIN is being CLEARED —
 *     "the group after this approval"); it is excluded from the source AND from the type.
 * Always tenant-scoped by clientId (never resolves across tenants). `pan` = gstin.slice(2, 12).
 */

/** Same pattern as `CreateKycDto.gstNumber` (api/src/kyc/dto/kyc.dto.ts). */
export const GSTIN_REGEX = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/;

export type GroupRegistrationType = 'REGULAR' | 'COMPOSITE';

export interface GroupGstin {
  gstin: string;
  pan: string;
  sourcePartnerId: string;
  /** D2: the group's Regular / Composition, from the first outlet approved with this GSTIN; null = not set yet. */
  registrationType: GroupRegistrationType | null;
  /** The outlet's partner that set `registrationType` (null when not set). */
  registrationTypeSourcePartnerId: string | null;
  /** The GSTIN comes from the PARENT (true) or a member outlet (false). Additive (invoice flag wording). */
  sourceIsParent?: boolean;
  /** The parent's partnerCode when `sourceIsParent` (for "Parent <code>'s GST Registration Type isn't set"). */
  sourcePartnerCode?: string | null;
}

export interface ResolveGroupGstinOptions {
  /** Never count this partner (e.g. the outlet under review whose GSTIN is being cleared). */
  excludePartnerId?: string | null;
}

type Db = Pick<Prisma.TransactionClient, 'channelPartner'>;

/**
 * Submission statuses that mean "this outlet's KYC is live-approved" (coordinator decision 2026-11-28): APPROVED, and
 * RE_KYC_REQUIRED — an approved KYC Gifsy re-opened for re-KYC (`KycService.reKyc` flips the approved row's status);
 * the outlet stays approved and live, so a Gifsy re-KYC never silently changes the group's GSTIN source or type. The
 * same accepted-state rule as KycService.planGovRegistration's prior lookup, minus bounced in-review continuations
 * (their proposals are not applied, so they are not a live approved state).
 */
export const LIVE_APPROVED_KYC_STATUSES = ['APPROVED', 'RE_KYC_REQUIRED'] as const;

/**
 * THE "has its own GSTIN" test of the invoice resolver (invoice-gst-identity.ts rule 2): ANY non-blank gstNumber — even
 * a malformed one — makes an outlet invoice on its OWN value. Shared so every caller (invoicing, the parent-type
 * children sync, the Owner Groups attention list) agrees on who is "own GSTIN" (dual audit A2, 2026-11-29).
 */
export function hasOwnGstin(v: string | null | undefined): boolean {
  return typeof v === 'string' && v.trim() !== '';
}

/** PAN comparison form used by the invoice resolver: trim + upper-case ('' when absent). */
export function normPan(v: string | null | undefined): string {
  return typeof v === 'string' ? v.trim().toUpperCase() : '';
}

/** "19…1Z5"-style mask for a GSTIN in a message (state code + last 4; ≤ 6 chars → '****'). */
export function maskGstin(g: string): string {
  return g.length > 6 ? `${g.slice(0, 2)}…${g.slice(-4)}` : '****';
}

/**
 * The live-member partner filter `resolveGroupGstin` applies to a group's member outlets' partners (non-parent, not
 * deleted, ACTIVE). Shared with the children sync / attention list (dual audit A4) so they can never drift.
 */
export const GROUP_MEMBER_PARTNER_FILTER = { isParent: false, deletedAt: null, isActive: true } as const;

/** Trim + upper-case, then the GSTIN pattern; null when blank / malformed. */
export function validGstinOrNull(v: string | null | undefined): string | null {
  if (typeof v !== 'string') return null;
  const g = v.trim().toUpperCase();
  return GSTIN_REGEX.test(g) ? g : null;
}

type ApprovedSub = {
  approvedAt?: Date | null;
  reviewedAt?: Date | null;
  proposedPartner?: unknown;
  /**
   * The submission's APPROVED status-history row(s) — `metadata.approvedGstin` is the recorded GSTIN (D1); `createdAt`
   * is the authoritative approval time (money audit round 2, item 5).
   */
  statusHistory?: Array<{ metadata?: unknown; createdAt?: Date | string | null }> | null;
};

/** Key on the APPROVED KycStatusHistory row's metadata holding the effective GSTIN approved (null = none). */
export const APPROVED_GSTIN_META_KEY = 'approvedGstin';

/**
 * D1 durable record: the GSTIN this submission's approval made live, as written by KycService at approval
 * (flag-ON tenants, from 2026-11-28): string = that GSTIN, null = approved holding none, undefined = no record
 * (older approvals / flag-OFF) → the caller falls back to the staged-proposal inference.
 */
function recordedGstin(s: ApprovedSub): string | null | undefined {
  for (const h of s.statusHistory ?? []) {
    const m = h?.metadata;
    if (!m || typeof m !== 'object' || Array.isArray(m)) continue;
    if (!Object.prototype.hasOwnProperty.call(m, APPROVED_GSTIN_META_KEY)) continue;
    const v = (m as Record<string, unknown>)[APPROVED_GSTIN_META_KEY];
    return typeof v === 'string' ? validGstinOrNull(v) : null;
  }
  return undefined;
}

/**
 * Approval time of a submission (money audit round 2, item 5): its APPROVED status-history row's createdAt, else
 * approvedAt, else reviewedAt — NEVER updatedAt (any later edit moves it) nor createdAt (the draft time). None → +∞.
 */
function timeOf(s: ApprovedSub): number {
  const d = s.statusHistory?.find((h) => h?.createdAt)?.createdAt ?? s.approvedAt ?? s.reviewedAt ?? null;
  const t = d instanceof Date ? d.getTime() : d ? new Date(d as unknown as string).getTime() : NaN;
  return Number.isNaN(t) ? Number.POSITIVE_INFINITY : t;
}

/** The GSTIN a submission STAGED: undefined = it did not touch the GSTIN (or a first KYC); null = cleared. */
function stagedGstin(proposedPartner: unknown): string | null | undefined {
  if (!proposedPartner || typeof proposedPartner !== 'object' || Array.isArray(proposedPartner)) return undefined;
  if (!Object.prototype.hasOwnProperty.call(proposedPartner, 'gstNumber')) return undefined;
  const v = (proposedPartner as Record<string, unknown>).gstNumber;
  return typeof v === 'string' ? validGstinOrNull(v) : null;
}

/**
 * When the partner's CURRENT GSTIN was approved: walk its APPROVED submissions newest → oldest; every submission that
 * staged the same GSTIN, or did not touch it (no `gstNumber` in its proposal — incl. the first KYC, which wrote the
 * partner directly), keeps the run going; the first one that staged a DIFFERENT GSTIN (or cleared it) ends it. The
 * time is the OLDEST submission of that run (its APPROVED status-history time, else approvedAt / reviewedAt). None →
 * +∞ (sorts last).
 */
export function gstinApprovedAt(current: string, approved: ApprovedSub[] | null | undefined): number {
  const subs = [...(approved ?? [])].sort((a, b) => timeOf(b) - timeOf(a));
  let t = Number.POSITIVE_INFINITY;
  for (const s of subs) {
    // The recorded approved GSTIN (D1) wins; legacy approvals without a record fall back to the staged inference.
    const rec = recordedGstin(s);
    const staged = rec !== undefined ? rec : stagedGstin(s.proposedPartner);
    if (staged !== undefined && staged !== current) break;
    t = timeOf(s);
  }
  return t;
}

function regType(v: unknown): GroupRegistrationType | null {
  return v === 'REGULAR' || v === 'COMPOSITE' ? v : null;
}

export async function resolveGroupGstin(
  db: Db,
  clientId: string,
  parentId: string,
  opts: ResolveGroupGstinOptions = {},
): Promise<GroupGstin | null> {
  if (!clientId || !parentId) return null;
  const exclude = opts.excludePartnerId ?? null;

  const parent = await db.channelPartner.findFirst({
    where: { id: parentId, clientId, isParent: true, onboardedAt: { not: null }, deletedAt: null, isActive: true },
    // gstRegistrationType: the parent's own Regular / Composition — the type fallback (owner decision, below).
    select: { id: true, gstNumber: true, gstRegistrationType: true, partnerCode: true },
  });
  // Every live, approved, grouped GST-holding member (few rows per group) — the source (when the parent has none)
  // and the type both come from here, ordered by GSTIN approval time.
  const rows = await db.channelPartner.findMany({
    where: {
      clientId,
      ...GROUP_MEMBER_PARTNER_FILTER,
      gstNumber: { not: null },
      kycSubmissions: { some: { status: { in: [...LIVE_APPROVED_KYC_STATUSES] } } },
      outlets: { some: { parentId, deletedAt: null } },
      ...(exclude ? { id: { not: exclude } } : {}),
    },
    select: {
      id: true,
      gstNumber: true,
      gstRegistrationType: true,
      kycSubmissions: {
        where: { status: { in: [...LIVE_APPROVED_KYC_STATUSES] } },
        select: {
          approvedAt: true,
          reviewedAt: true,
          proposedPartner: true,
          // D1 durable record written at approval (KycService.applyBridgeOutcome) + the approval time (round 2 item 5).
          statusHistory: {
            where: { toStatus: 'APPROVED' },
            orderBy: { createdAt: 'desc' },
            take: 1,
            select: { metadata: true, createdAt: true },
          },
        },
      },
    },
  });
  return computeGroupGstin(parent, rows ?? [], exclude);
}

type ParentRow = { id: string; gstNumber: string | null; gstRegistrationType?: unknown; partnerCode?: string | null };
type MemberRow = { id: string; gstNumber: string | null; gstRegistrationType?: unknown; kycSubmissions?: unknown };

/** The pure part of resolveGroupGstin (shared with the batched resolveGroupGstinMany — same rules, one place). */
function computeGroupGstin(parent: ParentRow | null, rows: MemberRow[], exclude: string | null): GroupGstin | null {
  const parentGstin = parent && parent.id !== exclude ? validGstinOrNull(parent.gstNumber) : null;
  const members = rows
    .filter((r) => r.id !== exclude)
    .map((r) => {
      const gstin = validGstinOrNull(r.gstNumber);
      return {
        id: r.id,
        gstin,
        type: regType(r.gstRegistrationType),
        t: gstin ? gstinApprovedAt(gstin, (r as { kycSubmissions?: ApprovedSub[] }).kycSubmissions) : Number.POSITIVE_INFINITY,
      };
    })
    .filter((m): m is { id: string; gstin: string; type: GroupRegistrationType | null; t: number } => !!m.gstin)
    .sort((a, b) => (a.t !== b.t ? a.t - b.t : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  let gstin: string;
  let sourcePartnerId: string;
  if (parent && parentGstin) {
    gstin = parentGstin;
    sourcePartnerId = parent.id;
  } else if (members.length > 0) {
    gstin = members[0].gstin;
    sourcePartnerId = members[0].id;
  } else {
    return null;
  }
  const typed = members.find((m) => m.gstin === gstin && m.type);
  // Owner decision 2026-11-28 (parent type): when the GSTIN source is the PARENT and no member holds that GSTIN with a
  // type, the PARENT's own Regular / Composition (set by Gifsy — KycService.setParentGstRegistrationType) is the type.
  const parentType =
    !typed && parent && parentGstin && sourcePartnerId === parent.id
      ? regType((parent as { gstRegistrationType?: unknown }).gstRegistrationType)
      : null;
  return {
    gstin,
    pan: gstin.slice(2, 12),
    sourcePartnerId,
    registrationType: typed?.type ?? parentType ?? null,
    registrationTypeSourcePartnerId: typed?.id ?? (parentType ? parent!.id : null),
    // Additive keys ONLY for a parent-sourced GSTIN (a member-sourced result keeps its exact earlier shape).
    ...(parent && sourcePartnerId === parent.id
      ? { sourceIsParent: true, sourcePartnerCode: (parent as { partnerCode?: string | null }).partnerCode ?? null }
      : {}),
  };
}

/**
 * BATCHED resolveGroupGstin for many groups of ONE tenant (KycService / ParentsService list screens — no N+1): one
 * parents query + one members query, then the SAME pure rules per parentId. Every requested id is in the map.
 */
export async function resolveGroupGstinMany(
  db: Db,
  clientId: string,
  parentIds: string[],
): Promise<Map<string, GroupGstin | null>> {
  const ids = [...new Set((parentIds ?? []).filter((x): x is string => typeof x === 'string' && x.length > 0))];
  const out = new Map<string, GroupGstin | null>();
  for (const id of ids) out.set(id, null);
  if (!clientId || ids.length === 0) return out;
  const parents = await db.channelPartner.findMany({
    where: { id: { in: ids }, clientId, isParent: true, onboardedAt: { not: null }, deletedAt: null, isActive: true },
    select: { id: true, gstNumber: true, gstRegistrationType: true, partnerCode: true },
  });
  const rows = await db.channelPartner.findMany({
    where: {
      clientId,
      ...GROUP_MEMBER_PARTNER_FILTER,
      gstNumber: { not: null },
      kycSubmissions: { some: { status: { in: [...LIVE_APPROVED_KYC_STATUSES] } } },
      outlets: { some: { parentId: { in: ids }, deletedAt: null } },
    },
    select: {
      id: true,
      gstNumber: true,
      gstRegistrationType: true,
      outlets: { where: { parentId: { in: ids }, deletedAt: null }, select: { parentId: true } },
      kycSubmissions: {
        where: { status: { in: [...LIVE_APPROVED_KYC_STATUSES] } },
        select: {
          approvedAt: true,
          reviewedAt: true,
          proposedPartner: true,
          statusHistory: {
            where: { toStatus: 'APPROVED' },
            orderBy: { createdAt: 'desc' },
            take: 1,
            select: { metadata: true, createdAt: true },
          },
        },
      },
    },
  });
  const parentById = new Map((parents ?? []).map((p) => [p.id, p]));
  const membersByParent = new Map<string, MemberRow[]>();
  for (const r of rows ?? []) {
    const groups = new Set(((r as { outlets?: Array<{ parentId: string | null }> }).outlets ?? []).map((o) => o.parentId));
    for (const g of groups) {
      if (!g) continue;
      const list = membersByParent.get(g) ?? [];
      list.push(r);
      membersByParent.set(g, list);
    }
  }
  for (const id of ids) out.set(id, computeGroupGstin(parentById.get(id) ?? null, membersByParent.get(id) ?? [], null));
  return out;
}
