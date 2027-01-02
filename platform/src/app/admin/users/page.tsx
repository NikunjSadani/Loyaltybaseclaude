'use client';

import { useState, useEffect, useCallback, useMemo } from 'react';
import {
  UserPlus, Search, Building2, ShieldCheck, AlertTriangle, X, CheckCircle2, SquarePen,
} from 'lucide-react';
import { useAdminSession, type AdminRole } from '@/lib/admin-session';
import { useClientConfig } from '@/lib/platform/client-config-context';
import { getAssumedBrand } from '@/lib/auth-client';
import { usePermissions, STAFF_ROLE } from '@/lib/use-permissions';
import { useGifsySettings } from '@/lib/gifsy-settings';
import { hasCampaignAuditFor } from '@/lib/visibility-campaigns-gate';
import { visibilityAuditApi } from '@/lib/visibility-audit';
import {
  EditUserModal,
  ROLE_META,
  roleDisplayLabel,
  VACANT_LOGIN_REACTIVATE_MSG,
  isVacantPlaceholderPhone,
  vacantLoginLabel,
  type AdminUser,
  type EmployeeOptions,
} from '@/components/admin/EditUserModal';

// ── Types ─────────────────────────────────────────────────────────────────────
// AdminUser + EmployeeOptions now live in the shared EditUserModal module (imported
// above) so the Employee Hierarchy tab reuses the exact same editor + types.

interface Pagination {
  page:        number;
  limit:       number;
  total:       number;
  pages:       number;
  hasNextPage: boolean;
  hasPrevPage: boolean;
}

const PAGE_SIZE = 20;

/** Account roles a GIFSY_STAFF may never change (mirrors admin-core.service STAFF_PROTECTED_TARGET_ROLES). */
const STAFF_PROTECTED_ROLES: ReadonlySet<string> = new Set(['CLIENT_ADMIN', 'VENDOR', 'GIFSY_ADMIN', 'GIFSY_STAFF']);
const OWNER_ONLY_REASON = 'Only the Gifsy owner can change this account';
/** Why a staff caller sees no Deactivate / Reactivate on a pending-verification or suspended login. */
const STAFF_STATUS_REASON = 'Only active logins can be deactivated and only deactivated logins reactivated — ask the Gifsy owner to change this status';

/** Status badge — the login's REAL status (a pending-verification login is not "Inactive"). */
function statusBadge(status: string): { label: string; color: string } {
  switch (status) {
    case 'ACTIVE':               return { label: 'Active', color: 'bg-green-50 text-green-700 border-green-200' };
    case 'INACTIVE':             return { label: 'Inactive', color: 'bg-gray-100 text-gray-500 border-gray-200' };
    case 'PENDING_VERIFICATION': return { label: 'Pending verification', color: 'bg-amber-50 text-amber-700 border-amber-200' };
    case 'SUSPENDED':            return { label: 'Suspended', color: 'bg-red-50 text-red-700 border-red-200' };
    default:                     return { label: status, color: 'bg-gray-100 text-gray-500 border-gray-200' };
  }
}

// ── Role display + assignable matrix (UX gate only — backend is the real gate) ──
// ROLE_META is imported from the shared EditUserModal module (single source of truth).

/**
 * Which roles the create form offers, by the CURRENT caller's role AND context. This
 * mirrors the backend `assertRoleAssignable` allow-list (admin-core.service.ts): only a
 * GIFSY_ADMIN in the PLATFORM (gifsy) context may mint a GIFSY_ADMIN. A GIFSY_ADMIN who
 * has assumed a tenant creates users stamped with that tenant's clientId, so minting a
 * GIFSY_ADMIN there would produce a mis-scoped operator — the backend blocks it, and we
 * hide the option to match. This is UX gating ONLY — the backend re-checks and 403s a
 * disallowed role regardless of what the form sends. Sales/partner roles are intentionally
 * excluded here; they have their own flows (/admin/sales + KYC).
 *
 * `platformContext` is true only for an UN-assumed GIFSY operator (platform level). It never needs
 * a tenant id — so no client-side clientId (which the admin session does not reliably know) is used.
 */
function assignableRoles(callerRole: AdminRole | string, platformContext: boolean): string[] {
  if (callerRole === 'GIFSY_ADMIN') {
    return platformContext
      ? ['GIFSY_ADMIN', 'CLIENT_ADMIN', 'MIS_USER'] // platform context
      : ['CLIENT_ADMIN', 'MIS_USER'];               // assumed into a tenant — no GIFSY_ADMIN
  }
  if (callerRole === 'CLIENT_ADMIN') return ['MIS_USER'];
  return []; // MIS_USER and any other admin role cannot create users
}

function roleBadge(role: string, levelName?: string | null) {
  const meta = ROLE_META[role] ?? { label: role, color: 'bg-gray-50 text-gray-600 border-gray-200' };
  return (
    <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium border ${meta.color}`}>
      {roleDisplayLabel(role, levelName)}
    </span>
  );
}

/**
 * The Outlet ID column's "+N" (more outlets this login can operate). A real button so it is
 * reachable by keyboard AND touch (a hover `title` alone never shows on a phone): tapping/pressing
 * toggles the words "and N more outlets" inline. Screen readers always get the words, never "+N".
 */
function MoreOutlets({ count }: { count: number }) {
  const [open, setOpen] = useState(false);
  const words = `and ${count} more outlet${count === 1 ? '' : 's'}`;
  return (
    <button
      type="button"
      onClick={() => setOpen((v) => !v)}
      aria-expanded={open}
      title={words}
      className="text-gray-400 hover:text-gray-600 rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand-primary)]"
    >
      {open ? (
        <span className="font-sans">{words}</span>
      ) : (
        <>
          <span aria-hidden="true">+{count}</span>
          <span className="sr-only">{words}</span>
        </>
      )}
    </button>
  );
}

// ── Create-User modal ───────────────────────────────────────────────────────────

function CreateUserModal({
  roles,
  tenantLabel,
  onClose,
  onCreated,
}: {
  roles:       string[];
  tenantLabel: string;
  onClose:     () => void;
  onCreated:   () => void;
}) {
  const [name,  setName]  = useState('');
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [role,  setRole]  = useState(roles[0] ?? '');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const phoneValid = /^\d{10}$/.test(phone);
  const canSubmit  = name.trim().length > 0 && phoneValid && !!role && !submitting;

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!canSubmit) return;
    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch('/api/admin/users', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({
          name:  name.trim(),
          phone: phone.trim(),
          role,
          ...(email.trim() ? { email: email.trim() } : {}),
        }),
      });
      const body = await res.json().catch(() => ({ success: false, error: 'Unexpected response' }));
      if (res.ok && body.success) {
        onCreated();
        onClose();
      } else {
        // Surface the backend's real message (e.g. phone-exists 400, disallowed-role 403)
        // verbatim — never swallow it.
        setError(body?.error ?? `Could not create user (HTTP ${res.status})`);
      }
    } catch {
      setError('Network error — please try again.');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" role="dialog" aria-modal="true">
      <div className="bg-white rounded-2xl shadow-xl w-full max-w-md max-h-[90vh] overflow-y-auto">
        <div className="flex items-center justify-between px-6 py-4 border-b border-gray-100">
          <h2 className="text-base font-semibold text-gray-900">Create User</h2>
          <button onClick={onClose} className="p-1 rounded hover:bg-gray-100 text-gray-400 hover:text-gray-600 transition-colors" aria-label="Close">
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="px-6 py-5 space-y-4">
          {/* Tenant context reminder inside the modal too */}
          <div className="flex items-start gap-2 bg-blue-50 border border-blue-100 rounded-xl px-3 py-2.5 text-xs text-blue-700">
            <Building2 className="w-3.5 h-3.5 mt-0.5 shrink-0 text-blue-500" />
            <span>This user will be created in <strong>{tenantLabel}</strong>.</span>
          </div>

          <div>
            <label className="block text-xs font-medium text-gray-600 mb-1">Full name</label>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Priya Sharma"
              className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm text-gray-900 focus:outline-none focus:border-[var(--brand-primary)]"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-gray-600 mb-1">Phone (10 digits)</label>
            <input
              type="tel"
              inputMode="numeric"
              value={phone}
              onChange={(e) => setPhone(e.target.value.replace(/\D/g, '').slice(0, 10))}
              placeholder="9830011252"
              className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm text-gray-900 focus:outline-none focus:border-[var(--brand-primary)]"
            />
            {phone.length > 0 && !phoneValid && (
              <p className="text-xs text-red-600 mt-1">Enter a valid 10-digit phone number.</p>
            )}
          </div>

          <div>
            <label className="block text-xs font-medium text-gray-600 mb-1">Role</label>
            <select
              value={role}
              onChange={(e) => setRole(e.target.value)}
              aria-label="Role"
              className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm text-gray-900 bg-white focus:outline-none focus:border-[var(--brand-primary)]"
            >
              {roles.map((r) => (
                <option key={r} value={r}>{ROLE_META[r]?.label ?? r}</option>
              ))}
            </select>
          </div>

          <div>
            <label className="block text-xs font-medium text-gray-600 mb-1">Email <span className="text-gray-400 font-normal">(optional)</span></label>
            <input
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="user@company.com"
              className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm text-gray-900 focus:outline-none focus:border-[var(--brand-primary)]"
            />
          </div>

          {error && (
            <div className="flex items-start gap-2 bg-red-50 border border-red-200 rounded-xl px-3 py-2.5 text-xs text-red-700">
              <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 text-sm font-medium border border-gray-200 text-gray-600 rounded-lg hover:bg-gray-50 transition-colors"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={!canSubmit}
              className="px-4 py-2 text-sm font-semibold bg-[var(--brand-primary)] text-white rounded-lg hover:opacity-90 transition-opacity disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {submitting ? 'Creating…' : 'Create User'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

// ── Page ────────────────────────────────────────────────────────────────────────

export default function AdminUsersPage() {
  const session      = useAdminSession();
  const clientConfig = useClientConfig();

  const [users,   setUsers]   = useState<AdminUser[]>([]);
  const [loading, setLoading] = useState(true);
  const [error,   setError]   = useState<string | null>(null);
  const [search,  setSearch]  = useState('');
  // The search term the CURRENT rows were fetched for (the input runs ahead of the 250ms
  // debounce) — so the no-match message never quotes a term that hasn't been searched yet.
  const [resultsFor, setResultsFor] = useState('');
  const [page,    setPage]    = useState(1);
  const [pagination, setPagination] = useState<Pagination | null>(null);
  const [showCreate, setShowCreate] = useState(false);
  const [editTarget, setEditTarget] = useState<AdminUser | null>(null);
  // Dropdown sources for the employee edit form (levels + candidate managers). Loaded
  // once; harmless (empty) for tenants with no sales hierarchy. 403 for a caller lacking
  // the hierarchy permission just leaves it null (the modal disables those selects).
  const [employeeOptions, setEmployeeOptions] = useState<EmployeeOptions | null>(null);
  const [toast,   setToast]   = useState<string | null>(null);
  // A warning toast (amber) for a save that committed with a problem to report — never a green tick.
  const [toastWarn, setToastWarn] = useState(false);
  // Rows with a status change in flight. A Set (not one id) so two quick toggles on different rows never
  // clear each other's busy state — each request removes ONLY its own id when it settles.
  const [updatingIds, setUpdatingIds] = useState<ReadonlySet<string>>(() => new Set());
  // "Deactivate" asks first (same pattern as the Revoke-sessions confirm); Reactivate goes straight through.
  const [deactivateTarget, setDeactivateTarget] = useState<AdminUser | null>(null);
  // "Revoke sessions" — the user whose sessions are being revoked (confirm modal),
  // plus an in-flight flag so the confirm button can't double-fire.
  const [revokeTarget, setRevokeTarget] = useState<AdminUser | null>(null);
  const [revoking, setRevoking] = useState(false);

  // Tenant context shown near the Create button. A GIFSY operator who has assumed a
  // brand sees that brand's name (the same source the operator banner uses); otherwise
  // the resolved tenant's display name. So a CLIENT_ADMIN created here lands in the
  // CURRENTLY-ACTIVE tenant — exactly what the operator sees.
  const [assumedBrand, setAssumedBrand] = useState<string | null>(null);
  useEffect(() => { setAssumedBrand(getAssumedBrand()); }, []);
  const tenantLabel = assumedBrand ?? clientConfig.branding.displayName;

  // Role-gating context: only an UN-assumed GIFSY operator is at the platform level. A GIFSY
  // operator who has assumed a brand (assumedBrand set) is in a TENANT context, so the
  // GIFSY_ADMIN option is hidden there. Non-GIFSY admins (any tenant — Deoleo, Bajaj, …) are
  // always tenant-scoped; their tenant id is irrelevant to the role list.
  const platformContext = session.role === 'GIFSY_ADMIN' && !assumedBrand;

  const roles = useMemo(
    () => assignableRoles(session.role, platformContext),
    [session.role, platformContext],
  );
  const canCreate = roles.length > 0;

  // Row actions (owner decision 2026-12-23, after two independent audits):
  //   - GIFSY_ADMIN + CLIENT_ADMIN (canCreate): Edit + Revoke sessions + Deactivate/Reactivate, as before.
  //   - GIFSY_STAFF holding users:write (e.g. "Project Manager"): Revoke sessions + Deactivate/Reactivate ONLY —
  //     never Edit (a phone edit on any login would let them OTP-login as it) and never Create — and on NO
  //     client-admin, vendor or operator row (those get a muted "—" with the reason).
  // The server enforces all of it (admin-core.service: status-only PATCH for staff, protected target roles,
  // create refused). Staff gating fails CLOSED: no buttons until the permission set has loaded (no flash),
  // none if the permission source disagrees that the caller is staff, and a retry banner if the load failed.
  const perms = usePermissions();
  const isStaff = session.role === STAFF_ROLE;
  const staffCanWrite = isStaff && perms.ready && perms.role === STAFF_ROLE && perms.has('users:write');
  const canManageRows = canCreate || staffCanWrite;
  /** Rows a staff caller may never act on — only the Gifsy owner can change these accounts. */
  const isStaffProtectedRow = (u: AdminUser) => isStaff && STAFF_PROTECTED_ROLES.has(u.role);
  const canManageRow = (u: AdminUser) => canManageRows && !isStaffProtectedRow(u);
  // Edit is owner / client-admin only (staff never edit).
  const canEditRow = (u: AdminUser) => canCreate && canManageRow(u);
  // Deactivate / Reactivate button. Owner / client admin: unchanged (ACTIVE → Deactivate, anything else → Reactivate).
  // Staff (owner 2026-12-24): ONLY ACTIVE → Deactivate and INACTIVE → Reactivate — never on a pending-verification
  // or suspended login (the server refuses: activating could skip KYC).
  const canStatusAction = (u: AdminUser) => !isStaff || u.status === 'ACTIVE' || u.status === 'INACTIVE';

  // Visibility campaigns tenants only (VISIBILITY-CAMPAIGNS-DESIGN.md "Auditor role"): an "Auditor" badge on MIS users
  // holding a live Visibility Auditor grant. Read from the grants screen's own list (head office / assumed Gifsy only —
  // the same callers who manage grants). Shown while the switch is on OR after a switch-off when the tenant has campaign
  // history (owner 2027-01-02 — auditors keep reviewing); never-campaign tenants (Bajaj) → no request, no badge.
  const gifsySettings = useGifsySettings();
  const canSeeAuditorGrants =
    hasCampaignAuditFor(gifsySettings) &&
    (session.role === 'CLIENT_ADMIN' || (session.role === 'GIFSY_ADMIN' && !!assumedBrand));
  const [auditorIds, setAuditorIds] = useState<ReadonlySet<string>>(() => new Set());
  // A failed grants read is said on screen (never a silent "nobody is an auditor") — campaign tenants only.
  const [auditorGrantsError, setAuditorGrantsError] = useState(false);
  useEffect(() => {
    if (!canSeeAuditorGrants) { setAuditorIds(new Set()); setAuditorGrantsError(false); return; }
    let live = true;
    void visibilityAuditApi.grants().then((r) => {
      if (!live) return;
      if (r.ok) {
        setAuditorGrantsError(false);
        setAuditorIds(new Set(r.data.grants.filter((g) => g.active && g.revokedAt == null).map((g) => g.userId)));
      } else {
        setAuditorGrantsError(true);
      }
    });
    return () => { live = false; };
  }, [canSeeAuditorGrants]);

  const loadUsers = useCallback(() => {
    setLoading(true);
    setError(null);
    const params = new URLSearchParams({ page: String(page), limit: String(PAGE_SIZE) });
    if (search.trim()) params.set('search', search.trim());
    fetch(`/api/admin/users?${params.toString()}`)
      .then((r) => r.json())
      .then((json: { success: boolean; data?: { users: AdminUser[]; pagination?: Pagination }; error?: string }) => {
        if (json.success && json.data) {
          setUsers(json.data.users);
          setPagination(json.data.pagination ?? null);
          setResultsFor(search.trim());
        } else {
          setError(json.error ?? 'Failed to load users');
        }
      })
      .catch(() => setError('Failed to load users'))
      .finally(() => setLoading(false));
  }, [search, page]);

  // Initial + search-debounced load. Re-runs when the search term or page changes.
  useEffect(() => {
    const t = setTimeout(loadUsers, 250);
    return () => clearTimeout(t);
  }, [loadUsers]);

  // Employee edit dropdown sources (levels + managers) — fetched once. On 403 (caller
  // lacks the hierarchy permission) or error, stays null and the employee selects render
  // disabled; editing name/phone/email still works.
  useEffect(() => {
    fetch('/api/admin/sales-users/options')
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => { if (j?.success && j.data) setEmployeeOptions(j.data as EmployeeOptions); })
      .catch(() => {});
  }, []);

  // A new search starts from page 1 (the previous page index is meaningless for a
  // different result set). loadUsers re-fires via its `page` dep.
  useEffect(() => {
    setPage(1);
  }, [search]);

  function showToast(msg: string, warn = false) {
    setToast(msg);
    setToastWarn(warn);
    setTimeout(() => setToast(null), warn ? 8000 : 3000);
  }

  // Revoke every session for the target user. The backend kills the REFRESH path, so
  // the user is signed out within the session window / on their next refresh — not
  // instantly (a live access token stays valid until its TTL). Copy reflects that.
  async function confirmRevokeSessions() {
    if (!revokeTarget) return;
    setRevoking(true);
    try {
      const res = await fetch(`/api/admin/users/${revokeTarget.id}/revoke-sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });
      const body = await res.json().catch(() => ({ success: false }));
      if (res.ok && body.success) {
        showToast('Sessions revoked — the user is signed out within the session window.');
      } else {
        showToast(body?.error ?? 'Could not revoke sessions.');
      }
    } catch {
      showToast('Network error revoking sessions.');
    } finally {
      setRevoking(false);
      setRevokeTarget(null);
    }
  }

  async function toggleStatus(u: AdminUser) {
    const next = u.status === 'ACTIVE' ? 'INACTIVE' : 'ACTIVE';
    // A vacant position's (or former employee's) login is not a person — never switch it back on
    // here (the API refuses too). Say where the position is filled instead.
    if (next === 'ACTIVE' && isVacantPlaceholderPhone(u.phone)) {
      showToast(VACANT_LOGIN_REACTIVATE_MSG, true);
      return;
    }
    if (updatingIds.has(u.id)) return; // already in flight for this row
    setUpdatingIds((prev) => new Set(prev).add(u.id));
    try {
      const res = await fetch(`/api/admin/users/${u.id}`, {
        method:  'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ status: next }),
      });
      const body = await res.json().catch(() => ({ success: false }));
      if (res.ok && body.success) {
        setUsers((prev) => prev.map((x) => (x.id === u.id ? { ...x, status: next } : x)));
      } else {
        showToast(body?.error ?? 'Could not update user status.', true);
      }
    } catch {
      showToast('Network error updating user status.', true);
    } finally {
      setUpdatingIds((prev) => {
        const s = new Set(prev);
        s.delete(u.id); // only OUR id — never another row's in-flight state
        return s;
      });
    }
  }

  /** The user's display name for row-action labels (a vacant / former login never shows its synthetic name). */
  function rowLabel(u: AdminUser): string {
    return vacantLoginLabel(u) ?? u.name;
  }

  /** Row button: Deactivate opens the confirm; Reactivate goes straight through. */
  function onStatusClick(u: AdminUser) {
    if (u.status === 'ACTIVE') setDeactivateTarget(u);
    else void toggleStatus(u);
  }

  async function confirmDeactivate() {
    const u = deactivateTarget;
    if (!u) return;
    setDeactivateTarget(null);
    await toggleStatus(u);
  }

  return (
    <div className="space-y-5 pb-10">
      {/* Header */}
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div>
          <h1 className="text-xl font-bold text-gray-900">User Accounts</h1>
          <p className="text-sm text-gray-500 mt-0.5">
            {canCreate
              ? 'Create and manage admin-tier accounts (Gifsy Admin, Client Admin, MIS User).'
              : staffCanWrite
                ? 'Find a user, deactivate or reactivate their login, or sign them out of all devices.'
                : 'Find and view the user accounts of this program.'}
          </p>
        </div>
        {canCreate && (
          <button
            onClick={() => setShowCreate(true)}
            className="flex items-center gap-1.5 px-4 py-2 bg-[var(--brand-primary)] text-white text-sm font-semibold rounded-xl hover:opacity-90 transition-opacity shrink-0"
          >
            <UserPlus className="w-4 h-4" />
            Create User
          </button>
        )}
      </div>

      {/* Tenant context */}
      <div className="flex items-center gap-2 bg-white border border-gray-200 rounded-xl px-4 py-3 text-sm text-gray-600 shadow-sm">
        <Building2 className="w-4 h-4 text-[var(--brand-primary)] shrink-0" />
        <span>
          {canCreate ? 'Creating users in:' : 'Managing users in:'} <strong className="text-gray-900">{tenantLabel}</strong>
        </span>
      </div>

      {/* Staff permission load failed (transient) — say so and offer a retry; never a silent "no buttons". */}
      {isStaff && perms.error && (
        <div role="alert" className="flex items-center justify-between gap-3 bg-amber-50 border border-amber-200 rounded-xl px-4 py-3 text-sm text-amber-900">
          <span className="flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
            Couldn&apos;t load your permissions, so the row actions are hidden.
          </span>
          <button
            type="button"
            onClick={() => perms.retry()}
            className="px-3 py-1.5 text-xs font-semibold border border-amber-300 rounded-lg hover:bg-amber-100 transition-colors"
          >
            Retry
          </button>
        </div>
      )}

      {canSeeAuditorGrants && auditorGrantsError && (
        <p role="status" data-testid="auditor-badge-error" className="flex items-center gap-2 text-xs text-amber-800">
          <AlertTriangle className="w-3.5 h-3.5 text-amber-600 shrink-0" aria-hidden />
          Couldn&apos;t load Visibility Auditor badges — reload the page to try again.
        </p>
      )}

      {/* Search */}
      <div className="relative max-w-sm">
        <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-300" />
        <input
          type="text"
          placeholder="Name, phone, employee ID, email or outlet ID"
          aria-label="Search users by name, phone, employee ID, email or outlet ID"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="w-full bg-white border border-gray-200 rounded-lg pl-9 pr-4 py-2 text-sm text-gray-900 placeholder:text-gray-400 focus:outline-none focus:border-[var(--brand-primary)]"
        />
      </div>

      {/* Table / states */}
      <div className="bg-white rounded-2xl border border-gray-200 shadow-sm overflow-hidden">
        {loading ? (
          <div className="divide-y divide-gray-100">
            {[0, 1, 2, 3].map((i) => (
              <div key={i} className="flex items-center gap-4 px-5 py-4 animate-pulse">
                <div className="h-4 bg-gray-100 rounded w-40" />
                <div className="h-4 bg-gray-100 rounded w-28" />
                <div className="h-4 bg-gray-100 rounded w-24" />
              </div>
            ))}
          </div>
        ) : error ? (
          <div className="flex flex-col items-center gap-3 py-12 text-center">
            <AlertTriangle className="w-6 h-6 text-amber-500" />
            <p className="text-sm text-gray-600">{error}</p>
            <button
              onClick={loadUsers}
              className="px-4 py-2 text-sm font-medium border border-gray-200 text-gray-700 rounded-lg hover:bg-gray-50 transition-colors"
            >
              Retry
            </button>
          </div>
        ) : users.length === 0 ? (
          <div className="flex flex-col items-center gap-2 py-12 text-center">
            <ShieldCheck className="w-6 h-6 text-gray-300" />
            <p className="text-sm text-gray-500">
              {resultsFor
                ? `No user matches '${resultsFor}'. An outlet without a login won't appear here.`
                : 'No users yet.'}
            </p>
          </div>
        ) : (
          // Horizontal scroll inside the card on narrow screens (the extra Outlet ID column must
          // never push the page itself wider than the viewport).
          <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-gray-100 bg-gray-50">
                <th className="text-left px-5 py-3 text-xs font-medium text-gray-500">Name</th>
                <th className="text-left px-5 py-3 text-xs font-medium text-gray-500">Phone</th>
                <th className="text-left px-5 py-3 text-xs font-medium text-gray-500 whitespace-nowrap">Outlet ID</th>
                <th className="text-left px-5 py-3 text-xs font-medium text-gray-500">Role</th>
                <th className="text-left px-5 py-3 text-xs font-medium text-gray-500">Status</th>
                <th className="text-right px-5 py-3 text-xs font-medium text-gray-500" />
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {users.map((u) => (
                <tr key={u.id} className="hover:bg-gray-50 transition-colors">
                  <td className="px-5 py-3">
                    {/* Never show the synthetic placeholder name/phone raw (L1). */}
                    <p className="font-medium text-gray-900">{vacantLoginLabel(u) ?? u.name}</p>
                    {/* Sales employees: their hierarchy Employee ID (searchable from the box above).
                        A vacant/former login already carries the code in its label — not repeated. */}
                    {u.salesUser?.employeeCode && !isVacantPlaceholderPhone(u.phone) && (
                      <p className="text-xs text-gray-500" data-testid={`employee-id-${u.id}`}>
                        Employee ID: <span className="font-mono">{u.salesUser.employeeCode}</span>
                      </p>
                    )}
                    {u.email && <p className="text-xs text-gray-400">{u.email}</p>}
                  </td>
                  <td className="px-5 py-3 text-gray-600 font-mono text-xs">
                    {isVacantPlaceholderPhone(u.phone) ? '—' : u.phone}
                  </td>
                  <td className="px-5 py-3 text-gray-600 font-mono text-xs whitespace-nowrap" data-testid={`outlet-id-${u.id}`}>
                    {u.outletCode ? (
                      <>
                        {u.outletCode}
                        {(u.additionalOutletCount ?? 0) > 0 && (
                          <>
                            {' '}
                            <MoreOutlets count={u.additionalOutletCount ?? 0} />
                          </>
                        )}
                      </>
                    ) : (
                      <span className="text-gray-300">—</span>
                    )}
                  </td>
                  <td className="px-5 py-3">
                    {roleBadge(u.role, u.salesUser?.hierarchyLevel?.name)}
                    {u.role === 'MIS_USER' && auditorIds.has(u.id) && (
                      <span
                        className="ml-1 inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium border bg-purple-50 text-purple-700 border-purple-200 whitespace-nowrap"
                        data-testid={`auditor-badge-${u.id}`}
                        title="Visibility Auditor — can review campaign photo captures"
                      >
                        Auditor
                      </span>
                    )}
                  </td>
                  <td className="px-5 py-3">
                    {/* Real status, never "Inactive" for a pending / suspended login (staging check 2026-12-24). */}
                    <span
                      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium border whitespace-nowrap ${statusBadge(u.status).color}`}
                      data-testid={`status-${u.id}`}
                    >
                      {statusBadge(u.status).label}
                    </span>
                  </td>
                  <td className="px-5 py-3 text-right">
                    {/* Never offer self-deactivation in the UI (the backend also guards it).
                        For the signed-in user's own row, show a muted dash instead. */}
                    {session.userId && u.id === session.userId ? (
                      <span className="text-xs text-gray-300">—</span>
                    ) : canManageRow(u) ? (
                      <div className="flex items-center justify-end gap-3">
                        {/* Edit: owner / client-admin only (staff never edit). A former employee's closed login
                            (no position any more) is history, not editable. */}
                        {canEditRow(u) && !(isVacantPlaceholderPhone(u.phone) && !u.salesUser) && (
                          <button
                            onClick={() => setEditTarget(u)}
                            className="text-gray-500 hover:text-[var(--brand-primary)] transition-colors"
                            aria-label={`Edit ${rowLabel(u)}`}
                            title="Edit user"
                          >
                            <SquarePen className="w-4 h-4" />
                          </button>
                        )}
                        <button
                          onClick={() => setRevokeTarget(u)}
                          aria-label={`Revoke sessions for ${rowLabel(u)}`}
                          className="text-xs font-medium text-gray-500 hover:text-[var(--brand-primary)] transition-colors"
                        >
                          Revoke sessions
                        </button>
                        {canStatusAction(u) ? (
                          <button
                            onClick={() => onStatusClick(u)}
                            disabled={updatingIds.has(u.id)}
                            aria-busy={updatingIds.has(u.id)}
                            aria-label={`${u.status === 'ACTIVE' ? 'Deactivate' : 'Reactivate'} ${rowLabel(u)}`}
                            className="text-xs font-medium text-gray-500 hover:text-[var(--brand-primary)] transition-colors disabled:opacity-50"
                          >
                            {updatingIds.has(u.id)
                              ? '…'
                              : u.status === 'ACTIVE' ? 'Deactivate' : 'Reactivate'}
                          </button>
                        ) : (
                          // Staff on a pending-verification / suspended login: no status change (server 403s it —
                          // activating could skip KYC). Say why instead of an empty slot.
                          <span className="text-xs text-gray-300" title={STAFF_STATUS_REASON} data-testid={`status-locked-${u.id}`}>
                            <span aria-hidden="true">—</span>
                            <span className="sr-only">{STAFF_STATUS_REASON}</span>
                          </span>
                        )}
                      </div>
                    ) : staffCanWrite && isStaffProtectedRow(u) ? (
                      // Staff who CAN act on other rows: say why this one has no actions (never an empty cell).
                      <span className="text-xs text-gray-300" title={OWNER_ONLY_REASON} data-testid={`owner-only-${u.id}`}>
                        <span aria-hidden="true">—</span>
                        <span className="sr-only">{OWNER_ONLY_REASON}</span>
                      </span>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
        )}
      </div>

      {/* Pagination controls */}
      {!loading && !error && pagination && pagination.pages > 0 && (
        <div className="flex items-center justify-between gap-3 flex-wrap text-sm text-gray-500">
          <span>
            Page <strong className="text-gray-900">{pagination.page}</strong> of{' '}
            <strong className="text-gray-900">{pagination.pages}</strong> ·{' '}
            <strong className="text-gray-900">{pagination.total}</strong> total
          </span>
          <div className="flex items-center gap-2">
            <button
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              disabled={!pagination.hasPrevPage}
              className="px-3 py-1.5 text-xs font-medium border border-gray-200 text-gray-600 rounded-lg hover:bg-gray-50 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
            >
              Previous
            </button>
            <button
              onClick={() => setPage((p) => p + 1)}
              disabled={!pagination.hasNextPage}
              className="px-3 py-1.5 text-xs font-medium border border-gray-200 text-gray-600 rounded-lg hover:bg-gray-50 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
            >
              Next
            </button>
          </div>
        </div>
      )}

      {showCreate && canCreate && (
        <CreateUserModal
          roles={roles}
          tenantLabel={tenantLabel}
          onClose={() => setShowCreate(false)}
          onCreated={() => { showToast('User created.'); loadUsers(); }}
        />
      )}

      {editTarget && canEditRow(editTarget) && (
        <EditUserModal
          user={editTarget}
          roles={roles}
          employeeOptions={employeeOptions}
          onClose={() => setEditTarget(null)}
          onSaved={(r) => {
            // A save that committed with a problem (e.g. sign-out failed) is a WARNING, not a green tick.
            if (r?.warning) showToast(r.warning, true);
            else showToast(r?.message ?? 'User updated.');
            loadUsers();
          }}
        />
      )}

      {/* Revoke-sessions confirm modal */}
      {revokeTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
          role="dialog"
          aria-modal="true"
          onClick={() => { if (!revoking) setRevokeTarget(null); }}
        >
          <div className="bg-white rounded-2xl shadow-xl w-full max-w-md" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between px-6 py-4 border-b border-gray-100">
              <h2 className="text-base font-semibold text-gray-900">Log this user out of all devices?</h2>
              <button
                onClick={() => { if (!revoking) setRevokeTarget(null); }}
                className="p-1 rounded hover:bg-gray-100 text-gray-400 hover:text-gray-600 transition-colors"
                aria-label="Close"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="px-6 py-5 space-y-4">
              <p className="text-sm text-gray-600">
                This revokes all active sessions for{' '}
                <strong className="text-gray-900">{rowLabel(revokeTarget)}</strong>. They are signed out
                within the session window (on their next refresh) — not instantly, as a currently
                valid access token stays usable until it expires.
              </p>
              <div className="flex items-center justify-end gap-2">
                <button
                  onClick={() => setRevokeTarget(null)}
                  disabled={revoking}
                  className="px-4 py-2 text-sm font-medium border border-gray-200 text-gray-600 rounded-lg hover:bg-gray-50 transition-colors disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  onClick={confirmRevokeSessions}
                  disabled={revoking}
                  className="px-4 py-2 text-sm font-semibold bg-red-600 text-white rounded-lg hover:bg-red-700 transition-colors disabled:opacity-50"
                >
                  {revoking ? 'Revoking…' : 'Revoke sessions'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Deactivate confirm modal — same pattern as the Revoke-sessions confirm. */}
      {deactivateTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="deactivate-user-title"
          onClick={() => setDeactivateTarget(null)}
        >
          <div className="bg-white rounded-2xl shadow-xl w-full max-w-md" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between px-6 py-4 border-b border-gray-100">
              <h2 id="deactivate-user-title" className="text-base font-semibold text-gray-900">Deactivate this user?</h2>
              <button
                onClick={() => setDeactivateTarget(null)}
                className="p-1 rounded hover:bg-gray-100 text-gray-400 hover:text-gray-600 transition-colors"
                aria-label="Close"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="px-6 py-5 space-y-4">
              <p className="text-sm text-gray-600">
                <strong className="text-gray-900">{rowLabel(deactivateTarget)}</strong> will no longer be able to
                log in, and is signed out of all devices within the session window. Their phone number is freed for
                another account. You can reactivate them later from this page.
              </p>
              <div className="flex items-center justify-end gap-2">
                <button
                  onClick={() => setDeactivateTarget(null)}
                  className="px-4 py-2 text-sm font-medium border border-gray-200 text-gray-600 rounded-lg hover:bg-gray-50 transition-colors"
                >
                  Cancel
                </button>
                <button
                  onClick={confirmDeactivate}
                  className="px-4 py-2 text-sm font-semibold bg-red-600 text-white rounded-lg hover:bg-red-700 transition-colors"
                >
                  Deactivate
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Success toast */}
      {toast && (
        <div
          role={toastWarn ? 'alert' : 'status'}
          className={`fixed bottom-6 right-6 z-[70] flex items-center gap-2 text-sm font-medium px-4 py-2.5 rounded-xl shadow-lg max-w-md ${toastWarn ? 'bg-amber-50 text-amber-900 border border-amber-300' : 'bg-gray-900 text-white'}`}
        >
          {toastWarn
            ? <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
            : <CheckCircle2 className="w-4 h-4 text-green-400" />}
          {toast}
        </div>
      )}
    </div>
  );
}
