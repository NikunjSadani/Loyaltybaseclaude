/**
 * Scratch cards — the "Approver access" screen (owner 2026-12-07: "MIS user + approve right"): client types + fetch helpers
 * for GET /api/scratch/approvers and PUT /api/scratch/approvers/:userId → backend /v1/scratch/approvers
 * (api/src/scratch/approvals/scratch-approvers.*). Head office (CLIENT_ADMIN) + an assumed Gifsy admin only; the
 * server checks the role, the tenant and that the person is an MIS user of this brand. Never throws.
 */
import { call, type FundResult } from '@/lib/fund';

export interface ScratchApprover {
  userId: string;
  name: string;
  /** e.g. "••••3210" — the full mobile never leaves the server. */
  mobileMasked: string;
  /** status ACTIVE — only ACTIVE users can sign in and be allowed to approve. */
  active: boolean;
  status: string;
  canApprove: boolean;
  grantedAt: string | null;
  grantedBy: string | null;
  /** Set when the server turned the right off by itself (e.g. "Turned off automatically: user was deactivated"). */
  autoRevokedNote: string | null;
}

export interface ScratchApproverList {
  users: ScratchApprover[];
  /** Every MIS user of the brand; the list shows at most a fixed number (`truncated` says when more exist). */
  total: number;
  truncated: boolean;
}

export interface ScratchApproverChange {
  user: ScratchApprover;
  changed: boolean;
  message: string;
}

export const scratchApproversApi = {
  list: (): Promise<FundResult<ScratchApproverList>> => call<ScratchApproverList>('/api/scratch/approvers'),
  set: (userId: string, canApprove: boolean): Promise<FundResult<ScratchApproverChange>> =>
    call<ScratchApproverChange>(`/api/scratch/approvers/${encodeURIComponent(userId)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ canApprove }),
    }),
};
