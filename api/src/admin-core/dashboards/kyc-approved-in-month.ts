/**
 * "Approved in <month>" on the admin KYC dashboard — the ONE definition behind the card, the "Processing SLA" figure and
 * the outlet list (owner 2027-01-02), so the three can never disagree.
 *
 *  - COHORT (`isKycApprovedInMonth`): an ADDRESSABLE outlet (kycAddressableOutletWhere) whose owner's LATEST submission is
 *    APPROVED with `approvedAt` inside the IST month. Grain = outlet. Re-KYC after the approval:
 *    sent back through the per-KYC action (the row becomes RE_KYC_REQUIRED) → leaves the figure until approved again;
 *    flagged by the bulk re-KYC upload (only Outlet.reKycFlags is written) → stays counted until the KYC is filed again.
 *  - FIRST-TIME / RE-KYC (`classifyKycApprovals`): re-KYC = the outlet had an EARLIER approval. Which submissions belong to
 *    an outlet follows same-store-growth `loadOnboardingDates`: filed for that outlet, else owner-level, else login-level.
 *    An earlier row proves an approval by its `approvedAt` (kept when a KYC is sent for re-KYC), or — imported rows
 *    without a date — by still being APPROVED / RE_KYC_REQUIRED. One row approved twice (moved off APPROVED, then approved
 *    again, which overwrites `approvedAt`) is read from its own history. `proposedPartner` is NOT used: it is also set when a
 *    never-approved KYC is filed again after a rejection.
 *  - UNKNOWN: shown as such, never guessed (see the reasons below).
 */
import type { KycStatus } from '@prisma/client';
import type { PrismaService } from '../../prisma/prisma.service';
import type { DashboardMonth } from './dashboard-month';
import { KYC_LATEST_SUBMISSION_SELECT } from './kyc-pending-sla';

export type KycApprovalKind = 'FIRST_TIME' | 'RE_KYC' | 'UNKNOWN';

export interface KycApprovalClass {
  kind: KycApprovalKind;
  /** Plain reason, only for UNKNOWN. */
  note: string | null;
}

export interface KycApprovalSplit {
  firstTime: number;
  reKyc: number;
  unknown: number;
}

export const UNKNOWN_OTHER_OUTLET = 'This approval was filed for another outlet of the same owner';
export const UNKNOWN_LATER_DATE = 'An older KYC of this outlet carries a later approval date';
export const UNKNOWN_LIVE_BEFORE = 'The outlet already had a wallet before its first KYC, but no earlier approval is on record';

/** KYC_LATEST_SUBMISSION_SELECT (same latest-submission rule) + the two ids the classification needs. */
export const KYC_DASHBOARD_PARTNER_SELECT = {
  userId: true,
  kycSubmissions: {
    ...KYC_LATEST_SUBMISSION_SELECT.kycSubmissions,
    select: { ...KYC_LATEST_SUBMISSION_SELECT.kycSubmissions.select, id: true, outletId: true },
  },
};

/** THE rule: the latest submission is APPROVED and its approval falls in the IST month. Never true under All time. */
export function isKycApprovedInMonth(
  sub: { status: KycStatus; approvedAt: Date | null } | null | undefined,
  dm: DashboardMonth,
): boolean {
  if (dm.kind !== 'month' || !sub || sub.status !== 'APPROVED' || !sub.approvedAt) return false;
  const t = sub.approvedAt.getTime();
  return t >= dm.start.getTime() && t < dm.endExclusive.getTime();
}

export interface KycApprovedOutlet {
  id: string;
  partnerId: string | null;
  partner: {
    userId: string | null;
    kycSubmissions: Array<{
      id: string;
      outletId: string | null;
      approvedAt: Date | null;
      createdAt: Date;
      statusHistory: KycHistoryEntry[];
    }>;
  } | null;
}

type KycHistoryEntry = { fromStatus: KycStatus | null; toStatus: KycStatus; createdAt: Date };

/**
 * A currently APPROVED submission that was already approved before: its history shows it leaving APPROVED, being sent for
 * re-KYC, or an APPROVED entry older than the current approval. The newest APPROVED entry is the current approval's own
 * (its time can differ from `approvedAt` by a few ms either way), so it never counts.
 */
function approvedBefore(history: readonly KycHistoryEntry[], approvedMs: number): boolean {
  const approvals = history.filter((h) => h.toStatus === 'APPROVED').map((h) => h.createdAt.getTime()).sort((a, b) => b - a);
  return (
    approvals.slice(1).some((t) => t < approvedMs) ||
    history.some((h) => h.toStatus === 'RE_KYC_REQUIRED' || (h.fromStatus === 'APPROVED' && h.toStatus !== 'APPROVED'))
  );
}

/** Outlets per query: three id lists each, well under Postgres' bind-parameter limit. */
const CHUNK = 2000;

/** Class per outlet id. `outlets` = the month's cohort, already tenant-scoped; the reads are tenant-scoped again. */
export async function classifyKycApprovals(
  prisma: PrismaService,
  clientId: string,
  outlets: readonly KycApprovedOutlet[],
): Promise<Map<string, KycApprovalClass>> {
  const out = new Map<string, KycApprovalClass>();
  for (let i = 0; i < outlets.length; i += CHUNK) {
    await classifyChunk(prisma, clientId, outlets.slice(i, i + CHUNK), out);
  }
  return out;
}

async function classifyChunk(
  prisma: PrismaService,
  clientId: string,
  outlets: readonly KycApprovedOutlet[],
  out: Map<string, KycApprovalClass>,
): Promise<void> {
  const ids = (xs: Array<string | null | undefined>) => [...new Set(xs.filter((x): x is string => !!x))];
  const partnerIds = ids(outlets.map((o) => o.partnerId));
  const rows = await prisma.kycSubmission.findMany({
    where: {
      OR: [
        { outletId: { in: ids(outlets.map((o) => o.id)) }, outlet: { clientId } },
        // Incl. rows filed for the owner's other outlets (they explain an older wallet, below).
        { partnerId: { in: partnerIds }, partner: { clientId } },
        { partnerId: null, userId: { in: ids(outlets.map((o) => o.partner?.userId)) }, user: { clientId } },
      ],
    },
    select: { id: true, outletId: true, partnerId: true, userId: true, status: true, approvedAt: true, createdAt: true },
  });
  type Row = (typeof rows)[number];
  const byOutlet = new Map<string, Row[]>();
  const byPartner = new Map<string, Row[]>();
  const byUser = new Map<string, Row[]>();
  const push = (m: Map<string, Row[]>, k: string, r: Row) => {
    const list = m.get(k);
    if (list) list.push(r);
    else m.set(k, [r]);
  };
  /** Owner (partner id, or login id when the row has no partner) → outlets they filed a KYC for. */
  const filedFor = new Map<string, Set<string>>();
  for (const r of rows) {
    if (r.outletId) {
      push(byOutlet, r.outletId, r);
      const owner = r.partnerId ?? r.userId;
      filedFor.set(owner, (filedFor.get(owner) ?? new Set<string>()).add(r.outletId));
    } else if (r.partnerId) push(byPartner, r.partnerId, r);
    else push(byUser, r.userId, r);
  }

  const known = (kind: KycApprovalKind): KycApprovalClass => ({ kind, note: null });
  const unknown = (note: string): KycApprovalClass => ({ kind: 'UNKNOWN', note });
  /** First-time so far → the time of the outlet's EARLIEST submission; checked against the wallet date below. */
  const walletCheck: Array<{ id: string; partnerId: string; firstKycMs: number }> = [];

  for (const o of outlets) {
    const sub = o.partner?.kycSubmissions[0];
    if (!sub?.approvedAt) continue; // not in a cohort
    const approvedMs = sub.approvedAt.getTime();
    if (sub.outletId && sub.outletId !== o.id) {
      out.set(o.id, unknown(UNKNOWN_OTHER_OUTLET));
      continue;
    }
    const others = [
      ...(byOutlet.get(o.id) ?? []),
      ...(o.partnerId ? byPartner.get(o.partnerId) ?? [] : []),
      ...(o.partner?.userId ? byUser.get(o.partner.userId) ?? [] : []),
    ].filter((r) => r.id !== sub.id);
    const earlier =
      approvedBefore(sub.statusHistory, approvedMs) ||
      others.some((r) =>
        r.approvedAt ? r.approvedAt.getTime() < approvedMs : r.status === 'APPROVED' || r.status === 'RE_KYC_REQUIRED',
      );
    if (earlier) out.set(o.id, known('RE_KYC'));
    else if (others.some((r) => r.approvedAt)) out.set(o.id, unknown(UNKNOWN_LATER_DATE));
    else {
      out.set(o.id, known('FIRST_TIME'));
      // The wallet is per owner: when they also filed for another outlet, that approval may have created it → no check.
      const owners = [o.partnerId, o.partner?.userId].filter((x): x is string => !!x);
      const filedForOther = owners.some((k) => [...(filedFor.get(k) ?? [])].some((outletId) => outletId !== o.id));
      if (o.partnerId && !filedForOther) {
        const firstKycMs = Math.min(sub.createdAt.getTime(), ...others.map((r) => r.createdAt.getTime()));
        walletCheck.push({ id: o.id, partnerId: o.partnerId, firstKycMs });
      }
    }
  }

  // A wallet older than the outlet's first KYC = it was live before (e.g. loaded from another system) with no approval kept.
  const walletPartnerIds = ids(walletCheck.map((o) => o.partnerId));
  if (walletPartnerIds.length === 0) return;
  const wallets = await prisma.wallet.findMany({
    where: { partnerId: { in: walletPartnerIds }, partner: { clientId } },
    select: { partnerId: true, createdAt: true },
  });
  const walletAt = new Map(wallets.map((w) => [w.partnerId, w.createdAt.getTime()]));
  for (const o of walletCheck) {
    const w = walletAt.get(o.partnerId);
    if (w !== undefined && w < o.firstKycMs) out.set(o.id, unknown(UNKNOWN_LIVE_BEFORE));
  }
}

/** firstTime + reKyc + unknown = the number of outlets passed in. */
export function splitKycApprovals(
  outlets: ReadonlyArray<{ id: string }>,
  classes: ReadonlyMap<string, KycApprovalClass>,
): KycApprovalSplit {
  const s: KycApprovalSplit = { firstTime: 0, reKyc: 0, unknown: 0 };
  for (const o of outlets) {
    const k = classes.get(o.id)?.kind ?? 'UNKNOWN';
    if (k === 'FIRST_TIME') s.firstTime += 1;
    else if (k === 'RE_KYC') s.reKyc += 1;
    else s.unknown += 1;
  }
  return s;
}
