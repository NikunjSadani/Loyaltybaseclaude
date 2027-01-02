/**
 * Spin-the-Wheel access constants (SPIN-WHEEL-MODULE-PLAN.md §3, §14.6). Import-light on purpose: the platform-wide
 * ScratchOnlyGuard and the Downloads page read these, so no Nest module is pulled in here.
 */

/** A wheel-only brand's staff opened something outside the wheel. */
export const SPIN_ONLY_BLOCKED_MESSAGE = "This brand uses Spin the Wheel only — this part of the platform isn't available.";
export const SPIN_ONLY_BLOCKED_CODE = 'SPIN_ONLY_BLOCKED';
/** A zonal admin on a wheel-only brand opened something outside the wheel. */
export const SPIN_PORTAL_ONLY_ROLE_MESSAGE = 'Your login can use the Spin the Wheel portal only.';
/** A zonal admin called a wheel route that is not one of the pinned read routes (@SpinZonalRead). */
export const SPIN_ZONAL_READ_ONLY_MESSAGE = 'Your login can only view wheel results.';

/** Role sets for the wheel's staff handlers. GIFSY_STAFF is deliberately in NONE of them (as with scratch cards). */
export const SPIN_SALES_ROLES = ['SALES_HO', 'SALES_STATE_HEAD', 'SALES_ASM', 'SALES_SO', 'SALES_ISR'] as const;
export const SPIN_GIFSY_ROLES = ['GIFSY_ADMIN'] as const;
/** Read-only client roles: progress, results and winners — never win chances (§3). */
export const SPIN_CLIENT_VIEW_ROLES = ['CLIENT_ADMIN', 'MIS_USER'] as const;
/** Only ever on a handler that ALSO carries @SpinZonalRead() and is in SPIN_ZONAL_ALLOWED (spin-zonal-allowed.ts). */
export const SPIN_ZONAL_ROLES = ['ZONAL_ADMIN'] as const;

/**
 * Background-report kinds of the wheel module that a client's OWN staff may see on the Downloads page when that client is
 * wheel-only, or scratch-only with the wheel on. None exist yet: a builder adding a wheel report kind adds it here
 * (spin-roles.pin.spec.ts fails if a kind defined under src/spin is missing). Zonal admins never get wheel exports.
 */
export const SPIN_EXPORT_KINDS: readonly string[] = [];
