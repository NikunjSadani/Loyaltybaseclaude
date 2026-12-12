/**
 * ⚠️ PLATFORM-WIDE (owner-approved 2026-12-12) — expected-identity check, SERVER half.
 *
 * The root layout (a server component) renders WHO this document was rendered for as <meta> tags, from the request
 * headers the proxy (src/proxy.ts forwardAuthed) set out of the VERIFIED session token at the moment the page was
 * requested — including the token the proxy just minted on a page-navigation silent refresh:
 *   - session-user    ← x-user-id        (JWT sub)
 *   - session-tenant  ← x-user-client-id (JWT clientId: the assumed client for an operator in a brand)
 *   - session-partner ← partner roles only: x-active-partner-id (the `active_partner_id` outlet selection), or
 *                       `own` when there is no selection (= the login's own outlet; the API resolves it the same way)
 * All three are stripped from client input by the proxy, so a browser cannot forge them into its own page.
 * The browser reads them ONCE per document (lib/page-identity.ts) and stamps its writes with them.
 *
 * No session (public pages: /auth/*, /sc/*) → no tags → the browser sends no identity → the API does not check.
 * Ids only — the same values GET /auth/me already returns to this browser.
 */

export const META_SESSION_USER = 'session-user';
export const META_SESSION_TENANT = 'session-tenant';
export const META_SESSION_PARTNER = 'session-partner';
export const OWN_PARTNER = 'own';
const PARTNER_ROLES = new Set(['SSS', 'WHOLESALER', 'SUB_STOCKIST']);

export interface PageIdentityMeta {
  user: string;
  tenant: string;
  partner: string | null;
}

/** The identity to render for this request, or null when the proxy forwarded no verified user. */
export function pageIdentityMeta(h: { get(name: string): string | null }): PageIdentityMeta | null {
  const user = clean(h.get('x-user-id'));
  const tenant = clean(h.get('x-user-client-id'));
  // Every real session token carries a clientId (the API's TenantGuard refuses one without). No tenant = not a
  // verified session (e.g. DEMO_MODE's fake x-user-id) → render nothing rather than a half identity.
  if (!user || !tenant) return null;
  const role = clean(h.get('x-user-role'));
  const partner = role && PARTNER_ROLES.has(role) ? clean(h.get('x-active-partner-id')) ?? OWN_PARTNER : null;
  return { user, tenant, partner };
}

function clean(v: string | null | undefined): string | null {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t === '' ? null : t;
}
