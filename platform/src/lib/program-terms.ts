'use client';

/* ─── Programme Terms & Conditions (per tenant, owner request 2026-12-14) ─────────────────────────────────────────
   GET /api/program-terms → { terms: { versionLabel, uploadedAt, url } | null } for the SIGNED-IN user's own tenant.
   `url` (/api/program-terms/file) streams the current PDF inline; the session cookie authenticates it, so a plain
   `<a target="_blank">` works on the rep's phone. A tenant with no uploaded document → null → callers render no
   link (the KYC consent text stays plain; the partner profile hides its "Terms & Conditions" item).
   Any failure (network / 403 / older API) also → null: a missing link is the honest fallback, never a dead button.
   See platform/docs/plans/PROGRAM-TERMS.md.
─────────────────────────────────────────────────────────────────────────────────────────────────────────────────── */

import { useEffect, useState } from 'react';
import { api } from '@/lib/api-client';

export interface ProgramTerms {
  versionLabel: string;
  uploadedAt: string;
  url: string;
}

/** Only ever follow our own same-origin API route (never a server-supplied absolute / javascript: URL). */
export function safeProgramTermsUrl(url: unknown): string | null {
  return typeof url === 'string' && url.startsWith('/api/program-terms/') ? url : null;
}

/**
 * While a page holding the link is open, re-read every 10 minutes (only when the tab is visible). WHY: the link is
 * a top-level navigation to an `/api/*` path, which the edge proxy 401s once the ~60 m access cookie has lapsed (it
 * only silently refreshes XHRs via SessionExpiryGuard and page navigations). A rep can sit on the long KYC form
 * without any XHR for an hour; this light background read keeps the session cookie fresh so the link never opens a
 * raw 401, and also picks up a newly uploaded version.
 */
export const PROGRAM_TERMS_REFRESH_MS = 10 * 60 * 1000;

export async function fetchProgramTerms(background = false): Promise<ProgramTerms | null> {
  try {
    const res = await api.get<{ terms: ProgramTerms | null }>('/api/program-terms', background ? { background: true } : undefined);
    const t = res.success ? res.data?.terms : null;
    const url = safeProgramTermsUrl(t?.url);
    return t && url ? { versionLabel: String(t.versionLabel ?? ''), uploadedAt: String(t.uploadedAt ?? ''), url } : null;
  } catch {
    return null;
  }
}

/** The signed-in user's programme T&C, or null (none configured / not loaded yet / failed). */
export function useProgramTerms(): ProgramTerms | null {
  const [terms, setTerms] = useState<ProgramTerms | null>(null);
  useEffect(() => {
    let alive = true;
    void fetchProgramTerms().then((t) => { if (alive) setTerms(t); });
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      // A failed background read keeps the last known value (never flips a shown link off on a blip).
      void fetchProgramTerms(true).then((t) => { if (alive && t) setTerms(t); });
    }, PROGRAM_TERMS_REFRESH_MS);
    return () => { alive = false; clearInterval(timer); };
  }, []);
  return terms;
}
