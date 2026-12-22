import { Prisma } from '@prisma/client';

/**
 * Minimal structural type for the only Prisma delegate this helper needs. Keeping the
 * dependency surface this small lets both `PrismaService` and a bare `PrismaClient` (or a
 * test mock) satisfy it without importing the full service.
 */
export interface OutletTypeConfigReader {
  outletTypeClientConfig: {
    findMany(args: {
      where: { clientId: string; isEnabled: boolean };
      select: { outletTypeId: true; displayName: true };
    }): Prisma.PrismaPromise<Array<{ outletTypeId: string; displayName: string | null }>>;
  };
}

/**
 * Load a tenant's per-outlet-type DISPLAY labels, keyed by `OutletType.id`. Returns ONLY the
 * enabled types that carry a non-blank (trimmed) `OutletTypeClientConfig.displayName`; a
 * tenant with no displayName (e.g. Deoleo) yields an EMPTY map ⇒ every caller's
 * `displayName ?? <current source>` falls back to the original value ⇒ byte-identical to
 * before. Mirrors the private `loadOutletTypeLabels` in admin-outlets.service.ts, but as a
 * reusable standalone keyed by outletTypeId.
 */
export async function loadOutletTypeDisplayNames(
  prisma: OutletTypeConfigReader,
  clientId: string,
): Promise<Map<string, string>> {
  const configs = await prisma.outletTypeClientConfig.findMany({
    where: { clientId, isEnabled: true },
    select: { outletTypeId: true, displayName: true },
  });
  const map = new Map<string, string>();
  for (const c of configs) {
    const dn = c.displayName?.trim();
    if (dn) map.set(c.outletTypeId, dn);
  }
  return map;
}

/**
 * Resolve the display label for one outlet type id: the tenant's displayName if present and
 * non-blank, else the given fallback (its current source — `name` or `code`). `fallback` is
 * returned as-is so a surface stays byte-identical when the tenant set no displayName.
 */
export function labelFor(
  displayNames: ReadonlyMap<string, string>,
  outletTypeId: string | null | undefined,
  fallback: string,
): string {
  if (!outletTypeId) return fallback;
  return displayNames.get(outletTypeId)?.trim() || fallback;
}

/**
 * Structural reader for the CODE-keyed loader below (selects the related OutletType's code).
 * Kept minimal so `PrismaService`, a bare `PrismaClient`, or a test mock all satisfy it.
 */
export interface OutletTypeConfigByCodeReader {
  outletTypeClientConfig: {
    findMany(args: {
      where: { clientId: string; isEnabled: boolean };
      select: { displayName: true; outletType: { select: { code: true; name: true } } };
    }): Prisma.PrismaPromise<Array<{ displayName: string | null; outletType: { code: string; name?: string | null } }>>;
  };
}

/**
 * Same as {@link loadOutletTypeDisplayNames} but keyed by the STABLE `OutletType.code` (SSS / WHOLESALER / …) —
 * for surfaces that only carry the code (dashboards, exports). EMPTY for a tenant with no displayName (Deoleo) ⇒
 * `labelForCode(map, code, fallback)` returns the fallback unchanged ⇒ byte-identical.
 *
 * Chain (staging 2026-12-21): when the tenant renamed AT LEAST ONE type (a custom vocabulary — Bajaj SSS→"RLP"), its
 * other ENABLED types map to their global NAME (SSS_TOT → "SSS TOT"), never the raw code beside "RLP"/"BSC". Mirrors
 * the FE `resolveOutletTypeLabel`. Every caller's fallback is the code or the global name, so this changes nothing
 * but raw-code cells, and only for a tenant with overrides.
 */
export async function loadOutletTypeDisplayNamesByCode(
  prisma: OutletTypeConfigByCodeReader,
  clientId: string,
): Promise<Map<string, string>> {
  const configs = await prisma.outletTypeClientConfig.findMany({
    where: { clientId, isEnabled: true },
    select: { displayName: true, outletType: { select: { code: true, name: true } } },
  });
  const map = new Map<string, string>();
  for (const c of configs ?? []) {
    const dn = c.displayName?.trim();
    if (dn && c.outletType?.code) map.set(c.outletType.code, dn);
  }
  if (map.size > 0) {
    for (const c of configs ?? []) {
      const code = c.outletType?.code;
      const name = c.outletType?.name?.trim();
      if (code && name && !map.has(code)) map.set(code, name);
    }
  }
  return map;
}

/** Code-keyed twin of {@link labelFor}: the tenant displayName for `code`, else `fallback` as-is. */
export function labelForCode(
  displayNamesByCode: ReadonlyMap<string, string>,
  code: string | null | undefined,
  fallback: string,
): string {
  if (!code) return fallback;
  return displayNamesByCode.get(code)?.trim() || fallback;
}
