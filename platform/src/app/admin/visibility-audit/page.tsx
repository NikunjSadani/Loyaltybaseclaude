'use client';

/**
 * /admin/visibility-audit — the client Visibility Audit (Visibility campaigns, VISIBILITY-CAMPAIGNS-DESIGN.md "Screens"):
 * the visibility-capture queue (standing + campaign captures) + review drawer for a Visibility Auditor (MIS user with a grant), head office
 * (CLIENT_ADMIN) and an assumed Gifsy admin. Everyone else gets a plain note and no API call. Whether the tenant has
 * campaigns on, whether the MIS user holds a grant and whether a Gifsy admin is working inside the client are all
 * decided by the server — its refusal is shown as-is (a tenant without campaigns, e.g. Bajaj, sees only that).
 *
 * Nav entry: wired by the navigation lane (VISIBILITY_AUDIT_ROUTE in lib/visibility-audit.ts).
 */
import { useEffect, useState } from 'react';
import { ClipboardCheck, Loader2 } from 'lucide-react';
import { useAdminSession } from '@/lib/admin-session';
import { getAssumedBrand } from '@/lib/auth-client';
import { VisibilityAuditQueue, type AuditViewerRole } from '@/components/admin/VisibilityAuditQueue';

const AUDIT_ROLES: readonly string[] = ['MIS_USER', 'CLIENT_ADMIN', 'GIFSY_ADMIN'];

export default function VisibilityAuditPage() {
  const session = useAdminSession();
  const role = session.role as string;
  // The client a Gifsy admin has assumed (the same display name the operator banner shows); read after mount.
  const [assumedBrand, setAssumedBrand] = useState<string | null>(null);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- localStorage read after mount (hydration-safe)
    setAssumedBrand(getAssumedBrand());
  }, []);

  const subtitle =
    role === 'MIS_USER'
      ? 'Check each visibility capture — standing and campaign: approve it, reject it (the rep can take it again this month) or put it on hold for head office.'
      : role === 'GIFSY_ADMIN'
        // Owner 2027-01-01 (Q4): Gifsy is VIEW-ONLY on a campaigns tenant's visibility photos — the server sends
        // canApprove/canReject/canHold=false + readOnlyReason on every capture; the subtitle says so up front.
        ? `You are viewing as a Gifsy admin for ${assumedBrand?.trim() || 'this client'}. You can view every visibility capture here — standing and campaign — but decisions belong to the client’s Visibility Auditors and head office.`
        : 'Check visibility captures — standing and campaign. Captures put on hold by your Visibility Auditors wait here for your decision; you can decide waiting ones too.';

  return (
    <div className="space-y-5 fade-in">
      <div>
        <h1 className="flex items-center gap-2 text-lg font-bold text-gray-900">
          <ClipboardCheck className="h-5 w-5 text-[var(--brand-primary)]" aria-hidden /> Visibility audit
        </h1>
        {!session.loading && AUDIT_ROLES.includes(role) && (
          <p className="text-xs text-gray-600" data-testid="audit-subtitle">
            {subtitle}
          </p>
        )}
      </div>
      {session.loading ? (
        <div className="flex items-center justify-center gap-2 py-16 text-sm text-gray-500" role="status" aria-live="polite">
          <Loader2 className="h-6 w-6 animate-spin text-gray-300" aria-hidden />
          <span>Loading…</span>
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
