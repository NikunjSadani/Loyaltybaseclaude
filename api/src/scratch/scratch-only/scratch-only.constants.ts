/** Scratch-only API block constants (⚠️ PLATFORM-WIDE, 2026-12-09). Import-light: no Nest modules pulled in. */
export const SCRATCH_ONLY_BLOCKED_MESSAGE =
  "This brand uses scratch cards only — this part of the platform isn't available.";
export const SCRATCH_ONLY_BLOCKED_CODE = 'SCRATCH_ONLY_BLOCKED';
/** Gifsy operators are never blocked (assumed into a brand or not). */
export const SCRATCH_ONLY_EXEMPT_ROLES: readonly string[] = ['GIFSY_ADMIN', 'GIFSY_STAFF'];
/**
 * Roles that are scratch-portal-only on EVERY brand (ZTMSE phase 1, owner-approved ⚠️ PLATFORM-WIDE 2026-12-10): the
 * zonal admin login. The guard treats them exactly like a scratch-only brand's staff whatever the brand's flags, so a
 * ZONAL_ADMIN reaches only the scratch module + the shared allow-list (whose admin handlers then refuse it by @Roles).
 */
export const SCRATCH_PORTAL_ONLY_ROLES: readonly string[] = ['ZONAL_ADMIN'];
export const SCRATCH_PORTAL_ONLY_ROLE_MESSAGE = 'Your login can use the scratch-card portal only.';
