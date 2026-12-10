/** Scratch-only API block constants (⚠️ PLATFORM-WIDE, 2026-12-09). Import-light: no Nest modules pulled in. */
export const SCRATCH_ONLY_BLOCKED_MESSAGE =
  "This brand uses scratch cards only — this part of the platform isn't available.";
export const SCRATCH_ONLY_BLOCKED_CODE = 'SCRATCH_ONLY_BLOCKED';
/** Gifsy operators are never blocked (assumed into a brand or not). */
export const SCRATCH_ONLY_EXEMPT_ROLES: readonly string[] = ['GIFSY_ADMIN', 'GIFSY_STAFF'];
