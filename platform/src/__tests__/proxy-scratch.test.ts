// @vitest-environment node
/**
 * Scratch-card module — edge proxy touch points (design §7.3, ⚠️ platform-wide, owner-approved D25-1 / D25-2):
 *   - `/sc/*` (outlet microsite) and `/api/public/scratch/*` (its public API) bypass the auth gate;
 *   - `/sc/*` responses carry `Referrer-Policy: no-referrer` (M5 — the link token must not leak via Referer);
 *   - `/scratch` (staff portal) is a ROLE_ROUTES page prefix: sales roles + CLIENT_ADMIN + MIS_USER + GIFSY_ADMIN
 *     (no GIFSY_STAFF — OQ-4; MIS read-only — OQ-10);
 *   - regression: nothing else changes (other paths get no Referrer-Policy header, `/scratch` is NOT public,
 *     the other portals' role lists are untouched).
 * Run: npx vitest run src/__tests__/proxy-scratch.test.ts
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextFetchEvent } from 'next/server';

vi.mock('jose', () => ({ jwtVerify: vi.fn() }));
vi.mock('@/lib/platform/tenant-resolution', () => ({ resolveTenantSync: vi.fn() }));
vi.mock('@/lib/platform/tenant-routing-cache', () => ({
  ensureWarm: vi.fn(() => Promise.resolve()),
  refreshIfStale: vi.fn(() => Promise.resolve()),
}));
vi.mock('@/lib/auth-refresh', async (importActual) => {
  const actual = await importActual<typeof import('@/lib/auth-refresh')>();
  return { ...actual, refreshTokensViaBackend: vi.fn() };
});

import { NextRequest } from 'next/server';
import { proxy, ROLE_ROUTES } from '@/proxy';
import { resolveTenantSync } from '@/lib/platform/tenant-resolution';
import { jwtVerify } from 'jose';

const mockResolve = vi.mocked(resolveTenantSync);
const mockJwt = vi.mocked(jwtVerify);

function makeReq(pathname: string, opts: { cookies?: Record<string, string>; method?: string } = {}): NextRequest {
  const h = new Headers();
  if (opts.cookies) h.set('cookie', Object.entries(opts.cookies).map(([k, v]) => `${k}=${v}`).join('; '));
  return new NextRequest(`https://pladisindia.gifsy.in${pathname}`, { headers: h, method: opts.method ?? 'GET' });
}
const run = (req: NextRequest) => proxy(req, { waitUntil: vi.fn() } as unknown as NextFetchEvent);
const isNext = (res: Response) => res.headers.get('x-middleware-next') === '1';
const fwd = (res: Response, name: string) => res.headers.get(`x-middleware-request-${name}`);

beforeEach(() => {
  vi.clearAllMocks();
  mockResolve.mockReturnValue({ slug: 'pladis', config: { slug: 'pladis', internalName: 'Pladis' } as never });
  delete process.env.DEMO_MODE;
});

describe('proxy — public scratch outlet pages (/sc/*)', () => {
  it('/sc/<token> passes through with NO session (no redirect, no injected auth) and sets Referrer-Policy: no-referrer', async () => {
    const res = await run(makeReq('/sc/abcDEF123_token'));
    expect(isNext(res)).toBe(true);
    expect(res.status).toBe(200);
    expect(fwd(res, 'authorization')).toBeNull();
    expect(fwd(res, 'x-user-role')).toBeNull();
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    // tenant resolution still ran (the microsite checks x-tenant-slug against the link's tenant)
    expect(fwd(res, 'x-tenant-slug')).toBe('pladis');
  });

  it('/sc/<token> passes through even with an EXPIRED session (never bounces an outlet to login)', async () => {
    mockJwt.mockRejectedValue(new Error('expired'));
    const res = await run(makeReq('/sc/tok', { cookies: { token: 'old.jwt.x' } }));
    expect(isNext(res)).toBe(true);
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
  });

  it('/sc/<token> on an UNKNOWN tenant host → /not-found rewrite still carries Referrer-Policy: no-referrer', async () => {
    mockResolve.mockReturnValue({ slug: 'nope', config: null } as never);
    const res = await run(makeReq('/sc/tok'));
    expect(res.headers.get('x-middleware-rewrite')).toContain('/not-found');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
  });

  it('/api/public/scratch/* (the microsite API) passes through without a token', async () => {
    const res = await run(makeReq('/api/public/scratch/links/tok'));
    expect(isNext(res)).toBe(true);
    expect(res.status).not.toBe(401);
    expect(fwd(res, 'authorization')).toBeNull();
    const post = await run(makeReq('/api/public/scratch/links/tok/reveal', { method: 'POST' }));
    expect(isNext(post)).toBe(true);
  });
});

describe('proxy — scratch prefixes are NARROW (regression)', () => {
  it('/scratch (staff portal) is NOT public: no session → login redirect', async () => {
    const res = await run(makeReq('/scratch'));
    expect(res.status).toBe(307);
    expect(new URL(res.headers.get('location') as string).pathname).toBe('/auth/login');
  });

  it('/api/scratch/* (staff API) is NOT public: 401 without a token', async () => {
    expect((await run(makeReq('/api/scratch/landing'))).status).toBe(401);
  });

  it('/scx, /sc (no slash) and other /api/public/* are NOT public', async () => {
    expect((await run(makeReq('/scx/tok'))).status).toBe(307);
    expect((await run(makeReq('/sc'))).status).toBe(307);
    expect((await run(makeReq('/api/public/scratchy'))).status).toBe(401);
    expect((await run(makeReq('/api/public/something-else'))).status).toBe(401);
  });

  it('no Referrer-Policy header on any non-/sc response (Deoleo/Bajaj pages + APIs unchanged)', async () => {
    mockJwt.mockResolvedValue({ payload: { role: 'CLIENT_ADMIN', sub: 'u1', sid: 's1' } } as never);
    for (const p of ['/auth/login', '/admin/dashboard', '/sales/dashboard', '/api/wallet', '/scratch']) {
      const res = await run(makeReq(p, { cookies: { token: 'jwt.a.b' } }));
      expect(res.headers.get('referrer-policy')).toBeNull();
    }
  });
});

describe('proxy — ROLE_ROUTES["/scratch"] (OQ-4 / OQ-10)', () => {
  const SALES = ['SALES_HO', 'SALES_STATE_HEAD', 'SALES_ASM', 'SALES_SO', 'SALES_ISR'];

  it('admits sales roles + CLIENT_ADMIN + MIS_USER + GIFSY_ADMIN + ZONAL_ADMIN — and NOT GIFSY_STAFF / partner / vendor', () => {
    expect([...ROLE_ROUTES['/scratch']].sort()).toEqual([...SALES, 'CLIENT_ADMIN', 'MIS_USER', 'GIFSY_ADMIN', 'ZONAL_ADMIN'].sort());
  });

  // ZTMSE phase 1 (owner-approved ⚠️ PLATFORM-WIDE 2026-12-10): the zonal admin reaches /scratch and nothing else.
  it.each(['/admin/dashboard', '/admin/hierarchy', '/sales/dashboard', '/partner/dashboard', '/admin/gifsy'])(
    'ZONAL_ADMIN is bounced from %s to login',
    async (p) => {
      mockJwt.mockResolvedValue({ payload: { role: 'ZONAL_ADMIN', sub: 'u1', sid: 's1' } } as never);
      const res = await run(makeReq(p, { cookies: { token: 'jwt.a.b' } }));
      expect(res.status).toBe(307);
      expect(new URL(res.headers.get('location') as string).pathname).toBe('/auth/login');
    },
  );

  it.each([...SALES, 'CLIENT_ADMIN', 'MIS_USER', 'GIFSY_ADMIN', 'ZONAL_ADMIN'])('%s reaches /scratch with injected auth', async (role) => {
    mockJwt.mockResolvedValue({ payload: { role, sub: 'u1', sid: 's1' } } as never);
    const res = await run(makeReq('/scratch/redeem', { cookies: { token: 'jwt.a.b' } }));
    expect(isNext(res)).toBe(true);
    expect(fwd(res, 'x-user-role')).toBe(role);
  });

  it.each(['GIFSY_STAFF', 'SSS', 'WHOLESALER', 'VENDOR'])('%s is bounced from /scratch to login', async (role) => {
    mockJwt.mockResolvedValue({ payload: { role, sub: 'u1', sid: 's1' } } as never);
    const res = await run(makeReq('/scratch', { cookies: { token: 'jwt.a.b' } }));
    expect(res.status).toBe(307);
    expect(new URL(res.headers.get('location') as string).pathname).toBe('/auth/login');
  });

  it('the existing portal role lists are byte-identical (regression)', () => {
    expect(ROLE_ROUTES['/admin/gifsy']).toEqual(['GIFSY_ADMIN']);
    expect(ROLE_ROUTES['/admin']).toEqual(['GIFSY_ADMIN', 'CLIENT_ADMIN', 'MIS_USER', 'GIFSY_STAFF']);
    expect(ROLE_ROUTES['/sales']).toEqual(SALES);
    expect(ROLE_ROUTES['/partner']).toEqual(['SSS', 'WHOLESALER', 'SUB_STOCKIST']);
  });
});
