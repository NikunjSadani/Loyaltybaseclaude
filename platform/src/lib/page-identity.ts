/**
 * ⚠️ PLATFORM-WIDE (owner-approved 2026-12-12) — the identity THIS DOCUMENT belongs to ("expected identity").
 *
 * Problem: the session is ONE httpOnly cookie shared by every tab. Tab 1 holds user A's half-filled form; tab 2 signs
 * in as B, a Gifsy operator assumes client Y / exits, or a partner switches outlet. Tab 1's Save would then be
 * authorised, audited and scoped as B / Y / the other outlet. Fix: every same-origin MUTATING `/api/*` request carries
 * the identity this document was rendered for, and the API refuses a mismatch with 409 SESSION_IDENTITY_CHANGED
 * (api/src/common/guards/expected-identity.guard.ts).
 *
 * Source of truth — the SERVER, at document load: the root layout renders <meta name="session-user|session-tenant|
 * session-partner"> from the proxy's verified-token headers (lib/page-identity-meta.ts). They are read ONCE (at install,
 * else at DOMContentLoaded, else on the first write — whichever comes first once the tags are parsed) and never
 * re-read: a later `router.refresh()` re-rendering the tags with a newer session cannot move this page's identity.
 * Nothing is learnt from responses or from live localStorage.
 *
 * The only in-document change: a partner switching outlet IN THIS TAB without a full page load (the picker's
 * router.push) — `notePageOutletSwitched()` (lib/partner-identity.ts switchActivePartner) moves the expected outlet
 * with it. Assume / exit / login / logout always do a full page load, which starts a fresh document.
 *
 * Fail-safe: no tags (signed-out / public page) → no headers → the API does not check (today's behaviour).
 */

export const EXPECTED_USER_HEADER = 'x-expected-user';
export const EXPECTED_TENANT_HEADER = 'x-expected-tenant';
export const EXPECTED_PARTNER_HEADER = 'x-expected-partner';
/** Response marker set by the API on the 409. */
export const SESSION_IDENTITY_MARKER_HEADER = 'x-session-identity';
export const SESSION_IDENTITY_CHANGED_CODE = 'SESSION_IDENTITY_CHANGED';
/** Window event fired once per foreground identity 409 (the shells' full-screen notice listens for it). */
export const SESSION_IDENTITY_CHANGED_EVENT = 'session:identity-changed';
export const SESSION_IDENTITY_CHANGED_MESSAGE = 'This page belongs to a different sign-in. Reload the page to continue.';
/** Mirrors lib/page-identity-meta.ts (kept literal: that module is server-side). */
const META_USER = 'session-user';
const META_TENANT = 'session-tenant';
const META_PARTNER = 'session-partner';
const OWN_PARTNER = 'own';

export interface PageIdentity {
  userId: string | null;
  tenant: string | null;
  /** Partner logins only: the outlet selection the page was loaded for (`own` = no selection). */
  partner: string | null;
}

const EMPTY: PageIdentity = { userId: null, tenant: null, partner: null };
let identity: PageIdentity = { ...EMPTY };
/** True once the identity is settled for this document (read from the tags, or the document parsed without them). */
let settled = false;
/** True once ANY identity 409 came back to this page (foreground or background). Sticky for the document. */
let changedSeen = false;

/**
 * Read the server-rendered identity tags once. Settles when the tags are found, or when the document has finished
 * parsing without them (a signed-out page). Before that (tags not parsed yet) it stays unsettled and is retried.
 */
export function loadPageIdentityFromDocument(): void {
  if (settled || typeof document === 'undefined') return;
  try {
    const read = (name: string) => clean(document.querySelector(`meta[name="${name}"]`)?.getAttribute('content'));
    const userId = read(META_USER);
    if (userId) {
      identity = { userId, tenant: read(META_TENANT), partner: read(META_PARTNER) };
      settled = true;
      return;
    }
    if (document.readyState !== 'loading') settled = true; // parsed, no tags → signed-out page: no identity
  } catch {
    /* never break the page */
  }
}

/** The settled identity (a copy). */
export function getPageIdentity(): PageIdentity {
  loadPageIdentityFromDocument();
  return { ...identity };
}

/**
 * Explicitly set this document's identity (authoritative; settles it). The document tags are the normal source —
 * this is the seam for tests and for any surface that renders outside the root layout.
 */
export function registerPageIdentity(next: { userId: string | null; tenant?: string | null; partner?: string | null }): void {
  identity = { userId: clean(next.userId), tenant: clean(next.tenant), partner: clean(next.partner) };
  settled = true;
}

/**
 * THIS tab switched the partner's active outlet without a full page load: its later writes are for the new outlet.
 * `partnerId` null = back to the login's own outlet. No-op when the page has no partner identity.
 */
export function notePageOutletSwitched(partnerId: string | null): void {
  loadPageIdentityFromDocument();
  if (!identity.partner) return;
  identity = { ...identity, partner: clean(partnerId) ?? OWN_PARTNER };
}

/** The headers to add to a mutating same-origin /api request (empty when no identity is settled). */
export function expectedIdentityHeaders(): Record<string, string> {
  loadPageIdentityFromDocument();
  const out: Record<string, string> = {};
  if (identity.userId) out[EXPECTED_USER_HEADER] = identity.userId;
  if (identity.tenant) out[EXPECTED_TENANT_HEADER] = identity.tenant;
  if (identity.partner) out[EXPECTED_PARTNER_HEADER] = identity.partner;
  return out;
}

/** Is this RESPONSE the API's "this page belongs to a different sign-in" refusal? (status 409 + marker header) */
export function isIdentityChangedResponse(
  res: { status?: number; headers?: { get?: (n: string) => string | null } } | null | undefined,
): boolean {
  try {
    return res?.status === 409 && res?.headers?.get?.(SESSION_IDENTITY_MARKER_HEADER) === 'changed';
  } catch {
    return false;
  }
}

/** Called by the fetch patch (and the POD XHR uploader) when an identity 409 came back to a FOREGROUND request. */
export function notePageIdentityChanged(): void {
  changedSeen = true;
}

/** Has any write from this page been refused for identity? (sticky for the document) */
export function pageIdentityChanged(): boolean {
  return changedSeen;
}

/**
 * Is this FAILED RESULT the identity refusal — whatever wrapper produced it? Use it FIRST in a page's failure branch:
 * on true the page does nothing of its own (the full-screen notice takes over; no conflict reload / re-preview).
 *  - api-client results carry `identityChanged: true` / `code`;
 *  - any wrapper that kept the API's fixed message (`error` / `message`) with status 409;
 *  - any other wrapper that kept the HTTP status: a 409 on a page whose identity was already refused in the
 *    FOREGROUND. That is exact, not a guess: once the identity changed, the API refuses EVERY write from this page
 *    for identity (the guard runs before any handler), so no business 409 can come back to it any more.
 */
export function isIdentityChanged(r: unknown): boolean {
  if (!r || typeof r !== 'object') return false;
  const o = r as { identityChanged?: unknown; code?: unknown; details?: { code?: unknown } | null; status?: unknown };
  if (o.identityChanged === true) return true;
  if (o.code === SESSION_IDENTITY_CHANGED_CODE) return true;
  if (o.details && typeof o.details === 'object' && o.details.code === SESSION_IDENTITY_CHANGED_CODE) return true;
  if (o.status !== 409) return false;
  // A wrapper that kept the API's message (error / message): the guard's fixed sentence is never a business reply.
  const m = r as { error?: unknown; message?: unknown };
  if (m.error === SESSION_IDENTITY_CHANGED_MESSAGE || m.message === SESSION_IDENTITY_CHANGED_MESSAGE) return true;
  return changedSeen;
}

/** Test-only. */
export function __resetPageIdentityForTests(): void {
  identity = { ...EMPTY };
  settled = false;
  changedSeen = false;
}

function clean(v: string | null | undefined): string | null {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t === '' ? null : t;
}
