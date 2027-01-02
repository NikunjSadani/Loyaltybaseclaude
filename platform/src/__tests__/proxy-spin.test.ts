// @vitest-environment node
/**
 * Spin the Wheel — edge proxy touch points (SPIN-WHEEL-MODULE-PLAN §9 P2, P3, P9):
 *   - `/spin/<campaign code>` and `/api/public/spin/*` are public; nothing that merely looks like them is;
 *   - `/wheel` admits the sales roles, CLIENT_ADMIN, MIS_USER, GIFSY_ADMIN and ZONAL_ADMIN only.
 * Run: npx vitest run src/__tests__/proxy-spin.test.ts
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
import { PORTAL_ROLES } from '@/lib/auth-client';
import { resolveTenantSync } from '@/lib/platform/tenant-resolution';
import { jwtVerify } from 'jose';

const mockJwt = vi.mocked(jwtVerify);
function makeReq(pathname: string, cookies?: string, method = 'GET'): NextRequest {
  const h = new Headers();
  if (cookies) h.set('cookie', cookies);
  return new NextRequest(`https://brand.gifsy.in${pathname}`, { headers: h, method });
}
const run = (req: NextRequest) => proxy(req, { waitUntil: vi.fn() } as unknown as NextFetchEvent);
const isNext = (res: Response) => res.headers.get('x-middleware-next') === '1';
const fwd = (res: Response, name: string) => res.headers.get(`x-middleware-request-${name}`);
const toLogin = (res: Response) => res.status === 307 && new URL(res.headers.get('location') as string).pathname === '/auth/login';
const as = (role: string) => mockJwt.mockResolvedValue({ payload: { role, sub: 'u1', sid: 's1' } } as never);

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(resolveTenantSync).mockReturnValue({ slug: 'brand', config: { slug: 'brand', internalName: 'Brand' } as never });
  delete process.env.DEMO_MODE;
});

describe('proxy — public wheel link', () => {
  it('/spin/<code> opens with no session and gets no injected auth; tenant resolution still runs', async () => {
    const res = await run(makeReq('/spin/DIWALI25'));
    expect(isNext(res)).toBe(true);
    expect(fwd(res, 'authorization')).toBeNull();
    expect(fwd(res, 'x-user-role')).toBeNull();
    expect(fwd(res, 'x-tenant-slug')).toBe('brand');
  });

  it('/spin/<code> opens with an expired session too (an outlet is never sent to staff sign-in)', async () => {
    mockJwt.mockRejectedValue(new Error('expired'));
    expect(isNext(await run(makeReq('/spin/DIWALI25', 'token=old.jwt.x')))).toBe(true);
  });

  it('/api/public/spin/* passes without a token (GET and POST)', async () => {
    expect(isNext(await run(makeReq('/api/public/spin/DIWALI25')))).toBe(true);
    expect(isNext(await run(makeReq('/api/public/spin/DIWALI25/otp', undefined, 'POST')))).toBe(true);
  });

  it.each(['/spin', '/spinner', '/spinner/x', '/partner/spin', '/partner/spin/x', '/wheel', '/wheel/home', '/admin/spin/x', '/sales/spin/x'])(
    '%s is NOT public: no session → sign-in', async (p) => {
      expect(toLogin(await run(makeReq(p)))).toBe(true);
    });

  it.each(['/api/spin/campaigns', '/api/public/spin', '/api/public/spinner/x', '/api/partner/spin'])(
    '%s is NOT public: 401 without a token', async (p) => {
      expect((await run(makeReq(p))).status).toBe(401);
    });
});

describe('proxy — ROLE_ROUTES["/wheel"]', () => {
  const ALLOWED = ['SALES_HO', 'SALES_STATE_HEAD', 'SALES_ASM', 'SALES_SO', 'SALES_ISR', 'CLIENT_ADMIN', 'MIS_USER', 'GIFSY_ADMIN', 'ZONAL_ADMIN'];
  const REFUSED = ['GIFSY_STAFF', 'SSS', 'WHOLESALER', 'SUB_STOCKIST', 'VENDOR'];

  it('is exactly the allowed list, and the same as PORTAL_ROLES.wheel', () => {
    expect([...ROLE_ROUTES['/wheel']].sort()).toEqual([...ALLOWED].sort());
    expect([...PORTAL_ROLES.wheel].sort()).toEqual([...ALLOWED].sort());
  });

  it.each(ALLOWED)('%s reaches /wheel with injected auth', async (role) => {
    as(role);
    const res = await run(makeReq('/wheel/home', 'token=jwt.a.b'));
    expect(isNext(res)).toBe(true);
    expect(fwd(res, 'x-user-role')).toBe(role);
  });

  it.each(REFUSED)('%s is sent from /wheel to sign-in', async (role) => {
    as(role);
    expect(toLogin(await run(makeReq('/wheel', 'token=jwt.a.b')))).toBe(true);
  });

  it('/partner/spin stays a partner page: partner in, staff out', async () => {
    as('WHOLESALER');
    expect(isNext(await run(makeReq('/partner/spin', 'token=jwt.a.b')))).toBe(true);
    as('SALES_SO');
    expect(toLogin(await run(makeReq('/partner/spin', 'token=jwt.a.b')))).toBe(true);
  });
});
