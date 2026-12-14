/**
 * ⚠️ PLATFORM-WIDE (owner-approved 2026-12-12) — the window.fetch patch for the expected-identity check
 * (model: lib/page-identity.ts · server tags: lib/page-identity-meta.ts · enforcement:
 * api/src/common/guards/expected-identity.guard.ts).
 *
 * Installed when the module that imports it is EVALUATED in the browser (components/auth/SessionExpiryGuard.tsx,
 * imported by the root layout) — before any page effect fires a request. For every same-origin `/api/*` call it:
 *  - on a MUTATING call (POST/PUT/PATCH/DELETE) outside `/api/auth/*`, adds `x-expected-user` / `x-expected-tenant`
 *    (and `x-expected-partner` for partner logins) — the identity the document was rendered for;
 *  - on the API's identity 409 (status 409 + `x-session-identity: changed`) to a FOREGROUND request: marks the page
 *    as changed (`isIdentityChanged()` then recognises the refusal in any wrapper that kept the status) and fires
 *    `session:identity-changed` (the shells' full-screen notice). A background request (`X-Background: 1` — a poll,
 *    a nudge, a push unsubscribe) does neither: no notice loop, and no mark that could make a later business 409
 *    look like an identity refusal (its caller still recognises it by the API's exact message).
 *    The response itself is handed back unchanged.
 * Never throws and never changes anything else about a request.
 */

import { BACKGROUND_HEADER, isSameOriginApi } from '@/lib/client-medium';
import { isWriteMethod, methodOf } from '@/lib/session-cache';
import {
  SESSION_IDENTITY_CHANGED_EVENT,
  expectedIdentityHeaders,
  isIdentityChangedResponse,
  loadPageIdentityFromDocument,
  notePageIdentityChanged,
} from '@/lib/page-identity';

function pathOf(input: RequestInfo | URL): string {
  try {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : (input as Request).url;
    return new URL(raw, typeof window !== 'undefined' ? window.location.origin : 'http://localhost').pathname;
  } catch {
    return '';
  }
}

function requestHeadersOf(input: RequestInfo | URL, init: RequestInit | undefined): Headers {
  try {
    return new Headers(
      init?.headers !== undefined
        ? init.headers
        : typeof Request !== 'undefined' && input instanceof Request
          ? input.headers
          : undefined,
    );
  } catch {
    return new Headers();
  }
}

/** Is this an automatic/background request (`X-Background: 1`)? */
export function isBackgroundRequest(input: RequestInfo | URL, init: RequestInit | undefined): boolean {
  return requestHeadersOf(input, init).get(BACKGROUND_HEADER) === '1';
}

/**
 * The init to send: unchanged unless this is a same-origin mutating /api call (outside /api/auth/*) AND the page has
 * an identity; then the same init with the expected-identity headers added. A Request's own headers are preserved
 * (fetch replaces them only when init.headers is given, so they are copied in first). Exported for tests.
 */
export function withExpectedIdentity(input: RequestInfo | URL, init: RequestInit | undefined): RequestInit | undefined {
  if (!isSameOriginApi(input)) return init;
  if (pathOf(input).startsWith('/api/auth/')) return init;
  if (!isWriteMethod(methodOf(input, init))) return init;
  const extra = expectedIdentityHeaders();
  const keys = Object.keys(extra);
  if (keys.length === 0) return init;
  const headers = requestHeadersOf(input, init);
  for (const k of keys) headers.set(k, extra[k]);
  return { ...(init ?? {}), headers };
}

/**
 * Handle a response: an identity 409 marks the page and — foreground only — raises the notice event.
 * Exported for the XHR uploader (components/pod/OrderPodPanel.tsx) and tests.
 */
export function noteIdentityResponse(
  res: { status?: number; headers?: { get?: (n: string) => string | null } } | null | undefined,
  opts: { background: boolean; url?: string },
): boolean {
  if (!isIdentityChangedResponse(res)) return false;
  // Only a FOREGROUND refusal marks the page (the mark lets isIdentityChanged() read a bare 409 as identity): a stale
  // background poll / nudge must never make a later real business 409 look like an identity refusal.
  if (opts.background) return true;
  notePageIdentityChanged();
  if (typeof window !== 'undefined') {
    try {
      window.dispatchEvent(new CustomEvent(SESSION_IDENTITY_CHANGED_EVENT, { detail: { url: opts.url ?? '' } }));
    } catch {
      /* never break a fetch */
    }
  }
  return true;
}

let installed = false;

/** Patch window.fetch once (idempotent, browser-only, never throws). */
export function installPageIdentityFetch(): void {
  if (installed || typeof window === 'undefined' || typeof window.fetch !== 'function') return;
  installed = true;
  try {
    // Read the server-rendered identity tags now; if the parser hasn't reached them yet, as soon as it has.
    loadPageIdentityFromDocument();
    if (typeof document !== 'undefined' && document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => loadPageIdentityFromDocument(), { once: true });
    }
    const original = window.fetch.bind(window);
    const patched: typeof window.fetch = async (input, init) => {
      let nextInit = init;
      let api = false;
      try {
        api = isSameOriginApi(input);
        if (api) nextInit = withExpectedIdentity(input, init);
      } catch {
        nextInit = init; // tagging must never break a request
      }
      const res = await original(input, nextInit);
      if (api) {
        try {
          if (res.status === 409) noteIdentityResponse(res, { background: isBackgroundRequest(input, nextInit), url: pathOf(input) });
        } catch {
          /* never break a fetch */
        }
      }
      return res;
    };
    window.fetch = patched;
  } catch {
    installed = false;
  }
}

/** Test-only: forget the install so a test can patch a fresh window.fetch. */
export function __resetPageIdentityFetchForTests(): void {
  installed = false;
}
