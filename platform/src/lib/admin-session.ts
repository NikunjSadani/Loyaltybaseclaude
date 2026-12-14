'use client';

/**
 * Admin Session
 *
 * Identity + role come from the stored JWT user (written at login, or by RequireAuth's GET /api/auth/me
 * check — store, then full page load — when a browser has a live cookie but no stored user). Until then the session is the neutral
 * LOADING_SESSION (no name). Local demo only: with NEXT_PUBLIC_DEMO_MODE=true in a non-production build, a
 * localStorage key switches between demo personas (isAdminDemoEnabled).
 *
 * Multi-tenant rules:
 *  - GIFSY_ADMIN  — platform-wide; can access scheme management for any tenant
 *  - CLIENT_ADMIN — tenant-scoped; cannot access scheme management
 *  - All other roles — no admin access
 */

import { useSyncExternalStore } from 'react';
import { getStoredUser } from './auth-client';

export type AdminRole = 'GIFSY_ADMIN' | 'CLIENT_ADMIN' | 'MIS_USER' | 'GIFSY_STAFF';

const ADMIN_ROLES: readonly AdminRole[] = ['GIFSY_ADMIN', 'CLIENT_ADMIN', 'MIS_USER', 'GIFSY_STAFF'];

/** Human-readable role label for the admin shell header. */
export function adminRoleLabel(role: AdminRole): string {
  switch (role) {
    case 'GIFSY_ADMIN':  return 'Gifsy Admin';
    case 'GIFSY_STAFF':  return 'Gifsy Staff';
    case 'MIS_USER':     return 'MIS User';
    case 'CLIENT_ADMIN': return 'Client Admin';
    default:             return 'Client Admin';
  }
}

export interface AdminSession {
  role:              AdminRole;
  // NOTE: deliberately NO `clientId`. The client cannot know the effective tenant reliably (it
  // used to be hard-coded 'deoleo' for EVERY tenant admin and 'gifsy' for an operator even while
  // assumed into a tenant — a prod bug wrote Bajaj's TDS policy onto 'gifsy'). Pages that need the
  // tenant use the clientId returned by their own API GET (or let the API pin it from the JWT).
  name:              string;
  /** The signed-in user's own id (from the stored JWT user). Empty before hydration
   *  or when no real user is present. Drives self-deactivate button-hiding only —
   *  the backend guard is the real protection. */
  userId:            string;
  /** Derived: true only for GIFSY_ADMIN. */
  canManageSchemes:  boolean;
  /** true ONLY on the neutral placeholder (LOADING_SESSION): no real admin user is known yet. Absent on a real
   *  (or explicitly enabled demo) session. Nothing should act on `role` while this is set. */
  loading?:          true;
}

// ─── Pure access-control helpers ─────────────────────────────────────────────

/**
 * Scheme management is a platform-OPERATOR capability. GIFSY_ADMIN (owner) and, RBAC Option-X
 * (P5), GIFSY_STAFF (a limited operator, who reaches the admin shell only while ASSUMED into a
 * granted brand) both qualify — the seed Ops/PM roles carry scheme permissions. CLIENT_ADMIN
 * (tenant admin) is intentionally excluded. NOTE: this gates the OPERATOR nav profile; per-item
 * permission-aware hiding for staff (so a staff sees only the operator surfaces their role can
 * use, rather than the full set with unpermitted items returning a backend 403) is the tracked
 * follow-up — the same "refine once roles are wired" posture the rest of this nav already carries.
 */
export function canManageSchemes(role: AdminRole | string | null): boolean {
  return role === 'GIFSY_ADMIN' || role === 'GIFSY_STAFF';
}

// ─── Demo sessions ───────────────────────────────────────────────────────────

const DEMO_SESSIONS: Record<AdminRole, AdminSession> = {
  GIFSY_ADMIN: {
    role:             'GIFSY_ADMIN',
    name:             'Gifsy Platform Admin',
    userId:           '',
    canManageSchemes: true,
  },
  CLIENT_ADMIN: {
    role:             'CLIENT_ADMIN',
    name:             'Rahul Agarwal',
    userId:           '',
    canManageSchemes: false,
  },
  MIS_USER: {
    role:             'MIS_USER',
    name:             'MIS User',
    userId:           '',
    canManageSchemes: false,
  },
  // RBAC Option-X (P5): a Gifsy operator BELOW the owner. Real identity comes from the stored
  // JWT user (this is only the pre-hydration / not-logged-in placeholder, never a live persona).
  GIFSY_STAFF: {
    role:             'GIFSY_STAFF',
    name:             'Gifsy Staff',
    userId:           '',
    canManageSchemes: true,
  },
};

const ADMIN_SESSION_KEY = 'admin_role_demo';

/**
 * The demo role switch (DEMO_SESSIONS + setDemoAdminRole) is a LOCAL-DEMO convenience only. It is used ONLY when a
 * non-production build explicitly opts in with NEXT_PUBLIC_DEMO_MODE=true (the client twin of the proxy's server-only
 * DEMO_MODE, which the proxy refuses in production). Everywhere else — staging, production, a plain `next dev` — a
 * browser with no stored admin user gets the neutral LOADING_SESSION: never a demo name, never a demo persona.
 * Read at call time (not module load) so tests can toggle it; Next inlines NEXT_PUBLIC_* at build time.
 */
export function isAdminDemoEnabled(): boolean {
  return process.env.NODE_ENV !== 'production' && process.env.NEXT_PUBLIC_DEMO_MODE === 'true';
}

// Neutral placeholder used until a real admin user is stored (and on the server). It carries NO name and no user id,
// and `loading: true` says "the user is not known yet". `role` must be an AdminRole for the type, so it holds the
// least-surprising filler 'CLIENT_ADMIN' — but nothing may act on it: the admin shell and every admin page render
// INSIDE <RequireAuth>, which mounts them only once the real user is stored, and useAdminSession hands a component
// that mounts after that the real session on its very first render (useSyncExternalStore below).
// Identical on server and client (no hydration mismatch).
export const LOADING_SESSION: AdminSession = Object.freeze({
  role:             'CLIENT_ADMIN',
  name:             '',
  userId:           '',
  canManageSchemes: false,
  loading:          true,
}) as AdminSession;

// ─── Storage helpers ─────────────────────────────────────────────────────────

export function getAdminSession(): AdminSession {
  if (typeof window === 'undefined') return LOADING_SESSION;

  // REAL identity: a logged-in admin's name + role come from the JWT user (stored at login, or by RequireAuth's
  // /auth/me check before its full page load). The shell header shows the actual signed-in user — never a fabricated name (#40).
  const user = getStoredUser();
  if (user && (ADMIN_ROLES as readonly string[]).includes(user.role)) {
    const role = user.role as AdminRole;
    return {
      role,
      // No clientId here (see AdminSession) — the tenant comes from the API / brand context.
      name: user.name,
      // The stored JWT user carries a real `id` (StoredUser.id from auth-client);
      // fall back to `sub` then '' so the field is never a fabricated value.
      userId: (user as { id?: string; sub?: string }).id ?? (user as { sub?: string }).sub ?? '',
      canManageSchemes: canManageSchemes(role),
    };
  }

  // No stored admin user. Only an explicitly enabled local demo build gets the demo switch; everyone else gets the
  // neutral loading session (no name, no persona) while RequireAuth resolves the real user or sends them to sign in.
  if (!isAdminDemoEnabled()) return LOADING_SESSION;
  let stored: AdminRole | null = null;
  try {
    stored = localStorage.getItem(ADMIN_SESSION_KEY) as AdminRole | null;
  } catch {
    stored = null;
  }
  const role: AdminRole = stored && stored in DEMO_SESSIONS ? stored : 'CLIENT_ADMIN';
  return {
    ...DEMO_SESSIONS[role],
    canManageSchemes: canManageSchemes(role),
  };
}

/** Demo-only role switch (see isAdminDemoEnabled). Harmless when demo mode is off: the key is then never read. */
export function setDemoAdminRole(role: AdminRole): void {
  if (typeof window !== 'undefined') {
    localStorage.setItem(ADMIN_SESSION_KEY, role);
    notifyAdminSessionChanged();
  }
}

/** Tell every useAdminSession (and usePermissions) in this tab that the stored user changed. A same-tab
 *  localStorage write fires no `storage` event, so same-tab writers (the demo switch) call this. */
export const ADMIN_SESSION_CHANGE_EVENT = 'admin-session-change';
export function notifyAdminSessionChanged(): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(ADMIN_SESSION_CHANGE_EVENT));
}

// ─── React hook ──────────────────────────────────────────────────────────────

function subscribe(onChange: () => void): () => void {
  window.addEventListener(ADMIN_SESSION_CHANGE_EVENT, onChange);
  window.addEventListener('storage', onChange);
  return () => {
    window.removeEventListener(ADMIN_SESSION_CHANGE_EVENT, onChange);
    window.removeEventListener('storage', onChange);
  };
}

// useSyncExternalStore needs a referentially stable snapshot while nothing changed.
let cachedKey: string | null = null;
let cachedSession: AdminSession = LOADING_SESSION;
function clientSnapshot(): AdminSession {
  const next = getAdminSession();
  if (next === LOADING_SESSION) return LOADING_SESSION;
  const key = `${next.role}|${next.name}|${next.userId}|${next.canManageSchemes}`;
  if (key !== cachedKey) {
    cachedKey = key;
    cachedSession = next;
  }
  return cachedSession;
}
function serverSnapshot(): AdminSession {
  return LOADING_SESSION;
}

/**
 * The signed-in admin's session. Server render + the hydration render use LOADING_SESSION (no hydration mismatch, no
 * fabricated identity); a component that mounts AFTER hydration — every admin page and the admin shell, which sit
 * inside RequireAuth — reads the stored user synchronously on its first render, so no role-dependent effect ever
 * runs against the placeholder. Re-reads on `admin-session-change` (same tab) and `storage` (other tabs).
 */
export function useAdminSession(): AdminSession {
  return useSyncExternalStore(subscribe, clientSnapshot, serverSnapshot);
}
