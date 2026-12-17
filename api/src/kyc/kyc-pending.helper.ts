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

export interface PendingKycInfo {
  /** The in-flight submission id (the caller decides whether it may link to it). */
  kycId: string;
  status: string;
  /** ISO timestamp — submittedAt, else createdAt. */
  submittedAt: string;
  submittedByName: string | null;
  /** The person it is waiting on (null = a team / nobody resolvable). */
  awaitingName: string | null;
  /** Their designation (hierarchy level name), or the team / level label. */
  awaitingRole: string;
}

const GIFSY_TEAM = 'Gifsy KYC team';
/** Fallback label when no eligible person can be resolved for a field-approval status. */
const LEVEL_LABEL: Record<string, string> = {
  PENDING_SO_APPROVAL: 'SO',
  PENDING_ASM_APPROVAL: 'ASM',
  PENDING_RSM_APPROVAL: 'RSM',
};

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
 * The in-flight (pending) KYC of each given partner, with who it is waiting on. Same predicate as the
 * create() duplicate guard; tenant-scoped (submitter's clientId + the tenant's hierarchy).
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
): Promise<Map<string, PendingKycInfo>> {
  const out = new Map<string, PendingKycInfo>();
  const partnerIds = [...new Set(args.partnerIds.filter(Boolean))];
  if (partnerIds.length === 0) return out;

  const rows =
    (await prisma.kycSubmission.findMany({
      where: {
        partnerId: { in: partnerIds },
        status: { in: [...KYC_IN_FLIGHT_STATUSES] },
        user: { clientId: args.clientId },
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
    let awaitingRole = GIFSY_TEAM;
    if (r.status in LEVEL_LABEL) {
      awaitingRole = LEVEL_LABEL[r.status];
      // The FIRST candidate the approve guard would accept (role ↔ status, like firstApprove's canFirstApprove).
      for (const id of candidatesBySubmission.get(r.id) ?? []) {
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
    });
  }
  return out;
}
