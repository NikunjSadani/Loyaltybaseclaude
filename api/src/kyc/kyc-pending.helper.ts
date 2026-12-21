import type { Prisma } from '@prisma/client';
import { KYC_IN_FLIGHT_STATUSES } from '../common/kyc-rekyc.helper';
import { canFirstApprove } from './kyc-approval.helper';
import {
  firstActiveApproverId,
  firstActiveInChain,
  isLiveActiveNode,
  managerChainOf,
} from '../sales/sales-hierarchy-access.helper';
import type { SalesHierarchyNode } from '../sales/sales-hierarchy.loader';

/**
 * "This outlet already has a KYC waiting for approval" (owner 2026-12-17, PLATFORM-WIDE approved).
 *
 * KycService.create() refuses a new submission when the outlet's partner already has a submission in
 * KYC_IN_FLIGHT_STATUSES (createSubmissionRow). Previously the rep only found out at "Send OTP" — after filling all
 * four steps. The sales outlets list (and the KYC detail) now carry `pendingKyc` computed with the SAME predicate
 * (partnerId + KYC_IN_FLIGHT_STATUSES), so the wizard can refuse up-front. The current approver is resolved with the
 * SAME rules the approve guards use: canFirstApprove(role, status) AND the routed-approver walk of
 * KycService.assertRoutedApprover (single-stage → firstActiveApproverId; multi-level → any live+active manager up the
 * chain; removed submitter with a snapshot → the snapshot chain).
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
  status: string;
  /** ISO timestamp — submittedAt, else createdAt. */
  submittedAt: string;
  /** null when the caller can't open the submission / may not see staff names. */
  submittedByName: string | null;
  /** The person it is waiting on (null = a team / nobody resolvable / redacted). */
  awaitingName: string | null;
  /** Their designation (hierarchy level name), or the generic team / level label. */
  awaitingRole: string;
  /** N1: set when it was filed via ANOTHER outlet of the same owner (name null when redacted). */
  filedViaOutlet: { name: string | null; code: string | null } | null;
  /**
   * 2026-12-21: the VIEWER is themselves an approver the approve guard would accept for this submission (same
   * routed-approver walk + canFirstApprove) — the FE then says "waiting for YOUR approval" with a button to approve,
   * never "waiting for approval by <your own name> … Nothing to do here". Only ever true when the caller can open it.
   */
  awaitingYou: boolean;
}

/** The internal (unredacted) record loadPendingKycs returns. */
export interface PendingKycRecord {
  kycId: string;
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
  /**
   * The ROUTED candidates (SalesUser ids) of KycService.assertRoutedApprover's walk — single-stage → at most the
   * first active manager; multi-level → each live+active manager up the chain. NOT role-filtered here: the approve
   * guard checks the CALLER's token role (canFirstApprove(user.role, status)), so presentPendingKyc applies that with
   * the viewer's token role. Empty for Gifsy-team statuses. Internal — never sent to the client.
   */
  routedApproverIds: string[];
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
    /** The viewer: SalesUser id + the role FROM THE REQUEST TOKEN (what the approve guard checks), not the DB role. */
    viewer?: { salesUserId: string | null; tokenRole: string } | null;
  },
): PendingKycInfo {
  const full = opts.canOpen && opts.canSeeNames;
  const elsewhere = !!r.outletId && !!opts.forOutletId && r.outletId !== opts.forOutletId;
  // The SAME two checks firstApprove makes: canFirstApprove(token role, status) + the routed-approver walk.
  const v = opts.viewer;
  const awaitingYou = full && !!v?.salesUserId && canFirstApprove(v.tokenRole, r.status)
    && (r.routedApproverIds ?? []).includes(v.salesUserId);
  return {
    awaitingYou,
    kycId: opts.canOpen ? r.kycId : '',
    status: r.status,
    submittedAt: r.submittedAt,
    submittedByName: full ? r.submittedByName : null,
    awaitingName: full ? r.awaitingName : null,
    awaitingRole: full ? r.awaitingRole : r.genericRole,
    filedViaOutlet: elsewhere ? { name: full ? r.outletName : null, code: r.outletCode } : null,
  };
}

type PendingReader = {
  kycSubmission: Pick<Prisma.TransactionClient['kycSubmission'], 'findMany'>;
  salesUser: Pick<Prisma.TransactionClient['salesUser'], 'findMany'>;
};

/**
 * Candidate approver SalesUser ids, in order, for a field-approval status — the routed-approver walk of
 * KycService.assertRoutedApprover. Pure.
 */
export function routedApproverCandidates(
  submitter: SalesHierarchyNode | undefined,
  chainSnapshot: string[],
  nodes: SalesHierarchyNode[],
  multiLevel: boolean,
): string[] {
  if (!submitter) return [];
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const live = (id: string) => {
    const n = byId.get(id);
    return !!n && isLiveActiveNode(n);
  };
  if (submitter.deletedAt != null && chainSnapshot.length > 0) {
    if (multiLevel) return chainSnapshot.filter(live);
    const first = firstActiveInChain(chainSnapshot, nodes);
    return first ? [first] : [];
  }
  if (multiLevel) return managerChainOf(submitter.id, nodes).filter((id) => id !== submitter.id && live(id));
  const first = firstActiveApproverId(submitter.id, nodes);
  return first ? [first] : [];
}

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

  const fieldStage = [...latest.values()].filter((r) => r.status in LEVEL_LABEL);
  const candidatesBySubmission = new Map<string, string[]>();
  const people = new Map<string, { name: string | null; role: string | null; level: string | null }>();
  if (fieldStage.length > 0) {
    const nodes =
      typeof args.nodes === 'function' ? await args.nodes() : (args.nodes ?? []);
    let multiLevel = false;
    try {
      multiLevel = await args.multiLevel();
    } catch {
      multiLevel = false; // same degrade as KycService.isMultiLevelApproval
    }
    const byUserId = new Map(nodes.map((n) => [n.userId, n]));
    const all = new Set<string>();
    for (const r of fieldStage) {
      const c = routedApproverCandidates(byUserId.get(r.userId), r.submitterManagerChain ?? [], nodes, multiLevel);
      candidatesBySubmission.set(r.id, c);
      c.forEach((id) => all.add(id));
    }
    if (all.size > 0) {
      const su =
        (await prisma.salesUser.findMany({
          where: { id: { in: [...all] }, clientId: args.clientId },
          select: { id: true, user: { select: { name: true, role: true } }, hierarchyLevel: { select: { name: true } } },
        })) ?? [];
      for (const s of su) {
        people.set(s.id, { name: s.user?.name ?? null, role: s.user?.role ?? null, level: s.hierarchyLevel?.name ?? null });
      }
    }
  }

  for (const [partnerId, r] of latest) {
    let awaitingName: string | null = null;
    const genericRole = r.status in LEVEL_LABEL ? LEVEL_LABEL[r.status] : GIFSY_TEAM;
    let awaitingRole = genericRole;
    const routedApproverIds = r.status in LEVEL_LABEL ? [...(candidatesBySubmission.get(r.id) ?? [])] : [];
    if (r.status in LEVEL_LABEL) {
      // The FIRST candidate the approve guard would accept (role ↔ status, like firstApprove's canFirstApprove).
      for (const id of routedApproverIds) {
        const p = people.get(id);
        if (p?.role && canFirstApprove(p.role, r.status)) {
          awaitingName = p.name;
          awaitingRole = p.level ?? awaitingRole;
          break;
        }
      }
    }
    out.set(partnerId, {
      kycId: r.id,
      status: r.status,
      submittedAt: (r.submittedAt ?? r.createdAt).toISOString(),
      submittedByName: r.user?.name ?? null,
      awaitingName,
      awaitingRole,
      genericRole,
      outletId: r.outletId ?? null,
      outletName: r.outlet?.name ?? null,
      outletCode: r.outlet?.outletCode ?? null,
      routedApproverIds,
    });
  }
  return out;
}
