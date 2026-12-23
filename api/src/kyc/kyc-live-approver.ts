import type { Prisma } from '@prisma/client';
import { statusForApproverCode } from './kyc-approval.helper';
import { firstActiveApproverId, firstActiveInChain, isLiveActiveNode, managerChainOf } from '../sales/sales-hierarchy-access.helper';
import type { SalesHierarchyNode } from '../sales/sales-hierarchy.loader';

/**
 * "Follow the LIVE hierarchy" (owner decision 2026-12-22, PLATFORM-WIDE approved) — design:
 * platform/docs/plans/KYC-LIVE-HIERARCHY.md.
 *
 * A field-stage KYC (PENDING_SO / ASM / RSM_APPROVAL) is acted on by the person the reporting chain points to RIGHT
 * NOW — not by the level that was stored when it was routed. A manager who left, a position held by a vacant login
 * (no real phone / not ACTIVE / named "Vacant" — the vacant-aware walks), or a position filled after routing all move
 * the KYC to the live approver at the moment of action, on every tenant:
 *
 *  - single-stage: the first live manager above the submitter (firstActiveApproverId; a REMOVED submitter with a
 *    snapshot chain → firstActiveInChain, K1);
 *  - multi-level (Bajaj `multiLevelApproval`): nobody approved yet this round → as single-stage; after a field approval
 *    → the first live manager IN THE SUBMITTER'S CHAIN (live links; the snapshot for a removed rep) whose level is ABOVE
 *    the level that already approved this round. Never the submitter, never anyone outside the rep's chain, never a
 *    re-ask of an approved stage — even when that approver has since moved / left the rep's chain.
 *
 * The stored status only says WHICH STAGE was reached; the level shown (and stored when someone acts) is the live
 * approver's level (`statusForApproverCode`). Nobody else may act (no widening) — admins keep their existing paths.
 */
export const FIELD_APPROVAL_STATUSES = ['PENDING_SO_APPROVAL', 'PENDING_ASM_APPROVAL', 'PENDING_RSM_APPROVAL'] as const;
const FIELD_SET = new Set<string>(FIELD_APPROVAL_STATUSES);
export const isFieldApprovalStatus = (s: string | null | undefined): boolean => !!s && FIELD_SET.has(s);

/**
 * The ONE text shown when nobody live is left above the rep (KYC list banner + row tag, KYC details, pending panel,
 * digest). Admin surfaces add a link to the Employee hierarchy page.
 */
export const NO_ACTIVE_APPROVER_MESSAGE =
  "No active manager above this rep. Fix it in Hierarchy: add a phone/name to their manager's position, or change who the rep reports to.";

/**
 * Sub-Stockist KYC (owner 2026-12-23, SUBSTOCKIST-KYC.md §5.1): the declaration must be signed at ASM level or above,
 * so a policy KYC with no live ASM-or-above in the rep's chain WAITS (the SO's approval never ends the manager stage).
 * Shown in place of NO_ACTIVE_APPROVER_MESSAGE for those KYCs.
 */
export const SS_WAITING_FOR_ASM_MESSAGE = 'Waiting for an ASM — no active ASM or above for this outlet.';
const SUBSTOCKIST_POLICY_VALUE = 'SUBSTOCKIST_ASM_DECLARATION';
/** A Sub-Stockist-policy KYC always follows the multi-level climb (whatever the tenant flag says). */
export const forcesMultiLevel = (s: { kycPolicy?: string | null }): boolean => s.kycPolicy === SUBSTOCKIST_POLICY_VALUE;

/** Sales ladder rank by level code (the internal codes are the same on every tenant; Bajaj only relabels them). */
const LEVEL_RANK: Record<string, number> = { XSR: 1, SO: 2, ASM: 3, RSM: 4, ZNM: 5, NSM: 6 };
/** The rank of the level a field status is waiting for (PENDING_RSM = the RSM bucket). */
const STATUS_RANK: Record<string, number> = { PENDING_SO_APPROVAL: 2, PENDING_ASM_APPROVAL: 3, PENDING_RSM_APPROVAL: 4 };
export const levelRank = (code: string | null | undefined): number | null =>
  code ? LEVEL_RANK[String(code).trim().toUpperCase()] ?? null : null;

export interface ApprovalHistoryRow {
  fromStatus?: string | null;
  toStatus: string;
  changedByUserId: string | null;
  metadata: unknown;
}

/**
 * The LAST field approval of the CURRENT round, from the history newest-first: who approved and AT WHICH LEVEL (the
 * row's `fromStatus` — the acted level since 2026-12-22, the routed level = the approver's level before). A row INTO a
 * non-field status (a rejection / re-upload bounce / Gifsy step / the pre-routing states) ends the round → null.
 */
export function lastFieldApproval(rowsNewestFirst: ApprovalHistoryRow[]): { userId: string; approvedRank: number } | null {
  for (const r of rowsNewestFirst) {
    if (!isFieldApprovalStatus(r.toStatus)) return null;
    const stage = (r.metadata as { stage?: unknown } | null)?.stage;
    if (stage === 'FIRST_APPROVER' && r.changedByUserId) {
      const approvedRank = r.fromStatus ? STATUS_RANK[r.fromStatus] : undefined;
      if (approvedRank) return { userId: r.changedByUserId, approvedRank };
    }
  }
  return null;
}

/**
 * Pure: the live approver (SalesUser id) for ONE field-stage KYC, or null when nobody live is left in the chain.
 *
 * @param submitter     the submitter's node (deleted nodes included)
 * @param chain         the submission's `submitterManagerChain` snapshot (K1; empty = legacy)
 * @param nodes         the tenant hierarchy incl. deleted nodes, `vacantLogin`-flagged (loadSalesHierarchy)
 * @param multiLevel    the tenant's `multiLevelApproval` flag
 * @param approvedRank  multi-level only: the rank of the level that already approved this round (null = nobody yet)
 * @param rankOf        multi-level only: SalesUser id → level rank, for the submitter's chain
 */
export function liveApproverId(args: {
  submitter: SalesHierarchyNode | undefined;
  chain: string[];
  nodes: SalesHierarchyNode[];
  multiLevel: boolean;
  approvedRank?: number | null;
  rankOf?: Map<string, number>;
}): string | null {
  const { submitter, nodes, multiLevel } = args;
  if (!submitter) return null;
  const chain = args.chain ?? [];
  const useChain = submitter.deletedAt != null && chain.length > 0;
  if (multiLevel && args.approvedRank != null) {
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const repChain = (useChain ? chain : managerChainOf(submitter.id, nodes)).filter((id) => id !== submitter.id);
    for (const id of repChain) {
      const n = byId.get(id);
      const rank = args.rankOf?.get(id);
      if (n && isLiveActiveNode(n) && rank != null && rank > args.approvedRank) return id;
    }
    return null;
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
  /** The loud text for `noActiveApprover` (the Sub-Stockist "Waiting for an ASM" text, else the generic one). */
  awaitingMessage?: string;
}

export interface LiveApprovalSubmission {
  id: string;
  status: string;
  userId: string;
  submitterManagerChain?: string[] | null;
  /** Sub-Stockist KYC: a policy submission always uses the multi-level climb (forcesMultiLevel). */
  kycPolicy?: string | null;
}

type LiveApprovalReader = {
  kycStatusHistory: Pick<Prisma.TransactionClient['kycStatusHistory'], 'findMany'>;
  salesUser: Pick<Prisma.TransactionClient['salesUser'], 'findMany'>;
};

/**
 * The live approval of every FIELD-STAGE submission given (others are skipped), for ONE tenant. Reads:
 *  - the tenant hierarchy (passed in / lazily loaded) and the multi-level flag (only when a field-stage row exists);
 *  - multi-level only, and only for rows PAST the first stage (a PENDING_SO row can't have an approval this round): the
 *    history of those rows (minimal columns, one query) + the level of every node in those reps' chains (one query);
 *  - the approvers' names + levels (one query).
 * Bajaj scale (~hundreds of in-flight field KYCs, ~5 history rows each, chains ≤ 6): a few thousand small rows at most.
 * Never throws on a flag-read failure (degrades to single-stage like KycService.isMultiLevelApproval).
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
  // Per submission: the tenant flag, OR a Sub-Stockist-policy KYC (which always climbs — SUBSTOCKIST-KYC.md §5.1).
  const mlFor = (s: LiveApprovalSubmission): boolean => multiLevel || forcesMultiLevel(s);
  const byUserId = new Map(nodes.map((n) => [n.userId, n]));

  const approvedRankByKyc = new Map<string, number>();
  const rankOf = new Map<string, number>();
  if (field.some(mlFor)) {
    const pastFirst = field.filter((s) => mlFor(s) && s.status !== 'PENDING_SO_APPROVAL');
    if (pastFirst.length > 0) {
      const rows =
        ((await prisma.kycStatusHistory.findMany({
          where: { kycSubmissionId: { in: pastFirst.map((s) => s.id) } },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          select: { kycSubmissionId: true, fromStatus: true, toStatus: true, changedByUserId: true, metadata: true },
        })) ?? []) as Array<ApprovalHistoryRow & { kycSubmissionId: string }>;
      const grouped = new Map<string, ApprovalHistoryRow[]>();
      for (const r of rows) {
        const arr = grouped.get(r.kycSubmissionId) ?? [];
        arr.push(r);
        grouped.set(r.kycSubmissionId, arr);
      }
      const chainIds = new Set<string>();
      for (const s of pastFirst) {
        const last = lastFieldApproval(grouped.get(s.id) ?? []);
        if (!last) continue;
        approvedRankByKyc.set(s.id, last.approvedRank);
        const sub = byUserId.get(s.userId);
        if (!sub) continue;
        const chain = sub.deletedAt != null && (s.submitterManagerChain ?? []).length > 0
          ? s.submitterManagerChain ?? []
          : managerChainOf(sub.id, nodes);
        chain.forEach((id) => chainIds.add(id));
      }
      if (chainIds.size > 0) {
        const levels =
          ((await prisma.salesUser.findMany({
            where: { id: { in: [...chainIds] }, clientId },
            select: { id: true, hierarchyLevel: { select: { code: true } } },
          })) ?? []) as Array<{ id: string; hierarchyLevel: { code: string } | null }>;
        for (const l of levels) {
          const r = levelRank(l.hierarchyLevel?.code);
          if (r != null) rankOf.set(l.id, r);
        }
      }
    }
  }

  const approverBySubmission = new Map<string, string | null>();
  for (const s of field) {
    approverBySubmission.set(
      s.id,
      liveApproverId({
        submitter: byUserId.get(s.userId),
        chain: s.submitterManagerChain ?? [],
        nodes,
        multiLevel: mlFor(s),
        approvedRank: approvedRankByKyc.get(s.id) ?? null,
        rankOf,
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
        awaitingMessage: forcesMultiLevel(s) ? SS_WAITING_FOR_ASM_MESSAGE : NO_ACTIVE_APPROVER_MESSAGE,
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
