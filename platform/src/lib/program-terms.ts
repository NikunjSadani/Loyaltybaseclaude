'use client';

/* ─── Programme Terms & Conditions (per tenant, owner request 2026-12-14) ─────────────────────────────────────────
   GET  /api/program-terms           → { terms: { id, versionLabel, uploadedAt } | null } for the SIGNED-IN user's own
                                        tenant. null (none uploaded / read failed) → callers render EXACTLY what they
                                        rendered before this feature.
   POST /api/program-terms/view-url  → { url, id, versionLabel } — a short-lived SIGNED `/api/help/media?token=…` URL,
                                        minted ON TAP through the normal client (which silently refreshes an expired
                                        session first). The signed URL needs no cookie, so it also opens in Safari from
                                        an iOS home-screen app; a plain `/api/*` link would show raw 401 JSON there.
   The offered document's `id` is sent with the KYC consent so the record cites exactly what the page offered.
   See platform/docs/plans/PROGRAM-TERMS.md.
─────────────────────────────────────────────────────────────────────────────────────────────────────────────────── */

import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '@/lib/api-client';

export interface ProgramTerms {
  id: string;
  versionLabel: string;
  uploadedAt: string;
}

export const PROGRAM_TERMS_OPEN_ERROR = 'Could not open the Terms & Conditions. Check your connection and try again.';

/** Only ever open our own signed media route (never a server-supplied absolute / javascript: URL). */
export function safeSignedTermsUrl(url: unknown): string | null {
  return typeof url === 'string' && url.startsWith('/api/help/media?token=') ? url : null;
}

/**
 * One read. `ok: false` = the read FAILED (network / 5xx / malformed) — callers keep what they had, so a weak signal
 * never hides a shown link (which would make the consent omit the id → a false "terms were updated" 409). `ok: true`
 * with `terms: null` is a REAL "no document".
 */
export async function fetchProgramTerms(): Promise<{ ok: true; terms: ProgramTerms | null } | { ok: false }> {
  try {
    const res = await api.get<{ terms: ProgramTerms | null }>('/api/program-terms');
    if (!res.success || !res.data || !('terms' in res.data)) return { ok: false };
    const t = res.data.terms;
    if (t === null) return { ok: true, terms: null };
    if (!t || typeof t.id !== 'string' || !t.id) return { ok: false };
    return { ok: true, terms: { id: t.id, versionLabel: String(t.versionLabel ?? ''), uploadedAt: String(t.uploadedAt ?? '') } };
  } catch {
    return { ok: false };
  }
}

/**
 * The signed-in user's programme T&C (null = none configured / not loaded yet) + `loaded` (a read has SUCCEEDED at
 * least once) + `reload`. Re-read when the tab becomes visible again; a failed read keeps the last known value.
 */
export function useProgramTerms(): { terms: ProgramTerms | null; loaded: boolean; reload: () => void } {
  const [terms, setTerms] = useState<ProgramTerms | null>(null);
  const [loaded, setLoaded] = useState(false);
  const alive = useRef(true);
  const reload = useCallback(() => {
    void fetchProgramTerms().then((r) => {
      if (!alive.current || !r.ok) return;
      setTerms((prev) => (prev && r.terms && prev.id === r.terms.id && prev.versionLabel === r.terms.versionLabel ? prev : r.terms));
      setLoaded(true);
    });
  }, []);
  useEffect(() => {
    alive.current = true;
    reload();
    const onVisible = () => { if (document.visibilityState === 'visible') reload(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => { alive.current = false; document.removeEventListener('visibilitychange', onVisible); };
  }, [reload]);
  return { terms, loaded, reload };
}

/**
 * Open the current terms PDF in a new tab. The tab is opened SYNCHRONOUSLY inside the tap (so no popup blocker), the
 * signed URL is minted, then the tab is pointed at it. If the browser gave no tab handle (some home-screen apps), the
 * minted URL is returned as `fallbackUrl` for the caller to show as a tappable "Open the PDF" link. Any failure closes
 * the blank tab and returns a clear error — never a raw JSON page.
 */
export async function openProgramTerms(): Promise<{ ok: true; fallbackUrl?: string; id: string } | { ok: false; error: string }> {
  let w: Window | null = null;
  try {
    w = window.open('', '_blank');
    if (w) {
      try {
        w.document.title = 'Terms & Conditions';
        w.document.body.textContent = 'Opening the Terms & Conditions…';
      } catch { /* cross-origin / closed — ignore */ }
    }
  } catch {
    w = null;
  }
  const res = await api.post<{ url?: string; id?: string }>('/api/program-terms/view-url', {});
  const data = res.success ? res.data : undefined;
  const url = safeSignedTermsUrl(data?.url);
  if (!url) {
    try { w?.close(); } catch { /* ignore */ }
    const error = !res.success && res.status === 404
      ? 'The Terms & Conditions are not available right now. Please try again later.'
      : PROGRAM_TERMS_OPEN_ERROR;
    return { ok: false, error };
  }
  const id = String(data?.id ?? '');
  if (w && !w.closed) {
    try {
      w.opener = null;
      w.location.replace(url);
      return { ok: true, id };
    } catch { /* fall through to the tappable fallback */ }
  }
  return { ok: true, fallbackUrl: url, id };
}

/** The signed URL lives 15 min (api PROGRAM_TERMS_TOKEN_TTL_SEC); the fallback link is dropped a minute before that. */
export const PROGRAM_TERMS_FALLBACK_MAX_AGE_MS = 14 * 60 * 1000;

/**
 * UI state for a "Read the Terms & Conditions" control. `onOpened(id)` lets the page re-read if the id moved on.
 * `offeredId` = the document the page currently OFFERS (null = none). The "Open the PDF" fallback link is only shown
 * while it points at that document: when the offered document changes (new upload / 409 / first load) or the signed
 * URL is about to expire (~14 min), the link is dropped so a stale tap can never open an old version or a dead link —
 * the rep taps "Read" again, which mints a fresh URL. Omit `offeredId` (undefined) to skip the document check.
 */
export function useOpenProgramTerms(onOpened?: (id: string) => void, offeredId?: string | null) {
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fallback, setFallback] = useState<{ url: string; id: string; mintedAt: number } | null>(null);
  const open = useCallback(async () => {
    setError(null);
    setFallback(null);
    setOpening(true);
    try {
      const r = await openProgramTerms();
      if (!r.ok) setError(r.error);
      else {
        if (r.fallbackUrl) setFallback({ url: r.fallbackUrl, id: r.id, mintedAt: Date.now() });
        onOpened?.(r.id);
      }
    } finally {
      setOpening(false);
    }
  }, [onOpened]);

  // The offered document changed → a fallback minted for a different document is stale: drop it.
  useEffect(() => {
    if (offeredId === undefined) return;
    setFallback((f) => (f && f.id !== offeredId ? null : f));
  }, [offeredId]);

  // Expiry: drop the link before the signed URL dies (timer, plus a check on return — background tabs throttle timers).
  useEffect(() => {
    if (!fallback) return;
    const expired = () => Date.now() - fallback.mintedAt >= PROGRAM_TERMS_FALLBACK_MAX_AGE_MS;
    const drop = () => setFallback((f) => (f === fallback ? null : f));
    const t = setTimeout(drop, Math.max(0, fallback.mintedAt + PROGRAM_TERMS_FALLBACK_MAX_AGE_MS - Date.now()));
    const onVisible = () => { if (document.visibilityState === 'visible' && expired()) drop(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => { clearTimeout(t); document.removeEventListener('visibilitychange', onVisible); };
  }, [fallback]);

  // Render-time guard too, so a stale link never shows for even one render between the change and the effect.
  const fallbackUrl = fallback && (offeredId === undefined || fallback.id === offeredId) ? fallback.url : null;
  return { open, opening, error, fallbackUrl };
}
