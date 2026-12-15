/**
 * Programme Terms & Conditions — shared limits + pure helpers (no Nest / Prisma imports). See
 * platform/docs/plans/PROGRAM-TERMS.md.
 */

const MiB = 1024 * 1024;

/** Max PDF size. Under the 15 MB Next `/api` proxy body cap, and multer aborts at the limit (LimitedFileInterceptor). */
export const PROGRAM_TERMS_MAX_BYTES = 10 * MiB;

/** Object-key folder; each tenant's documents live under `program-terms/<slug>/YYYY-MM/<uuid>-<name>.pdf`. */
export const PROGRAM_TERMS_PREFIX = 'program-terms';

/**
 * The link users actually open is a SIGNED, short-lived URL on the existing public Help-media route
 * (`/api/help/media?token=…`, already exempt from the edge session gate — no proxy change): a plain cookie-authed
 * `/api/*` link 401s with raw JSON once the ~60 min access cookie lapses, and iOS home-screen apps open
 * `target=_blank` in Safari WITHOUT the app's cookies. The token names ONE document of ONE tenant.
 */
export const PROGRAM_TERMS_TOKEN_TYP = 'programterms';
/** Long enough for a PDF viewer's follow-up range requests while reading; short enough to be useless if leaked. */
export const PROGRAM_TERMS_TOKEN_TTL_SEC = 15 * 60;

/** Refusal when the document the page offered is not the tenant's current one (the OTP is NOT consumed). */
export const PROGRAM_TERMS_CHANGED_MESSAGE = 'The programme terms were updated — please reopen the terms, then verify again.';

/** AuditLog.entityType for every upload. */
export const PROGRAM_TERMS_AUDIT_ENTITY = 'ProgramTermsDocument';

/** Version label: 1–20 chars, letters/digits and . _ - space (e.g. "V2", "2026.1", "Dec 2026"). */
export const VERSION_LABEL_MAX = 20;
const VERSION_LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]*$/;

/** Normalise + validate an operator-entered version label. Returns `{ label }` or `{ error }` (user-facing). */
export function checkVersionLabel(raw: unknown): { label: string } | { error: string } {
  const label = typeof raw === 'string' ? raw.trim().replace(/\s+/g, ' ') : '';
  if (!label) return { error: 'Enter a version label for this document (for example "V2").' };
  if (label.length > VERSION_LABEL_MAX) return { error: `The version label is too long (max ${VERSION_LABEL_MAX} characters).` };
  if (!VERSION_LABEL_RE.test(label)) {
    return { error: 'The version label may use only letters, numbers, spaces, dot, dash and underscore (for example "V2").' };
  }
  return { label };
}

/** A safe download/display name: the client's base name (≤ 100 chars) + `.pdf`. */
export function displayFileName(original: string | undefined | null): string {
  const raw = (original ?? '').trim();
  const dot = raw.lastIndexOf('.');
  const base = (dot > 0 ? raw.slice(0, dot) : raw).replace(/[\r\n"\\/]/g, ' ').trim().slice(0, 100);
  return `${base || 'terms-and-conditions'}.pdf`;
}
