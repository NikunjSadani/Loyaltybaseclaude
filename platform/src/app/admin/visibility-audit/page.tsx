'use client';

/**
 * /admin/visibility-audit — the client Visibility Audit (Visibility campaigns, VISIBILITY-CAMPAIGNS-DESIGN.md "Screens"):
 * the campaign-capture queue + review drawer for a Visibility Auditor (MIS user with a grant), head office
 * (CLIENT_ADMIN) and an assumed Gifsy admin. Everyone else gets a plain note and no API call. Whether the tenant has
 * campaigns on, whether the MIS user holds a grant and whether a Gifsy admin is working inside the client are all
 * decided by the server — its refusal is shown as-is (a tenant without campaigns, e.g. Bajaj, sees only that).
 *
 * Nav entry: wired by the navigation lane (VISIBILITY_AUDIT_ROUTE in lib/visibility-audit.ts).
 */
import { ClipboardCheck, Loader2 } from 'lucide-react';
import { useAdminSession } from '@/lib/admin-session';
import { VisibilityAuditQueue, type AuditViewerRole } from '@/components/admin/VisibilityAuditQueue';

const AUDIT_ROLES: readonly string[] = ['MIS_USER', 'CLIENT_ADMIN', 'GIFSY_ADMIN'];

export default function VisibilityAuditPage() {
  const session = useAdminSession();
  const role = session.role as string;

  const subtitle =
    role === 'MIS_USER'
      ? 'Check each campaign capture: approve it, reject it (the rep can take it again this month) or put it on hold for head office.'
      : 'Check campaign captures. Captures put on hold by your Visibility Auditors wait here for your decision; you can decide waiting ones too.';

  return (
    <div className="space-y-5 fade-in">
      <div>
        <h1 className="flex items-center gap-2 text-lg font-bold text-gray-900">
          <ClipboardCheck className="h-5 w-5 text-[var(--brand-primary)]" aria-hidden /> Visibility audit
        </h1>
        {!session.loading && AUDIT_ROLES.includes(role) && <p className="text-xs text-gray-600">{subtitle}</p>}
      </div>
      {session.loading ? (
        <div className="flex items-center justify-center py-16" role="status">
          <Loader2 className="h-6 w-6 animate-spin text-gray-300" aria-hidden />
          <span className="sr-only">Loading…</span>
        </div>
      ) : !AUDIT_ROLES.includes(role) ? (
        <p role="status" data-testid="audit-role-note" className="rounded-2xl border border-gray-200 bg-white px-4 py-6 text-sm text-gray-700">
          The visibility audit is for Visibility Auditors, head office and Gifsy admins.
        </p>
      ) : (
        <VisibilityAuditQueue role={role as AuditViewerRole} />
      )}
    </div>
  );
}
