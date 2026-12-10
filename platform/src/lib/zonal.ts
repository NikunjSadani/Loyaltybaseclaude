/**
 * Zonal admin ("ZTMSE" at Pladis) — frontend mirror of api/src/sales/zonal.ts (owner decisions 2026-12-10).
 *
 * A zonal admin is a SIDE position in the Employee hierarchy (internal level code 'ZONAL', display name = the
 * client's label) — never a rung of the reporting chain — and its login has the role ZONAL_ADMIN. In phase 1
 * that login only reaches the scratch-card portal.
 */

export const ZONAL_LEVEL_CODE = 'ZONAL' as const;
export const ZONAL_ADMIN_ROLE = 'ZONAL_ADMIN' as const;
/** Generic display label when the client has not named the level. */
export const ZONAL_DEFAULT_LABEL = 'Zonal admin';
/** Every side-level code (not part of the reporting chain). */
export const SIDE_LEVEL_CODES: readonly string[] = [ZONAL_LEVEL_CODE];

function normCode(code: string | null | undefined): string {
  return typeof code === 'string' ? code.trim().toUpperCase() : '';
}

/** True for the zonal side level's code (trim + case-insensitive). */
export function isZonalLevel(code: string | null | undefined): boolean {
  return normCode(code) === ZONAL_LEVEL_CODE;
}

/** True for any side-level code — never part of the chain table / export. */
export function isSideLevel(code: string | null | undefined): boolean {
  const c = normCode(code);
  return c !== '' && SIDE_LEVEL_CODES.includes(c);
}

export type ZoneStatus = 'OK' | 'NO_ZONE' | 'ZNM_INACTIVE' | 'ZNM_REMOVED' | 'ZNM_INVALID';

/** Plain words for a zone status (Employee hierarchy panel, scratch banners). `znmLabel`: the client's ZNM label. */
export function zoneStatusText(status: ZoneStatus, znmLabel = 'ZNM'): string {
  switch (status) {
    case 'OK':
      return 'Zone set';
    case 'NO_ZONE':
      return 'Zone not set';
    case 'ZNM_INACTIVE':
      return `${znmLabel} post vacant`;
    case 'ZNM_REMOVED':
      return `${znmLabel} was removed — pick a new ${znmLabel}`;
    case 'ZNM_INVALID':
      return `Zone link is not valid — pick a ${znmLabel}`;
  }
}
