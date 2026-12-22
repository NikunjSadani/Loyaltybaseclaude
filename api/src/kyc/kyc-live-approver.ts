import type { Prisma } from '@prisma/client';
import { statusForApproverCode } from './kyc-approval.helper';
import { firstActiveApproverId, firstActiveInChain } from '../sales/sales-hierarchy-access.helper';
import type { SalesHierarchyNode } from '../sales/sales-hierarchy.loader';

/**
 * "Follow the LIVE hierarchy" (owner decision 2026-12-22, PLATFORM-WIDE approved).
 *
 * A field-stage KYC (PENDING_SO / ASM / RSM_APPROVAL) is acted on by the person the reporting chain points to RIGHT
 * NOW — not by the level that was stored when it was routed. A manager who left, a position held by a vacant login
 * (no real phone / not ACTIVE / named "Vacant" — the vacant-aware walks), or a position filled after routing all move
 * the KYC to the live approver at the moment of action, on every tenant:
 *
 *  - single-stage: the first live manager above the submitter (firstActiveApproverId; a REMOVED submitter with a
 *    snapshot chain → firstActiveInChain, K1);
 *  - multi-level (Bajaj `multiLevelApproval`): the first live manager above the LAST field approver of the current
 *    cycle (KycService.resolveNextActiveManagerLevel's walk), or above the submitter when nobody approved yet — an
 *    already-approved stage is never re-required.
 *
 * The stored status only says WHICH STAGE was reached; the level shown (and stored when someone acts) is the live
 * approver's level (`statusForApproverCode`). Nobody else may act (no widening) — admins keep their existing paths.
 */
export const FIELD_APPROVAL_STATUSES = ['PENDING_SO_APPROVAL', 'PENDING_ASM_APPROVAL', 'PENDING_RSM_APPROVAL'] as const;
const FIELD_SET = new Set<string>(FIELD_APPROVAL_STATUSES);
export const isFieldApprovalStatus = (s: string | null | undefined): boolean => !!s && FIELD_SET.has(s);

/** The loud line shown when nobody live is left above the rep (panel, list, detail, digest). */
export const NO_ACTIVE_APPROVER_MESSAGE = 'No active manager above this rep — Gifsy/admin action needed';

export interface ApprovalHistoryRow {
  toStatus: string;
  changedByUserId: string | null;
  metadata: unknown;
}

/**
 * The login id of the LAST field approver of the CURRENT approval cycle, from the history newest-first. A row INTO a
 * non-field status (a rejection / re-upload bounce / Gifsy step / the pre-routing states) ends the cycle → nobody.
 */
export function lastFieldApproverUserId(rowsNewestFirst: ApprovalHistoryRow[]): string | null {
  for (const r of rowsNewestFirst) {
    if (!isFieldApprovalStatus(r.toStatus)) return null;
    const stage = (r.metadata as { stage?: unknown } | null)?.stage;
    if (stage === 'FIRST_APPROVER' && r.changedByUserId) return r.changedByUserId;
  }
  return null;
}

/**
 * Pure: the live approver (SalesUser id) for ONE field-stage KYC, or null when nobody live is left in the chain.
 *
 * @param submitter            the submitter's node (deleted nodes included)
 * @param chain                the submission's `submitterManagerChain` snapshot (K1; empty = legacy)
 * @param nodes                the tenant hierarchy incl. deleted nodes, `vacantLogin`-flagged (loadSalesHierarchy)
 * @param multiLevel           the tenant's `multiLevelApproval` flag
 * @param lastApproverNodeId   multi-level only: the SalesUser id of the last field approver of this cycle
 */
export function liveApproverId(args: {
  submitter: SalesHierarchyNode | undefined;
  chain: string[];
  nodes: SalesHierarchyNode[];
  multiLevel: boolean;
  lastApproverNodeId: string | null;
}): string | null {
  const { submitter, nodes, multiLevel, lastApproverNodeId } = args;
  if (!submitter) return null;
  const chain = args.chain ?? [];
  const useChain = submitter.deletedAt != null && chain.length > 0;
  if (multiLevel && lastApproverNodeId) {
    if (useChain) {
      const i = chain.indexOf(lastApproverNodeId);
      if (i >= 0) return firstActiveInChain(chain.slice(i + 1), nodes);
    }
    return firstActiveApproverId(lastApproverNodeId, nodes);
  }
  if (useChain) return firstActiveInChain(chain, nodes);
  return firstActiveApproverId(submitter.id, nodes);
}

export interface LiveApproval {
  /** null = nobody live is left above the rep (NO_ACTIVE_APPROVER_MESSAGE). */
  approverSalesUserId: string | null;
  approverUserId: string | null;
  approverName: string | null;
  approverRole: string | null;
  approverLevelCode: string | null;
  approverLevelName: string | null;
  /** The status to SHOW / store: the live approver's level (stored status when nobody is left). */
  effectiveStatus: string;
  noActiveApprover: boolean;
}

export interface LiveApprovalSubmission {
  id: string;
  status: string;
  userId: string;
  submitterManagerChain?: string[] | null;
}

type LiveApprovalReader = {
  kycStatusHistory: Pick<Prisma.TransactionClient['kycStatusHistory'], 'findMany'>;
  salesUser: Pick<Prisma.TransactionClient['salesUser'], 'findMany'>;
};

/**
 * The live approval of every FIELD-STAGE submission given (others are skipped), for ONE tenant. Reads: the tenant
 * hierarchy (passed in / lazily loaded), the multi-level flag (only when a field-stage row exists), the cycle's history
 * (multi-level tenants only, one query) and the approvers' names + levels (one query). Never throws on a flag-read
 * failure (degrades to single-stage like KycService.isMultiLevelApproval).
 */
export async function resolveLiveApprovals(
  prisma: LiveApprovalReader,
  clientId: string,
  submissions: LiveApprovalSubmission[],
  opts: {
    nodes: SalesHierarchyNode[] | (() => Promise<SalesHierarchyNode[]>);
    multiLevel: () => Promise<boolean>;
  },
): Promise<Map<string, LiveApproval>> {
  const out = new Map<string, LiveApproval>();
  const field = submissions.filter((s) => isFieldApprovalStatus(s.status));
  if (field.length === 0) return out;
  const nodes = typeof opts.nodes === 'function' ? await opts.nodes() : opts.nodes;
  let multiLevel = false;
  try {
    multiLevel = await opts.multiLevel();
  } catch {
    multiLevel = false;
  }
  const byUserId = new Map(nodes.map((n) => [n.userId, n]));

  const lastByKyc = new Map<string, string | null>();
  if (multiLevel) {
    const rows =
      ((await prisma.kycStatusHistory.findMany({
        where: { kycSubmissionId: { in: field.map((s) => s.id) } },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: { kycSubmissionId: true, toStatus: true, changedByUserId: true, metadata: true },
      })) ?? []) as Array<ApprovalHistoryRow & { kycSubmissionId: string }>;
    const grouped = new Map<string, ApprovalHistoryRow[]>();
    for (const r of rows) {
      const arr = grouped.get(r.kycSubmissionId) ?? [];
      arr.push(r);
      grouped.set(r.kycSubmissionId, arr);
    }
    for (const s of field) lastByKyc.set(s.id, lastFieldApproverUserId(grouped.get(s.id) ?? []));
  }

  const approverBySubmission = new Map<string, string | null>();
  for (const s of field) {
    const lastUserId = lastByKyc.get(s.id) ?? null;
    approverBySubmission.set(
      s.id,
      liveApproverId({
        submitter: byUserId.get(s.userId),
        chain: s.submitterManagerChain ?? [],
        nodes,
        multiLevel,
        lastApproverNodeId: lastUserId ? byUserId.get(lastUserId)?.id ?? null : null,
      }),
    );
  }

  const ids = [...new Set([...approverBySubmission.values()].filter((x): x is string => !!x))];
  const people = new Map<string, { userId: string; name: string | null; role: string | null; code: string | null; level: string | null }>();
  if (ids.length > 0) {
    const rows =
      ((await prisma.salesUser.findMany({
        where: { id: { in: ids }, clientId },
        select: {
          id: true,
          userId: true,
          user: { select: { name: true, role: true } },
          hierarchyLevel: { select: { code: true, name: true } },
        },
      })) ?? []) as Array<{
        id: string;
        userId: string;
        user: { name: string | null; role: string | null } | null;
        hierarchyLevel: { code: string; name: string } | null;
      }>;
    for (const r of rows) {
      people.set(r.id, {
        userId: r.userId,
        name: r.user?.name ?? null,
        role: r.user?.role ?? null,
        code: r.hierarchyLevel?.code ?? null,
        level: r.hierarchyLevel?.name ?? null,
      });
    }
  }

  for (const s of field) {
    const id = approverBySubmission.get(s.id) ?? null;
    const p = id ? people.get(id) : undefined;
    if (!id || !p) {
      out.set(s.id, {
        approverSalesUserId: null,
        approverUserId: null,
        approverName: null,
        approverRole: null,
        approverLevelCode: null,
        approverLevelName: null,
        effectiveStatus: s.status,
        noActiveApprover: true,
      });
      continue;
    }
    out.set(s.id, {
      approverSalesUserId: id,
      approverUserId: p.userId,
      approverName: p.name,
      approverRole: p.role,
      approverLevelCode: p.code,
      approverLevelName: p.level,
      effectiveStatus: p.code ? statusForApproverCode(p.code) : s.status,
      noActiveApprover: false,
    });
  }
  return out;
}
