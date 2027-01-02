/**
 * approver-place.ts — "Place" of the Bajaj Sub-D ASM declaration: the approver's current CITY from their GPS fix at
 * approval, resolved OFFLINE from the tenant's own outlet master (owner 2027-01-02: no paid external geocoder). The repo
 * has no reverse-geocoder; the outlet master carries lat/lng + city for the tenant's outlets, so the city is the
 * consensus city of the nearest geo-tagged outlets within PLACE_MAX_RADIUS_M. No such outlet → null → the approver must
 * type the place (required text box). See platform/docs/plans/SUBSTOCKIST-KYC.md §5.5.
 */
import type { Prisma } from '@prisma/client';
import { haversineMeters, isUsableReference } from '../visibility/geo-fence.helper';

/** Only outlets this close to the approver can name their city (25 km). */
export const PLACE_MAX_RADIUS_M = 25_000;
/** The nearest outlets that vote on the city. */
export const PLACE_VOTERS = 15;
/** The bounding-box half-sizes tried in turn (degrees latitude; the last, ~27.8 km, is just over the radius). */
const BOX_STEPS_DEG = [0.02, 0.06, 0.25] as const;
/** Rows read per box at most. */
const BOX_ROW_CAP = 2000;

export interface PlaceCandidate {
  lat: number;
  lng: number;
  city: string | null | undefined;
}

/** Title Case a city name for print ("NAVI MUMBAI" → "Navi Mumbai"). */
export function tidyCity(raw: string): string {
  return raw
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
    .replace(/(^|[\s\-/(])([a-z])/g, (_m, p: string, c: string) => p + c.toUpperCase());
}

/**
 * Pure: the consensus city of the PLACE_VOTERS nearest candidates within PLACE_MAX_RADIUS_M of `at` (most votes; a tie
 * goes to the city of the nearer outlet). Null when no candidate with a city is in range.
 */
export function pickPlaceCity(at: { lat: number; lng: number }, candidates: PlaceCandidate[]): string | null {
  const ranked = candidates
    .filter((c) => typeof c.city === 'string' && c.city.trim() !== '' && isUsableReference({ lat: c.lat, lng: c.lng }))
    .map((c) => ({ city: tidyCity(c.city as string), d: haversineMeters(at, { lat: c.lat, lng: c.lng }) }))
    .filter((c) => c.d <= PLACE_MAX_RADIUS_M)
    .sort((a, b) => a.d - b.d)
    .slice(0, PLACE_VOTERS);
  if (ranked.length === 0) return null;
  const votes = new Map<string, { n: number; nearest: number }>();
  for (const r of ranked) {
    const e = votes.get(r.city);
    if (e) e.n += 1;
    else votes.set(r.city, { n: 1, nearest: r.d });
  }
  let best: { city: string; n: number; nearest: number } | null = null;
  for (const [city, e] of votes) {
    if (!best || e.n > best.n || (e.n === best.n && e.nearest < best.nearest)) best = { city, ...e };
  }
  return best?.city ?? null;
}

type OutletReader = { outlet: Pick<Prisma.TransactionClient['outlet'], 'findMany'> };

/** A usable approver fix (finite, in range, not 0/0). */
export function isUsableFix(lat: unknown, lng: unknown): boolean {
  return typeof lat === 'number' && typeof lng === 'number' && isUsableReference({ lat, lng });
}

/** Resolve the city for a fix from the tenant's outlet master (ONE bounded query). Null → the approver types it. */
export async function resolvePlaceCity(
  prisma: OutletReader,
  clientId: string,
  lat: number,
  lng: number,
): Promise<string | null> {
  if (!isUsableFix(lat, lng)) return null;
  // Growing boxes (~2 km → ~7 km → ~28 km): the first box that holds enough outlets is voted on, so in a dense metro
  // the NEAREST outlets are always in the set (a capped, unordered read of one big box could miss them), and the
  // stable order keeps GET and approve on the same rows (same city → same text hash).
  let rows: Array<{ latitude: unknown; longitude: unknown; city: string | null }> = [];
  for (const half of BOX_STEPS_DEG) {
    const lngDeg = half / Math.max(0.2, Math.cos((lat * Math.PI) / 180));
    rows = await prisma.outlet.findMany({
      where: {
        clientId,
        deletedAt: null,
        latitude: { gte: lat - half, lte: lat + half },
        longitude: { gte: lng - lngDeg, lte: lng + lngDeg },
      },
      select: { latitude: true, longitude: true, city: true },
      orderBy: [{ id: 'asc' }],
      take: BOX_ROW_CAP,
    });
    if (rows.length >= PLACE_VOTERS) break; // enough voters — the nearest outlets are inside this (smallest) box
  }
  return pickPlaceCity(
    { lat, lng },
    rows.map((r) => ({ lat: Number(r.latitude), lng: Number(r.longitude), city: r.city })),
  );
}
