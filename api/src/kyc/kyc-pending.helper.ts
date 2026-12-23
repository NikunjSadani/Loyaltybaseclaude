import type { Prisma } from '@prisma/client';
import { KYC_IN_FLIGHT_STATUSES } from '../common/kyc-rekyc.helper';
import { isFieldApprovalStatus, NO_ACTIVE_APPROVER_MESSAGE, resolveLiveApprovals } from './kyc-live-approver';
import type { SalesHierarchyNode } from '../sales/sales-hierarchy.loader';

/**
 * "This outlet already has a KYC waiting for approval" (owner 2026-12-17, PLATFORM-WIDE approved).
 *
 * KycService.create() refuses a new submission when the outlet's partner already has a submission in
 * KYC_IN_FLIGHT_STATUSES (createSubmissionRow). Previously the rep only found out at "Send OTP" — after filling all
 * four steps. The sales outlets list (and the KYC detail) now carry `pendingKyc` computed with the SAME predicate
 * (partnerId + KYC_IN_FLIGHT_STATUSES), so the wizard can refuse up-front. The current approver is the LIVE approver
 * ("follow the live hierarchy", owner 2026-12-22 — kyc-live-approver.ts), exactly the person KycService's approve /
 * reject guard (assertLiveApprover) lets act; the level shown is that person's level, not the stored one. When nobody
 * live is left above the rep the record says so LOUDLY (NO_ACTIVE_APPROVER_MESSAGE).
 */
export const KYC_DUPLICATE_PENDING_MESSAGE =
  "This outlet already has a KYC waiting for approval — it can't be submitted again until that's decided.";

/** N1: the pending KYC was filed via ANOTHER outlet of the same owner (KYC is owner-level). */
export function kycDuplicatePendingMessage(filedViaOutletCode?: string | null): string {
  if (!filedViaOutletCode) return KYC_DUPLICATE_PENDING_MESSAGE;
  return `This outlet's owner already has a KYC waiting for approval (filed via outlet ${filedViaOutletCode}) — it can't be submitted again until that's decided.`;
}

/** The PUBLIC shape (outlets-list `pendingKyc`, detail `outletPendingKyc`) — always built via presentPendingKyc. */
export interface PendingKycInfo {
  /** The in-flight submission id — '' when the caller can't open it. */
  kycId: string;
  /** The stage it waits at — for a field-stage KYC, the LIVE approver's level. */
  status: string;
  /** ISO timestamp — submittedAt, else createdAt. */
  submittedAt: string;
  /** null when the caller can't open the submission / may not see staff names. */
  submittedByName: string | null;
  /** The person it is waiting on (null = a team / nobody resolvable / redacted). */
  awaitingName: string | null;
  /** Their designation (hierarchy level name), the generic team / level label, or the no-approver message. */
  awaitingRole: string;
  /** N1: set when it was filed via ANOTHER outlet of the same owner (name null when redacted). */
  filedViaOutlet: { name: string | null; code: string | null } | null;
  /** Live hierarchy: present (true) only for staff when nobody live is left above the rep — admin action needed. */
  noActiveApprover?: true;
  /**
   * 2026-12-21 (followup) rebuilt on the live hierarchy 2026-12-22: the VIEWER is the LIVE approver of this submission
   * (exactly the server's `canAct` — what assertLiveApprover accepts) — the FE then says "waiting for YOUR approval" with
   * a button to approve, never "waiting for approval by <your own name> … Nothing to do here". Only true when the caller
   * can open it.
   */
  awaitingYou: boolean;
}

/** The internal (unredacted) record loadPendingKycs returns. */
export interface PendingKycRecord {
  kycId: string;
  /** Field stage → the LIVE approver's level (stored status when nobody live is left). */
  status: string;
  submittedAt: string;
  submittedByName: string | null;
  awaitingName: string | null;
  awaitingRole: string;
  /** The generic label (team / level) — what a redacted view shows. */
  genericRole: string;
  outletId: string | null;
  outletName: string | null;
  outletCode: string | null;
  /** Live hierarchy: nobody live is left above the rep (field stage only). */
  noActiveApprover: boolean;
  /** The LIVE approver's SalesUser id (null = nobody live / not a field stage). Internal — never sent to the client. */
  approverSalesUserId: string | null;
}

const GIFSY_TEAM = 'Gifsy KYC team';
/** Fallback label when no eligible person can be resolved for a field-approval status. */
const LEVEL_LABEL: Record<string, string> = {
  PENDING_SO_APPROVAL: 'SO',
  PENDING_ASM_APPROVAL: 'ASM',
  PENDING_RSM_APPROVAL: 'RSM',
};

/**
 * Build the public shape for ONE viewer.
 *  - canOpen:     the caller may open the submission (else kycId '' AND no names — I3).
 *  - canSeeNames: the caller is staff (sales / admin / MIS) — an outlet-owner login never gets staff names (I3).
 *  - forOutletId: the outlet being viewed — a different filing outlet is reported as filedViaOutlet (N1).
 */
export function presentPendingKyc(
  r: PendingKycRecord,
  opts: {
    forOutletId: string | null;
    canOpen: boolean;
    canSeeNames: boolean;
    /**
     * The viewer's SalesUser id. `tokenRole` is accepted for the callers' convenience but NOT used: since the live
     * hierarchy (2026-12-22) the approve guard no longer ties the acting role to the stored status — only the person.
     */
    viewer?: { salesUserId: string | null; tokenRole?: string } | null;
  },
): PendingKycInfo {
  const full = opts.canOpen && opts.canSeeNames;
  const elsewhere = !!r.outletId && !!opts.forOutletId && r.outletId !== opts.forOutletId;
  // Exactly the server's canAct: the viewer IS the live approver (and someone live exists).
  const v = opts.viewer;
  const awaitingYou = full && !!v?.salesUserId && !r.noActiveApprover && r.approverSalesUserId === v.salesUserId;
  return {
    awaitingYou,
    kycId: opts.canOpen ? r.kycId : '',
    status: r.status,
    submittedAt: r.submittedAt,
    submittedByName: full ? r.submittedByName : null,
    awaitingName: full ? r.awaitingName : null,
    awaitingRole: full ? r.awaitingRole : r.genericRole,
    filedViaOutlet: elsewhere ? { name: full ? r.outletName : null, code: r.outletCode } : null,
    ...(full && r.noActiveApprover ? { noActiveApprover: true as const } : {}),
  };
}

type PendingReader = {
  kycSubmission: Pick<Prisma.TransactionClient['kycSubmission'], 'findMany'>;
  kycStatusHistory: Pick<Prisma.TransactionClient['kycStatusHistory'], 'findMany'>;
  salesUser: Pick<Prisma.TransactionClient['salesUser'], 'findMany'>;
};

/**
 * The in-flight (pending) KYC of each given partner, with who it is waiting on. EXACTLY the create() duplicate
 * guard's predicate (partnerId + KYC_IN_FLIGHT_STATUSES) — no submitter-tenant filter (I2: a KYC filed by a Gifsy
 * admin, whose User row sits in another client, must still be detected). Tenant scope comes from the CALLER: the
 * partner ids passed in are already tenant-scoped (the caller's outlets / a tenant-filtered submission); approver
 * names are resolved only from this tenant's hierarchy (clientId). Returns UNREDACTED records → presentPendingKyc.
 *
 * @param nodes       the tenant hierarchy incl. soft-deleted nodes (loadSalesHierarchy) — loaded lazily if absent
 * @param multiLevel  the tenant's multiLevelApproval flag (read only when a field-approval status is present)
 */
export async function loadPendingKycs(
  prisma: PendingReader,
  args: {
    clientId: string;
    partnerIds: string[];
    excludeSubmissionId?: string;
    nodes?: SalesHierarchyNode[] | (() => Promise<SalesHierarchyNode[]>);
    multiLevel: () => Promise<boolean>;
  },
): Promise<Map<string, PendingKycRecord>> {
  const out = new Map<string, PendingKycRecord>();
  const partnerIds = [...new Set(args.partnerIds.filter(Boolean))];
  if (partnerIds.length === 0) return out;

  const rows =
    (await prisma.kycSubmission.findMany({
      where: {
        partnerId: { in: partnerIds },
        status: { in: [...KYC_IN_FLIGHT_STATUSES] },
        ...(args.excludeSubmissionId ? { id: { not: args.excludeSubmissionId } } : {}),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: {
        id: true,
        partnerId: true,
        status: true,
        submittedAt: true,
        createdAt: true,
        userId: true,
        submitterManagerChain: true,
        // Sub-Stockist KYC: the policy decides the climb + the "Waiting for an ASM" text (resolveLiveApprovals).
        kycPolicy: true,
        user: { select: { name: true } },
        outletId: true,
        outlet: { select: { name: true, outletCode: true } },
      },
    })) ?? [];
  const latest = new Map<string, (typeof rows)[number]>();
  const inFlight = new Set<string>(KYC_IN_FLIGHT_STATUSES);
  for (const r of rows) {
    if (r.partnerId && inFlight.has(r.status) && !latest.has(r.partnerId)) latest.set(r.partnerId, r);
  }
  if (latest.size === 0) return out;

  const fieldStage = [...latest.values()].filter((r) => isFieldApprovalStatus(r.status));
  const live =
    fieldStage.length > 0
      ? await resolveLiveApprovals(prisma, args.clientId, fieldStage, { nodes: args.nodes ?? [], multiLevel: args.multiLevel })
      : new Map();

  for (const [partnerId, r] of latest) {
    let status: string = r.status;
    let awaitingName: string | null = null;
    let genericRole = r.status in LEVEL_LABEL ? LEVEL_LABEL[r.status] : GIFSY_TEAM;
    let awaitingRole = genericRole;
    let noActiveApprover = false;
    let approverSalesUserId: string | null = null;
    const l = live.get(r.id);
    if (l) {
      if (l.noActiveApprover) {
        noActiveApprover = true;
        awaitingRole = l.awaitingMessage ?? NO_ACTIVE_APPROVER_MESSAGE;
      } else {
        status = l.effectiveStatus;
        approverSalesUserId = l.approverSalesUserId;
        genericRole = LEVEL_LABEL[status] ?? genericRole;
        awaitingName = l.approverName;
        awaitingRole = l.approverLevelName ?? genericRole;
      }
    }
    out.set(partnerId, {
      kycId: r.id,
      status,
      submittedAt: (r.submittedAt ?? r.createdAt).toISOString(),
      submittedByName: r.user?.name ?? null,
      awaitingName,
      awaitingRole,
      genericRole,
      outletId: r.outletId ?? null,
      outletName: r.outlet?.name ?? null,
      outletCode: r.outlet?.outletCode ?? null,
      noActiveApprover,
      approverSalesUserId,
    });
  }
  return out;
}
