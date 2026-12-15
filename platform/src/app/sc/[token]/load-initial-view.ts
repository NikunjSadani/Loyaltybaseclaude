import type { MicrositeInitial } from '@/components/scratch/scratch-public-api';

/**
 * Server-side read of GET /v1/public/scratch/:token for the first paint (design §7.2). Forwards the host's tenant
 * slug (the API enforces token-tenant = host-tenant). Never throws:
 *   - API 200 OK whose clientSlug ≠ host slug  → 'NOT_FOUND' (the page 404s)
 *   - API 200 CLOSED / REPLACED / NO_LONGER_VALID → that state
 *   - API 404                                  → INVALID
 *   - network / 5xx / unparseable              → NETWORK (the page offers Retry through /api/public/scratch)
 */
export async function loadInitialView(
  token: string,
  hostSlug: string,
  fetchImpl: typeof fetch = fetch,
  apiBase: string = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000',
): Promise<MicrositeInitial | 'NOT_FOUND'> {
  const slug = hostSlug.trim().toLowerCase();
  if (!slug) return { state: 'INVALID' };
  let res: Response;
  try {
    res = await fetchImpl(`${apiBase}/v1/public/scratch/${encodeURIComponent(token)}`, {
      headers: { 'x-tenant-slug': slug },
      cache: 'no-store',
    });
  } catch {
    return { state: 'NETWORK' };
  }
  if (res.status === 404) return { state: 'INVALID' };
  if (!res.ok) return { state: 'NETWORK' };
  let json: { success?: boolean; data?: MicrositeInitial } | null;
  try {
    json = await res.json();
  } catch {
    return { state: 'NETWORK' };
  }
  const data = json?.data;
  if (!json?.success || !data || typeof data !== 'object') return { state: 'NETWORK' };
  if (data.state === 'OK') return data.clientSlug === slug ? data : 'NOT_FOUND';
  if (data.state === 'CLOSED' || data.state === 'REPLACED' || data.state === 'NO_LONGER_VALID') return data;
  return { state: 'NETWORK' };
}
