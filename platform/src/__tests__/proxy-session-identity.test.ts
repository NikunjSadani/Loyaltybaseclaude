// @vitest-environment node
/// <reference types="vitest/globals" />
/**
 * Expected-identity check (⚠️ PLATFORM-WIDE, owner-approved 2026-12-12): the proxy tells the page WHICH sign-in answered
 * each authenticated /api call (x-session-user / x-session-tenant response headers, from the verified token), and passes
 * the browser's x-expected-* request headers through to the backend untouched.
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
import { proxy } from '@/proxy';
import { resolveTenantSync } from '@/lib/platform/tenant-resolution';
import { jwtVerify } from 'jose';

const run = (req: NextRequest) => proxy(req, { waitUntil: vi.fn() } as unknown as NextFetchEvent);
const req = (path: string, headers: Record<string, string> = {}, method = 'GET') =>
  new NextRequest(`https://deoleoloyalty.gifsy.in${path}`, {
    headers: new Headers({ cookie: 'token=jwt.abc.def', ...headers }),
    method,
  });

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(resolveTenantSync).mockReturnValue({ slug: 'deoleo', config: { slug: 'deoleo', internalName: 'Deoleo' } as never });
  delete process.env.DEMO_MODE;
});

describe('proxy — expected-identity inputs', () => {
  const fwd = (res: Response, name: string) => res.headers.get(`x-middleware-request-${name}`);

  it('PAGE request: forwards the verified user / tenant / role / outlet selection for the root layout meta', async () => {
    vi.mocked(jwtVerify).mockResolvedValue({ payload: { sid: 's-1', role: 'SSS', sub: 'p-1', clientId: 'bajaj' } } as never);
    const res = await run(req('/partner/dashboard', { cookie: 'token=jwt.abc.def; active_partner_id=cp-2' }));
    expect(res.headers.get('x-middleware-next')).toBe('1');
    expect(fwd(res, 'x-user-id')).toBe('p-1');
    expect(fwd(res, 'x-user-client-id')).toBe('bajaj');
    expect(fwd(res, 'x-user-role')).toBe('SSS');
    expect(fwd(res, 'x-active-partner-id')).toBe('cp-2');
  });

  it('a client-sent x-user-client-id is never trusted (stripped; set only from the token)', async () => {
    vi.mocked(jwtVerify).mockResolvedValue({ payload: { sid: 's-1', role: 'CLIENT_ADMIN', sub: 'u-1' } } as never);
    const res = await run(req('/admin/dashboard', { 'x-user-client-id': 'forged' }));
    expect(fwd(res, 'x-user-client-id')).toBeNull();
  });

  it('public page (no session) forwards no identity', async () => {
    const res = await proxy(
      new NextRequest('https://deoleoloyalty.gifsy.in/auth/login', { headers: new Headers({ 'x-user-id': 'forged', 'x-user-client-id': 'forged' }) }),
      { waitUntil: vi.fn() } as unknown as NextFetchEvent,
    );
    expect(fwd(res, 'x-user-id')).toBeNull();
    expect(fwd(res, 'x-user-client-id')).toBeNull();
  });

  it('nothing identity-related is stamped on /api RESPONSES any more (no cacheable identity headers)', async () => {
    vi.mocked(jwtVerify).mockResolvedValue({ payload: { sid: 's-1', role: 'GIFSY_ADMIN', sub: 'op-1', clientId: 'bajaj' } } as never);
    const res = await run(req('/api/admin/things'));
    expect(res.headers.get('x-session-user')).toBeNull();
    expect(res.headers.get('x-session-tenant')).toBeNull();
  });

  it('forwards the browser x-expected-user / -tenant / -partner to the backend unchanged', async () => {
    vi.mocked(jwtVerify).mockResolvedValue({ payload: { sid: 's-1', role: 'CLIENT_ADMIN', sub: 'u-1', clientId: 'deoleo' } } as never);
    const res = await run(req('/api/admin/things', { 'x-expected-user': 'u-0', 'x-expected-tenant': 'bajaj', 'x-expected-partner': 'own' }, 'POST'));
    expect(fwd(res, 'x-expected-user')).toBe('u-0');
    expect(fwd(res, 'x-expected-tenant')).toBe('bajaj');
    expect(fwd(res, 'x-expected-partner')).toBe('own');
  });
});
