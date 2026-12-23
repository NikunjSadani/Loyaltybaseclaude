'use client';
import { noActiveApproverText } from '@/lib/kyc-live-approver';
import { useOutletTypeLabels } from '@/lib/platform/use-outlet-type-labels';

import React, { useState, useEffect, Suspense } from 'react';
import Link, { LinkPendingHint } from '@/components/navigation/no-prefetch-link';
import { useSearchParams } from 'next/navigation';
import { Plus, Search, ChevronRight, ClipboardList, ArrowUpDown } from 'lucide-react';
import { Card, CardContent, CardHeader } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { EmptyState } from '@/components/ui/empty-state';
import { KYCStatus } from '@/types';
import { cn } from '@/lib/utils';
import { type SalesRole, getRole, hasTeamView, canEnroll, childRoleLabelFor } from '@/lib/sales-role';
import { useClientConfig } from '@/lib/platform/client-config-context';
import { kycSubmissionOrderRank } from '@/lib/kyc-order';
import { kycFiledViaNote } from '@/lib/sales-kyc-link';
import { api } from '@/lib/api-client';
import { getKycSubmissions, getSalesOutlets, getSalesTeam, kycSubmissionsFetchedAt } from '@/lib/cached-reads';
import { ListRefreshControl } from '@/components/sales/list-refresh-control';

interface KYCEntry {
  id: string;
  partnerName: string;
  /** OWNER/contact-person name captured in the KYC form (Gifsy validates against PAN/Aadhaar) */
  ownerName: string;
  firmName: string;
  /** Outlet code assigned to this outlet — shown to help distinguish same-name stores */
  outletCode: string;
  mobile: string;
  status: KYCStatus;
  submittedAt: string;
  updatedAt: string;
  rejectionReason?: string;
  /** ID of the team member (XSR / SO / etc.) who submitted this KYC */
  submittedById?: string;
  /** K1 follow-up: a REMOVED rep's KYC with a filing-time snapshot — the managers above the rep WHEN IT WAS
   *  FILED (+ the rep's own SalesUser id). When present the member filter matches on THIS (member.branchKeys),
   *  never on today's reporting links. Absent for live submitters + legacy rows (current-link match). */
  filingBranchKeys?: string[];
  /** The rep this outlet is ASSIGNED to (login-User id). Member-filter key for
   *  not-started / not-interested / re-entry outlets that have no submission (so no
   *  submitter) — so filtering by a member returns ALL their outlets, not just submitted. */
  assignedUserId?: string;
  /** True for an assigned outlet that has NOT been enrolled yet (no submission) —
   *  synthesised from /api/sales/outlets so the rep's to-do outlets appear here. */
  isNotStarted?: boolean;
  /** True for an assigned outlet marked NOT_INTERESTED by a sales rep — shown
   *  distinctly and NON-actionable (only an admin can re-open it for enrollment). */
  isNotInterested?: boolean;
  /** K2: the owner's KYC was filed via ANOTHER outlet this caller cannot open — status shown, row not a link. */
  filedViaNote?: string;
  programName?: string;
  programCategory?: string;
  outletType?: string;
  /** Live hierarchy (2026-12-22): the server says THIS caller is the live approver — drives "Approval Pending". */
  canAct?: boolean;
  /** Sub-Stockist KYC waiting for an ASM (no active ASM or above): the server's line, shown on the row. Null otherwise —
   *  STANDARD rows render exactly as before. */
  waitingForApproverText?: string | null;
}

interface TeamMember {
  id: string; name: string; employeeCode: string; submitterUserIds: string[];
  /** Filing-time keys of this member's branch (own SalesUser id + removed managers above a promoted member). */
  branchKeys: string[];
}

const APPROVAL_REQUIRED_KEY = 'APPROVAL_REQUIRED' as const;
const UNDER_REVIEW_KEY      = 'UNDER_REVIEW'      as const;
const PENDING_KYC_KEY       = 'PENDING_KYC'       as const;
type FilterKey = 'ALL' | typeof APPROVAL_REQUIRED_KEY | typeof UNDER_REVIEW_KEY | typeof PENDING_KYC_KEY | KYCStatus;
type SortOrder = 'newest' | 'oldest';

/** "Pending KYC" = outlets the rep still needs to act on: never-enrolled
 *  (NOT_STARTED) + saved-but-unsubmitted drafts (PENDING). */
const PENDING_KYC_STATUSES = new Set<KYCStatus>([
  KYCStatus.NOT_STARTED,
  KYCStatus.PENDING,
  KYCStatus.DRAFT,
]);

const UNDER_REVIEW_STATUSES = new Set<KYCStatus>([
  KYCStatus.PENDING_SO_APPROVAL,
  KYCStatus.PENDING_ASM_APPROVAL,
  KYCStatus.PENDING_RSM_APPROVAL,
  KYCStatus.PENDING_GIFSY,
]);

const APPROVAL_REQUIRED_STATUSES = new Set<KYCStatus>([
  KYCStatus.PENDING_SO_APPROVAL,
  KYCStatus.PENDING_ASM_APPROVAL,
  KYCStatus.PENDING_RSM_APPROVAL,
]);

/** "Rejected" family — every reviewer-led feedback state the rep must act on lives
 *  under the single "Rejected" filter/section (owner decision): a full rejection, a
 *  specific-document re-upload request (RE_UPLOAD_REQUIRED, the value the backend
 *  actually writes), and the legacy RESUBMISSION_REQUIRED alias. */
const REJECTED_STATUSES = new Set<KYCStatus>([
  KYCStatus.REJECTED,
  KYCStatus.RE_UPLOAD_REQUIRED,
  KYCStatus.RESUBMISSION_REQUIRED,
]);

const STATUS_FILTERS: { key: FilterKey; label: string }[] = [
  { key: 'ALL',                  label: 'All'               },
  { key: PENDING_KYC_KEY,        label: 'Pending KYC'       },
  { key: APPROVAL_REQUIRED_KEY,  label: 'Approval Pending'  },
  { key: UNDER_REVIEW_KEY,       label: 'Under Review'      },
  { key: KYCStatus.APPROVED,     label: 'Approved'          },
  { key: KYCStatus.REJECTED,     label: 'Rejected'          },
  { key: KYCStatus.RE_KYC_REQUIRED,       label: 'Re-KYC Required' },
  { key: KYCStatus.NOT_INTERESTED,        label: 'Not Interested'  },
];

const kycBadge: Record<KYCStatus, { variant: 'success' | 'warning' | 'danger' | 'info' | 'default'; label: string }> = {
  [KYCStatus.APPROVED]:              { variant: 'success', label: 'Approved'         },
  [KYCStatus.PENDING]:               { variant: 'warning', label: 'Draft'            },
  [KYCStatus.DRAFT]:                 { variant: 'warning', label: 'Pending'          },
  [KYCStatus.SUBMITTED]:             { variant: 'info',    label: 'Submitted'        },
  [KYCStatus.UNDER_REVIEW]:          { variant: 'info',    label: 'In Review'        },
  [KYCStatus.PENDING_SO_APPROVAL]:   { variant: 'warning', label: 'Awaiting SO'      },
  [KYCStatus.PENDING_ASM_APPROVAL]:  { variant: 'warning', label: 'Awaiting ASM'     },
  [KYCStatus.PENDING_RSM_APPROVAL]:  { variant: 'warning', label: 'Awaiting RSM'     },
  [KYCStatus.PENDING_GIFSY]:         { variant: 'info',    label: 'Awaiting Gifsy'   },
  [KYCStatus.REJECTED]:              { variant: 'danger',  label: 'Rejected'         },
  [KYCStatus.RE_UPLOAD_REQUIRED]:    { variant: 'danger',  label: 'Rejected'         },
  [KYCStatus.RESUBMISSION_REQUIRED]: { variant: 'danger',  label: 'Rejected'         },
  [KYCStatus.RE_KYC_REQUIRED]:       { variant: 'warning', label: 'Re-KYC Required'  },
  [KYCStatus.NOT_STARTED]:           { variant: 'default', label: 'KYC Pending'       },
  [KYCStatus.NOT_INTERESTED]:        { variant: 'default', label: 'Not Interested'    },
};


/* ─── Relative date ──────────────────────────────────────────────────────────── */
function relativeDate(dateStr: string): string {
  const diff = Math.floor((Date.now() - new Date(dateStr).getTime()) / 86_400_000);
  if (diff === 0)  return 'Today';
  if (diff === 1)  return 'Yesterday';
  if (diff < 30)   return `${diff} days ago`;
  const months = Math.floor(diff / 30);
  return `${months} month${months !== 1 ? 's' : ''} ago`;
}

/* ─── Collapse multiple submissions for one outlet to the latest (current) one ─── */
/** A rejected attempt + its resubmission are two KycSubmission rows for the SAME
 *  outlet. The list must show each outlet ONCE with its current status, so keep only
 *  the most-recently-updated submission per outletCode. Entries with no outletCode
 *  (a submission not linked to an outlet) are kept individually. */
function dedupeByOutlet(entries: KYCEntry[]): KYCEntry[] {
  const ts = (e: KYCEntry) => new Date(e.updatedAt || e.submittedAt || 0).getTime();
  const latestByOutlet = new Map<string, KYCEntry>();
  const noOutlet: KYCEntry[] = [];
  for (const e of entries) {
    if (!e.outletCode) { noOutlet.push(e); continue; }
    const existing = latestByOutlet.get(e.outletCode);
    if (!existing || ts(e) >= ts(existing)) latestByOutlet.set(e.outletCode, e);
  }
  return [...latestByOutlet.values(), ...noOutlet];
}

/* ─── Row border by status ───────────────────────────────────────────────────── */
function rowBorder(status: KYCStatus, canAct: boolean): string {
  if (canAct) return 'border-l-4 border-l-blue-400';
  if (REJECTED_STATUSES.has(status)) return 'border-l-4 border-l-red-400';
  if (status === KYCStatus.RE_KYC_REQUIRED) return 'border-l-4 border-l-purple-400';
  return '';
}

function KYCListContent() {
  const slug = useClientConfig().slug;
  // Type filter values are outlet-type CODES → tenant display name (Bajaj SSS→"RLP"); Deoleo unchanged.
  const { label: outletTypeLabel } = useOutletTypeLabels();
  const searchParams = useSearchParams();
  const rawStatus = searchParams.get('status');
  const role = getRole();
  const canEnrollRole = canEnroll(role, slug);

  const statusParam: FilterKey | null = rawStatus
    ? rawStatus === APPROVAL_REQUIRED_KEY
      ? APPROVAL_REQUIRED_KEY
      : rawStatus === UNDER_REVIEW_KEY || UNDER_REVIEW_STATUSES.has(rawStatus as KYCStatus)
        ? UNDER_REVIEW_KEY
        : rawStatus === PENDING_KYC_KEY || PENDING_KYC_STATUSES.has(rawStatus as KYCStatus)
          ? PENDING_KYC_KEY
          : REJECTED_STATUSES.has(rawStatus as KYCStatus)
            ? KYCStatus.REJECTED
            : (rawStatus as FilterKey)
    : null;

  const [entries,      setEntries]      = useState<KYCEntry[]>([]);
  const [filter,       setFilter]       = useState<FilterKey>(statusParam ?? 'ALL');
  const [search,       setSearch]       = useState('');
  const [loading,      setLoading]      = useState(true);
  const [sortOrder,    setSortOrder]    = useState<SortOrder>('newest');
  const [memberFilter, setMemberFilter] = useState('');
  const [teamMembers,  setTeamMembers]  = useState<TeamMember[]>([]);
  const [typeFilter,   setTypeFilter]   = useState('');
  const [programFilter, setProgramFilter] = useState('');
  // Refresh control: >0 = the rep asked for fresh lists (bypasses the 60 s cache).
  const [listRefresh, setListRefresh] = useState(0);
  const [listRefreshing, setListRefreshing] = useState(false);
  const [listUpdatedAt, setListUpdatedAt] = useState<Date | null>(null);

  useEffect(() => {
    if (statusParam) setFilter(statusParam);
  }, [statusParam]);

  useEffect(() => {
    interface ApiSubmission {
      id: string; status: string; createdAt: string; updatedAt: string; userId: string;
      reviewerNotes?: string | null;
      filingBranchKeys?: string[];
      canAct?: boolean;
      noActiveApprover?: boolean;
      awaitingMessage?: string | null;
      approverDeclaration?: { signed?: boolean; signedAt?: string | null } | null;
      user: { id: string; name: string; phone: string };
      partner?: {
        id: string;
        businessName: string;
        ownerName?: string;
        phone?: string;
        outlets?: {
          name: string;
          outletCode: string;
          phone?: string;
          programName?: string;
          programCategory?: string;
          outletType?: { code: string } | null;
        }[];
      } | null;
    }

    // Shared 60 s reads (lib/cached-reads.ts): a back-navigation to this list within the TTL makes no request; any
    // write clears them; the refresh control (listRefresh > 0) forces fresh ones.
    const force = listRefresh > 0;
    const kycFetch: Promise<KYCEntry[]> = getKycSubmissions<{ submissions: ApiSubmission[] }>({ force })
      .then((result) => {
        if (!result?.success || !result.data) return [];
        setListUpdatedAt(kycSubmissionsFetchedAt() ?? new Date());
        return (result.data.submissions as ApiSubmission[]).map((s): KYCEntry => ({
          id:              s.id,
          // Store identity = the OUTLET (name/code/phone), NOT the rep. partnerName is
          // kept only as a secondary field; the title/subtitle/chip render the outlet.
          partnerName:     s.partner?.outlets?.[0]?.name ?? s.partner?.businessName ?? s.user.name,
          // OWNER/contact-person name (NOT the rep) — secondary line on the row.
          ownerName:       s.partner?.ownerName ?? '',
          firmName:        s.partner?.outlets?.[0]?.name ?? s.partner?.businessName ?? s.user.name,
          outletCode:      s.partner?.outlets?.[0]?.outletCode ?? '',
          mobile:          s.partner?.outlets?.[0]?.phone ?? s.partner?.phone ?? '',
          status:          s.status as KYCStatus,
          submittedAt:     s.createdAt,
          updatedAt:       s.updatedAt,
          rejectionReason: s.reviewerNotes ?? undefined,
          submittedById:   s.userId,
          filingBranchKeys: s.filingBranchKeys?.length ? s.filingBranchKeys : undefined,
          programName:     s.partner?.outlets?.[0]?.programName ?? '',
          programCategory: s.partner?.outlets?.[0]?.programCategory ?? '',
          outletType:      s.partner?.outlets?.[0]?.outletType?.code ?? '',
          canAct:          s.canAct === true,
          // Sub-Stockist KYC only (approverDeclaration non-null on its rows): "Waiting for an ASM …" said on the row.
          waitingForApproverText:
            s.noActiveApprover === true && s.approverDeclaration != null ? noActiveApproverText(s) : null,
        }));
      })
      .catch(() => [] as KYCEntry[]);

    // The rep's assigned outlets that have NOT been enrolled yet (NOT_STARTED) have
    // no submission, so they never appear in /api/kyc. Pull them from the roster and
    // surface them here. Fetched for ALL sales roles (rep + downline) so that:
    //  - NOT_STARTED → actionable "Pending KYC" entries that link to enrollment, but
    //    ONLY for the roles who enroll (canEnroll — XSR / SO / ASM);
    //  - NOT_INTERESTED → shown DISTINCTLY and NON-actionable for ALL roles (only an
    //    admin can re-open such an outlet for enrollment).
    const canEnrollNow = canEnroll(role, slug);
    const outletsFetch: Promise<KYCEntry[]> = getSalesOutlets({ force })
      .then((body): KYCEntry[] => {
        if (!body?.success || !body.data) return [];
        const outlets = (body.data.outlets ?? []) as any[];

        // ASSIGNMENT-scoped view of EVERY outlet in the caller's subtree, tagged with its
        // derived KYC status — the source of truth for "which outlets are mine". An outlet
        // shows to its assignee XSR AND everyone up the chain (SO/ASM/…), in ANY state,
        // regardless of WHO filed the KYC. (The submitter-scoped /api/kyc only returns KYCs
        // the caller or their downline FILED, so an outlet an UPLINE submitted on the
        // assignee's behalf — e.g. an ASM enrolling an XSR's outlet — would otherwise be
        // invisible to the SO/XSR it's tagged to. Owner 2026-07-03.) buildOutlets returns the
        // derived kycStatus + kycId + assigned rep, so we synthesise every state here; the
        // submitter-scoped list then only adds outlets NOT in this subtree (reassignment edge).
        const synth: KYCEntry[] = outlets
          // NOT_STARTED only surfaces for roles that can start enrollment (the CTA); other
          // roles can't act on an un-started outlet, so keep it out of their queue.
          .filter((o) => canEnrollNow || o.kycStatus !== 'NOT_STARTED')
          .map((o): KYCEntry => ({
            // Deep-link to the (assignee-aware getOne) submission detail via kycId; fall back
            // to the outlet CUID for NOT_STARTED (no submission → the new-KYC wizard).
            id:          o.kycId || o.id,
            partnerName: o.name,
            ownerName:   '',
            firmName:    o.name,
            outletCode:  o.outletCode ?? '',
            mobile:      o.mobile ?? '',
            status:      o.kycStatus as KYCStatus,
            submittedAt: o.kycSubmittedAt ?? '',
            updatedAt:   o.kycSubmittedAt ?? '',
            isNotStarted:    o.kycStatus === 'NOT_STARTED',
            isNotInterested: o.kycStatus === 'NOT_INTERESTED',
            filedViaNote:    kycFiledViaNote(o) ?? undefined,
            assignedUserId:  o.assignedUserId ?? undefined,
            programName:     o.programName ?? '',
            programCategory: o.programCategory ?? '',
            outletType:      o.type ?? '',
          }));

        return synth;
      })
      .catch(() => [] as KYCEntry[]);

    const teamFetch = hasTeamView(role)
      ? getSalesTeam({ force })
          .then((body) => {
            if (body?.success && body.data) {
              setTeamMembers((body.data.members ?? []).map((m: any) => ({
                id: m.id,
                name: m.name,
                employeeCode: (m.employeeCode ?? '') as string,
                submitterUserIds: (m.submitterUserIds ?? []) as string[],
                branchKeys: (m.branchKeys ?? [m.id]) as string[],
              })));
            }
          })
          .catch(() => {})
      : Promise.resolve();

    Promise.all([kycFetch, outletsFetch, teamFetch])
      .then(([subs, synthesised]) => {
        // Synthesised entries come from the ASSIGNMENT-scoped /api/sales/outlets and carry
        // the authoritative derived status (NOT_STARTED / NOT_INTERESTED / RE_KYC_REQUIRED —
        // kycIntent + reKycFlags aware). On an outletCode collision they WIN over the
        // submitter-scoped /api/kyc submission (which only knows the raw stored status), so a
        // re-KYC'd or not-interested outlet reads correctly and never duplicates.
        const synthRaw = synthesised ?? [];
        const synthCodes = new Set(synthRaw.map((e) => e.outletCode).filter(Boolean));
        // K1 follow-up (audit #6): the synthesised entry wins a collision, but it must not drop the submission's
        // filing-time branch keys — a removed rep's KYC would otherwise lose its snapshot placement in the member
        // filter. Keys from the outlet's latest colliding submission(s) are merged in (union). Nothing else is taken.
        const keysByCode = new Map<string, Set<string>>();
        for (const sub of subs ?? []) {
          if (!sub.outletCode || !synthCodes.has(sub.outletCode) || !sub.filingBranchKeys?.length) continue;
          const set = keysByCode.get(sub.outletCode) ?? new Set<string>();
          sub.filingBranchKeys.forEach((k) => set.add(k));
          keysByCode.set(sub.outletCode, set);
        }
        // Live hierarchy: canAct comes from the KYC list (the server's live-approver verdict) — carried onto the
        // synthesised row of the same submission.
        const actIds = new Set((subs ?? []).filter((s) => s.canAct).map((s) => s.id));
        const synth = synthRaw.map((e) => {
          const keys = e.outletCode ? keysByCode.get(e.outletCode) : undefined;
          const withAct = actIds.has(e.id) ? { ...e, canAct: true } : e;
          return keys ? { ...withAct, filingBranchKeys: [...new Set([...(withAct.filingBranchKeys ?? []), ...keys])] } : withAct;
        });
        const subsNoCollision = (subs ?? []).filter((s) => !s.outletCode || !synthCodes.has(s.outletCode));
        setEntries([...synth, ...dedupeByOutlet(subsNoCollision)]);
      })
      .finally(() => { setLoading(false); setListRefreshing(false); });
  }, [role, listRefresh]);

  const typeOptions    = Array.from(new Set(entries.map((e) => e.outletType).filter(Boolean))) as string[];
  const programOptions = Array.from(new Set(entries.map((e) => e.programName).filter(Boolean))) as string[];

  // Member filter = the selected direct report's WHOLE branch: an entry matches when
  // its submitter is anywhere in that member's sub-tree (self + downline), resolved
  // server-side into submitterUserIds (owner 2026-07-03).
  const selectedMember = memberFilter ? teamMembers.find((m) => m.id === memberFilter) : undefined;
  const selectedMemberUserIds = memberFilter
    ? new Set(selectedMember?.submitterUserIds ?? [])
    : null;
  // K1 follow-up: a removed rep's KYC carries its FILING-TIME branch (filingBranchKeys) and belongs to the
  // member whose branchKeys it shares — same snapshot rule as the list scope + the approval gate.
  const selectedMemberBranchKeys = memberFilter ? new Set(selectedMember?.branchKeys ?? []) : null;
  // Audit #3: a snapshot that names NO current member option (e.g. a new layer was inserted between the viewer and
  // the filing-time branch, so none of today's direct reports is in the chain) would vanish from every member. Such a
  // row falls back to today's reporting links (submitterUserIds), like a legacy row.
  const allMemberBranchKeys = new Set(teamMembers.flatMap((m) => m.branchKeys));

  // XSRs are field reps who don't approve KYCs — the "Approval Pending" (pending-my-
  // approval) filter is meaningless for them, so drop it from the XSR status dropdown.
  const statusFilters = role === 'XSR'
    ? STATUS_FILTERS.filter((f) => f.key !== APPROVAL_REQUIRED_KEY)
    : STATUS_FILTERS;

  const filtered = entries
    .filter((e) => {
      // A member matches when the entry was SUBMITTED by someone in their branch, OR the
      // outlet is ASSIGNED to someone in their branch (covers not-started/re-entry outlets
      // that have no submission) — so "filter by member" returns ALL their outlets.
      // A removed rep's KYC with a filing-time snapshot matches ONLY by that snapshot (a manager who moved
      // since does not take it along); live submitters + legacy rows keep today's reporting links.
      const snapshotPlaced = !!e.filingBranchKeys?.some((k) => allMemberBranchKeys.has(k));
      const matchesMember = !selectedMemberUserIds
        || (snapshotPlaced
          ? e.filingBranchKeys!.some((k) => selectedMemberBranchKeys!.has(k))
          : !!e.submittedById && selectedMemberUserIds.has(e.submittedById))
        || (!!e.assignedUserId && selectedMemberUserIds.has(e.assignedUserId));
      const matchesType = !typeFilter || e.outletType === typeFilter;
      const matchesProgram = !programFilter || e.programName === programFilter;
      const matchesStatus =
        filter === 'ALL'                 ? true :
        filter === PENDING_KYC_KEY       ? PENDING_KYC_STATUSES.has(e.status) :
        // Live hierarchy (2026-12-22): "Approval Pending" = the KYCs the server says THIS caller can act on (canAct),
        // at any level (an escalated ASM / RSM / NSM included) — never a role-vs-status guess.
        filter === APPROVAL_REQUIRED_KEY ? e.canAct === true :
        filter === UNDER_REVIEW_KEY      ? (UNDER_REVIEW_STATUSES.has(e.status) && e.canAct !== true) :
        filter === KYCStatus.REJECTED    ? REJECTED_STATUSES.has(e.status) :
        e.status === filter;
      const matchesSearch =
        e.partnerName.toLowerCase().includes(search.toLowerCase()) ||
        e.firmName.toLowerCase().includes(search.toLowerCase()) ||
        e.mobile.includes(search) ||
        e.outletCode.toLowerCase().includes(search.toLowerCase());
      return matchesMember && matchesStatus && matchesSearch && matchesType && matchesProgram;
    })
    .sort((a, b) => {
      // Primary: owner-specified status order for the KYC-Submissions list
      // (Re-KYC → Rejected → Pending → Approved → Not Interested).
      const ra = kycSubmissionOrderRank(a.status);
      const rb = kycSubmissionOrderRank(b.status);
      if (ra !== rb) return ra - rb;
      // Secondary tiebreak within a status bucket: date, respecting the toggle.
      const da = new Date(a.updatedAt).getTime() || 0;
      const db = new Date(b.updatedAt).getTime() || 0;
      return sortOrder === 'newest' ? db - da : da - db;
    });

  return (
    <div className="space-y-5 fade-in">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2 min-w-0">
          <h1 className="text-xl font-bold text-gray-900">KYC Submissions</h1>
          <ListRefreshControl
            updatedAt={listUpdatedAt}
            refreshing={listRefreshing}
            onRefresh={() => { setListRefreshing(true); setListRefresh((n) => n + 1); }}
          />
        </div>
        {canEnrollRole && (
          <Link href="/sales/kyc/new">
            <Button variant="primary" size="sm">
              <Plus className="h-4 w-4" />New Enrollment
            </Button>
          </Link>
        )}
      </div>

      {/* Search */}
      <div className="relative">
        <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-gray-400" />
        <input
          type="text"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search by name, firm or mobile..."
          className="w-full pl-9 pr-4 py-2.5 rounded-xl border border-gray-200 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]/20 focus:border-[var(--brand-primary)]"
        />
      </div>

      {/* Team member filter — only visible for managers (SO and above) */}
      {hasTeamView(role) && teamMembers.length > 0 && (
        <div className="flex items-center gap-2">
          <label htmlFor="member-filter" className="sr-only">Team Member</label>
          <select
            id="member-filter"
            value={memberFilter}
            onChange={(e) => setMemberFilter(e.target.value)}
            className={cn(
              'flex-1 rounded-xl border border-gray-200 bg-white px-3 py-2 text-xs font-medium text-gray-700',
              'focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]/20 focus:border-[var(--brand-primary)]',
              memberFilter ? 'border-[var(--brand-primary)] text-[var(--brand-primary)] font-semibold' : '',
            )}
          >
            <option value="">{`All ${childRoleLabelFor(slug, role) ?? 'Members'}`}</option>
            {teamMembers.map((m) => (
              <option key={m.id} value={m.id}>
                {m.employeeCode ? `${m.employeeCode} · ${m.name}` : m.name}
              </option>
            ))}
          </select>
        </div>
      )}

      {/* Status filter dropdown + sort control */}
      <div className="flex items-center gap-2">
        <select
          data-testid="kyc-status-filter"
          value={filter}
          onChange={(e) => setFilter(e.target.value as FilterKey)}
          className={cn(
            'flex-1 rounded-xl border border-gray-200 bg-white px-3 py-2 text-xs font-medium text-gray-700',
            'focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]/20 focus:border-[var(--brand-primary)]',
            filter !== 'ALL' ? 'border-[var(--brand-primary)] text-[var(--brand-primary)] font-semibold' : '',
          )}
        >
          {statusFilters.map((f) => (
            <option key={f.key} value={f.key}>{f.label}</option>
          ))}
        </select>
        {/* Sort toggle */}
        <button
          onClick={() => setSortOrder((s) => s === 'newest' ? 'oldest' : 'newest')}
          className="shrink-0 flex items-center gap-1 text-[11px] font-semibold text-gray-500 border border-gray-200 rounded-full px-2.5 py-1.5 bg-white hover:border-gray-300 transition-colors"
          title={sortOrder === 'newest' ? 'Showing newest first' : 'Showing oldest first'}
        >
          <ArrowUpDown className="h-3 w-3" />
          {sortOrder === 'newest' ? 'Newest' : 'Oldest'}
        </button>
      </div>

      {/* Outlet Type + Program filters */}
      {(typeOptions.length > 0 || programOptions.length > 0) && (
        <div className="flex items-center gap-2">
          {typeOptions.length > 0 && (
            <select
              data-testid="kyc-type-filter"
              value={typeFilter}
              onChange={(e) => setTypeFilter(e.target.value)}
              className={cn(
                'flex-1 rounded-xl border border-gray-200 bg-white px-3 py-2 text-xs font-medium text-gray-700',
                'focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]/20 focus:border-[var(--brand-primary)]',
                typeFilter ? 'border-[var(--brand-primary)] text-[var(--brand-primary)] font-semibold' : '',
              )}
            >
              <option value="">Outlet Types</option>
              {typeOptions.map((t) => (
                <option key={t} value={t}>{outletTypeLabel(t, t)}</option>
              ))}
            </select>
          )}
          {programOptions.length > 0 && (
            <select
              data-testid="kyc-program-filter"
              value={programFilter}
              onChange={(e) => setProgramFilter(e.target.value)}
              className={cn(
                'flex-1 rounded-xl border border-gray-200 bg-white px-3 py-2 text-xs font-medium text-gray-700',
                'focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]/20 focus:border-[var(--brand-primary)]',
                programFilter ? 'border-[var(--brand-primary)] text-[var(--brand-primary)] font-semibold' : '',
              )}
            >
              <option value="">All Programs</option>
              {programOptions.map((p) => (
                <option key={p} value={p}>{p}</option>
              ))}
            </select>
          )}
        </div>
      )}

      {loading ? (
        <div className="flex items-center justify-center min-h-48"><Spinner size="lg" /></div>
      ) : filtered.length === 0 ? (
        <EmptyState
          icon={<ClipboardList className="h-8 w-8" />}
          title="No KYC submissions"
          description="No entries match your current filter."
        />
      ) : (
        <Card>
          <CardContent className="px-0 py-0">
            <div className="divide-y divide-gray-50">
              {filtered.map((entry) => {
                const { variant, label } = kycBadge[entry.status];
                const borderClass = rowBorder(entry.status, entry.canAct === true);
                // Un-enrolled outlets have no submission to open → start enrollment instead,
                // deep-linking the outlet so the new-KYC wizard pre-selects it (entry.id is the
                // Outlet CUID for synthesised NOT_STARTED rows; the wizard reads ?outletId).
                const href = entry.isNotStarted ? `/sales/kyc/new?outletId=${entry.id}` : `/sales/kyc/${entry.id}`;

                const rowBody = (
                  <>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <p className="text-sm font-semibold text-gray-900 truncate">{entry.firmName}</p>
                        <Badge variant={variant}>{label}</Badge>
                      </div>
                      <div className="flex items-center gap-1.5 mt-0.5 flex-wrap">
                        <p className="text-xs text-gray-500">
                          {[entry.ownerName, entry.mobile].filter(Boolean).join(' · ')}
                        </p>
                        {entry.outletCode && (
                          <span
                            data-testid="kyc-entry-outlet-code"
                            className="text-[10px] font-mono font-semibold text-gray-400 bg-gray-100 px-1.5 py-0.5 rounded"
                          >
                            {entry.outletCode}
                          </span>
                        )}
                        {entry.programName && (
                          <span className="text-[10px] font-semibold text-[var(--brand-primary)] bg-[var(--brand-primary)]/10 px-1.5 py-0.5 rounded">
                            {entry.programName}{entry.programCategory ? ` · ${entry.programCategory}` : ''}
                          </span>
                        )}
                      </div>
                      {entry.rejectionReason && (
                        <p className="text-xs text-red-600 mt-0.5 truncate">Reason: {entry.rejectionReason}</p>
                      )}
                      {entry.waitingForApproverText && (
                        <p data-testid="kyc-row-waiting-asm" className="text-xs font-semibold text-red-700 mt-0.5">{entry.waitingForApproverText}</p>
                      )}
                      <p className="text-xs text-gray-400 mt-0.5">
                        {entry.isNotInterested
                          ? 'Marked not interested — admin can re-open for enrollment'
                          : entry.filedViaNote
                            ? entry.filedViaNote
                            : entry.isNotStarted
                            ? 'Tap to start enrollment'
                              : `Updated ${relativeDate(entry.updatedAt)}`}
                      </p>
                    </div>
                    <ChevronRight
                      className={cn(
                        'h-4 w-4 shrink-0',
                        entry.isNotInterested ? 'text-gray-200' : 'text-gray-300',
                      )}
                    />
                  </>
                );

                // NOT_INTERESTED outlets are NON-actionable for sales — only an admin can
                // re-open them — so render a plain (non-navigating) row, not a link.
                // K2: a KYC filed via another outlet this caller cannot open is shown (status + note) but never
                // linked — no dead detail link and no "start KYC" for an owner who already has one.
                if (entry.isNotInterested || entry.filedViaNote) {
                  return (
                    <div
                      key={entry.id}
                      data-testid={entry.isNotInterested ? 'kyc-not-interested-row' : 'kyc-filed-via-row'}
                      className={`flex items-center gap-3 px-4 py-3.5 ${borderClass}`}
                    >
                      {rowBody}
                    </div>
                  );
                }

                return (
                  <Link
                    key={entry.id}
                    href={href}
                    className={`relative flex items-center gap-3 px-4 py-3.5 hover:bg-gray-50 transition-colors ${borderClass}`}
                  >
                    {rowBody}
                    <LinkPendingHint />
                  </Link>
                );
              })}
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  );
}

export default function KYCListPage() {
  return (
    <Suspense fallback={<Spinner size="lg" />}>
      <KYCListContent />
    </Suspense>
  );
}
