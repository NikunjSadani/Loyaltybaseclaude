import type { Prisma } from '@prisma/client';
import { LIVE_APPROVED_KYC_STATUSES, validGstinOrNull } from './group-gstin';
// The invoice resolver is NOT edited (Deoleo's invoicing path stays byte-identical): its exported pieces are reused.
import { maskGstin, needsGroupGstin } from '../invoices/invoice-gst-identity';

/**
 * THE resolver's "has its own GSTIN" test, taken from the resolver itself: `needsGroupGstin` is
 * `!hasOwnGstin(gstNumber) && parent && type considered` — with a parent and a considered type fixed, it is exactly
 * `!hasOwnGstin`. So ANY non-blank value (even malformed) is "own" (dual audit A2). Parity spec: group-children.spec.ts.
 */
export function hasOwnGstin(v: string | null | undefined): boolean {
  return !needsGroupGstin({ gstNumber: v ?? null, gstRegistrationType: 'REGULAR', panNumber: null }, '_');
}

/** The resolver's PAN comparison form (trim + upper-case; '' when absent) — parity spec against resolveInvoiceGstIdentity. */
export function normPan(v: string | null | undefined): string {
  return typeof v === 'string' ? v.trim().toUpperCase() : '';
}

/**
 * The live-member partner filter `resolveGroupGstin` applies (non-parent, not deleted, ACTIVE) — dual audit A4. A
 * parity spec asserts resolveGroupGstin's own query carries exactly these keys (group-gstin.ts is not edited).
 */
export const GROUP_MEMBER_PARTNER_FILTER = { isParent: false, deletedAt: null, isActive: true } as const;

/**
 * The children of a parent–child group, sorted into what a parent GST Registration Type save does to each (owner
 * decision 2026-11-29 "Update children too" + dual audit A2/A3/A4/A6/A12/A13). ONE selection helper shared by:
 *   - KycService.setParentGstRegistrationType (inside its transaction, after the group-classification lock);
 *   - ParentsService.listParents (the persistent "N outlets need attention" read on the Owner Groups screen).
 *
 * Classification of each LIVE member (resolver filter: non-parent, not deleted, ACTIVE; a live outlet in the group):
 *   1. own GSTIN (ANY non-blank value — the invoice resolver's `hasOwnGstin`): valid → ignored (own GSTIN wins, invoiced
 *      on it); malformed → `invalidGstin` (never changed, listed masked);
 *   2. no type set → `noType` (invoiced without GST until set);
 *   3. Unregistered → `unregistered` (invoiced without GST);
 *   4. PAN ≠ the group GSTIN's PAN → `panMismatch` (the resolver refuses the group GSTIN; already flagged at invoicing);
 *   5. the OTHER Regular/Composition type → `toChange` (only when `picked` is given); the same type → in sync.
 */

export const GROUP_CHILD_HEADINGS = {
  invalidGstin: 'Not changed — GSTIN on file looks invalid (invoiced on its own GSTIN)',
  panMismatch: "Not changed — PAN differs from the group GSTIN's PAN (already flagged at invoicing)",
  unregistered: 'Not changed, invoiced without GST (no GSTIN of their own, Unregistered)',
  noType: 'No GST type set — invoiced without GST until set',
  /** The persistent attention read only: no own GSTIN, PAN matches, Regular/Composition ≠ the group's current type. */
  outOfSync: 'Out of sync — still on the old type',
} as const;

/** One label set everywhere (API messages + UI). */
export const GST_TYPE_LABELS: Record<'REGULAR' | 'COMPOSITE' | 'UNREGISTERED', string> = {
  REGULAR: 'Regular',
  COMPOSITE: 'Composition Scheme',
  UNREGISTERED: 'Unregistered',
};

export const KYC_NOT_APPROVED_NOTE = 'KYC not approved yet';

export interface GroupChildRow {
  id: string;
  gstNumber: string | null;
  gstRegistrationType: string | null;
  panNumber: string | null;
  partnerCode: string | null;
  businessName: string | null;
  outlets: Array<{ outletCode: string; name: string | null; parentId: string | null }>;
  /** The latest submission only (take 1). */
  kycSubmissions: Array<{ status: string }>;
  /** Filtered count of live-approved submissions (never the whole history). */
  _count: { kycSubmissions: number };
}

export interface GroupChildRef {
  partnerId: string;
  outletCode: string;
  outletName: string | null;
  gstRegistrationType: string | null;
  kycApproved: boolean;
  kycStatus: string | null;
  /** null = live approved; "KYC not approved yet"; or the actual status label (e.g. "Suspended"). */
  kycNote: string | null;
}

export interface GroupChildClassification {
  toChange: Array<GroupChildRef & { previous: 'REGULAR' | 'COMPOSITE' }>;
  invalidGstin: Array<GroupChildRef & { gstinMasked: string }>;
  panMismatch: GroupChildRef[];
  unregistered: GroupChildRef[];
  noType: GroupChildRef[];
}

type Db = Pick<Prisma.TransactionClient, 'channelPartner'>;

/** parentId → its live member partners (ONE query for every listed parent). Every requested id is in the map. */
export async function loadGroupChildren(db: Db, clientId: string, parentIds: string[]): Promise<Map<string, GroupChildRow[]>> {
  const ids = [...new Set((parentIds ?? []).filter((x): x is string => typeof x === 'string' && x.length > 0))];
  const out = new Map<string, GroupChildRow[]>();
  for (const id of ids) out.set(id, []);
  if (!clientId || ids.length === 0) return out;
  const rows = (await db.channelPartner.findMany({
    where: {
      clientId,
      ...GROUP_MEMBER_PARTNER_FILTER,
      id: { notIn: ids },
      outlets: { some: { parentId: { in: ids }, deletedAt: null } },
    },
    select: {
      id: true,
      gstNumber: true,
      gstRegistrationType: true,
      panNumber: true,
      partnerCode: true,
      businessName: true,
      outlets: {
        where: { parentId: { in: ids }, deletedAt: null },
        orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }],
        select: { outletCode: true, name: true, parentId: true },
      },
      kycSubmissions: { orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 1, select: { status: true } },
      _count: { select: { kycSubmissions: { where: { status: { in: [...LIVE_APPROVED_KYC_STATUSES] } } } } },
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  })) as unknown as GroupChildRow[];
  for (const r of rows ?? []) {
    const groups = new Set((r.outlets ?? []).map((o) => o.parentId).filter((p): p is string => !!p));
    for (const g of groups) out.get(g)?.push(r);
  }
  return out;
}

function kycNoteOf(r: GroupChildRow): { kycApproved: boolean; kycStatus: string | null; kycNote: string | null } {
  const latest = r.kycSubmissions?.[0]?.status ?? null;
  const approved = (r._count?.kycSubmissions ?? 0) > 0;
  if (latest === 'SUSPENDED') return { kycApproved: approved, kycStatus: latest, kycNote: 'Suspended' };
  return { kycApproved: approved, kycStatus: latest, kycNote: approved ? null : KYC_NOT_APPROVED_NOTE };
}

export function classifyGroupChildren(
  rows: GroupChildRow[],
  opts: { picked: 'REGULAR' | 'COMPOSITE' | null; groupPan: string | null; parentId?: string },
): GroupChildClassification {
  const out: GroupChildClassification = { toChange: [], invalidGstin: [], panMismatch: [], unregistered: [], noType: [] };
  const groupPan = opts.groupPan ? normPan(opts.groupPan) : null;
  for (const r of rows ?? []) {
    const outlet = (opts.parentId ? r.outlets?.find((o) => o.parentId === opts.parentId) : undefined) ?? r.outlets?.[0];
    const ref: GroupChildRef = {
      partnerId: r.id,
      outletCode: outlet?.outletCode ?? r.partnerCode ?? r.id,
      outletName: outlet?.name ?? r.businessName ?? null,
      gstRegistrationType: r.gstRegistrationType ?? null,
      ...kycNoteOf(r),
    };
    if (hasOwnGstin(r.gstNumber)) {
      if (!validGstinOrNull(r.gstNumber)) out.invalidGstin.push({ ...ref, gstinMasked: maskGstin(r.gstNumber!.trim()) });
      continue;
    }
    const type = r.gstRegistrationType;
    if (type == null) { out.noType.push(ref); continue; }
    if (type === 'UNREGISTERED') { out.unregistered.push(ref); continue; }
    if (type !== 'REGULAR' && type !== 'COMPOSITE') continue;
    if (groupPan && normPan(r.panNumber) !== groupPan) { out.panMismatch.push(ref); continue; }
    if (opts.picked && type !== opts.picked) out.toChange.push({ ...ref, previous: type, gstRegistrationType: opts.picked });
  }
  return out;
}

/** The attention groups only (everything a save would NOT change but that is invoiced without / off the group GST). */
export function attentionCount(c: GroupChildClassification): number {
  return c.invalidGstin.length + c.panMismatch.length + c.unregistered.length + c.noType.length;
}

/** "CODE (Name) (KYC not approved yet)" — one wording for API messages. */
export function childItemText(c: GroupChildRef & { gstinMasked?: string }): string {
  return (
    `${c.outletCode}${c.outletName ? ` (${c.outletName})` : ''}` +
    `${c.gstinMasked ? ` '${c.gstinMasked}'` : ''}` +
    `${c.kycNote ? ` (${c.kycNote})` : ''}`
  );
}
