// @vitest-environment node
/**
 * Return-to after sign-in (`/auth/login?next=…`) — open-redirect safety + role gating.
 * Run: npx vitest run src/lib/__tests__/return-to.test.ts
 */
import { describe, it, expect } from 'vitest';
import { loginUrlWithNext, readNextParam, returnPathForRole, returnToForEdgeRedirect, safeReturnPath } from '../return-to';

describe('safeReturnPath', () => {
  it('keeps a same-origin relative path with its query', () => {
    expect(safeReturnPath('/admin/tickets?ticket=abc123')).toBe('/admin/tickets?ticket=abc123');
  });

  it.each([
    'https://evil.example/admin',
    '//evil.example/admin',
    '/\\evil.example',
    '\\\\evil.example',
    'javascript:alert(1)',
    'admin/tickets',
    '/\t/evil.example',
    ' /admin',
    '/auth/login?next=/admin',
    '/api/tickets',
    '',
    null,
    undefined,
    `/admin/${'x'.repeat(2000)}`,
  ])('rejects %j', (raw) => {
    expect(safeReturnPath(raw as string)).toBeNull();
  });
});

describe('returnPathForRole', () => {
  const next = '/admin/tickets?ticket=t1';
  it('admin roles may return into /admin', () => {
    for (const r of ['CLIENT_ADMIN', 'MIS_USER', 'GIFSY_ADMIN', 'GIFSY_STAFF']) expect(returnPathForRole(next, r)).toBe(next);
  });
  it('a role not admitted to that portal falls back (null → its own home)', () => {
    expect(returnPathForRole(next, 'SALES_ISR')).toBeNull();
    expect(returnPathForRole(next, 'WHOLESALER')).toBeNull();
    expect(returnPathForRole('/sales/support', 'SALES_ISR')).toBe('/sales/support');
    expect(returnPathForRole('/sales/support', 'CLIENT_ADMIN')).toBeNull();
    // partner logins always go through the outlet picker
    expect(returnPathForRole('/partner/support', 'WHOLESALER')).toBeNull();
    expect(returnPathForRole('/administrator', 'CLIENT_ADMIN')).toBeNull();
  });
  it('scratch portal: a signed-out deep link into /scratch survives login for exactly the /scratch roles', () => {
    const deep = '/scratch/setup/outlets?campaign=c1';
    for (const r of ['SALES_HO', 'SALES_STATE_HEAD', 'SALES_ASM', 'SALES_SO', 'SALES_ISR', 'CLIENT_ADMIN', 'MIS_USER', 'GIFSY_ADMIN', 'ZONAL_ADMIN']) {
      expect(returnPathForRole(deep, r)).toBe(deep);
      expect(returnPathForRole('/scratch', r)).toBe('/scratch');
      expect(returnPathForRole('/scratch/dashboard', r)).toBe('/scratch/dashboard');
      expect(returnPathForRole('/scratch/home', r)).toBe('/scratch/home');
    }
    // No GIFSY_STAFF (OQ-4), no partner / vendor roles; no look-alike prefix.
    for (const r of ['GIFSY_STAFF', 'WHOLESALER', 'SSS', 'SUB_STOCKIST', 'VENDOR']) expect(returnPathForRole(deep, r)).toBeNull();
    expect(returnPathForRole('/scratchpad', 'CLIENT_ADMIN')).toBeNull();
    expect(returnPathForRole('//evil.example/scratch', 'CLIENT_ADMIN')).toBeNull();
  });
  it('Spin the Wheel: staff return to /wheel, partners to /partner/spin, nobody to a look-alike', () => {
    const PARTNERS = ['WHOLESALER', 'SSS', 'SUB_STOCKIST'];
    const STAFF = ['SALES_HO', 'SALES_STATE_HEAD', 'SALES_ASM', 'SALES_SO', 'SALES_ISR', 'CLIENT_ADMIN', 'MIS_USER', 'GIFSY_ADMIN', 'ZONAL_ADMIN'];
    for (const r of STAFF) {
      expect(returnPathForRole('/wheel/home?c=1', r)).toBe('/wheel/home?c=1');
      expect(returnPathForRole('/partner/spin', r)).toBeNull();
    }
    for (const r of PARTNERS) {
      expect(returnPathForRole('/partner/spin', r)).toBe('/partner/spin');
      expect(returnPathForRole('/partner/spin?c=1', r)).toBe('/partner/spin?c=1');
      expect(returnPathForRole('/partner/spinner', r)).toBeNull();
      expect(returnPathForRole('/partner/dashboard', r)).toBeNull();
      expect(returnPathForRole('/wheel', r)).toBeNull();
    }
    for (const r of ['GIFSY_STAFF', 'VENDOR']) expect(returnPathForRole('/wheel', r)).toBeNull();
    expect(returnPathForRole('/wheels', 'CLIENT_ADMIN')).toBeNull();
  });
  it('the other portals are unchanged by the /scratch entry', () => {
    for (const r of ['CLIENT_ADMIN', 'MIS_USER', 'GIFSY_ADMIN', 'GIFSY_STAFF']) {
      expect(returnPathForRole('/admin/x', r)).toBe('/admin/x');
      expect(returnPathForRole('/sales/x', r)).toBeNull();
    }
    for (const r of ['SALES_HO', 'SALES_STATE_HEAD', 'SALES_ASM', 'SALES_SO', 'SALES_ISR']) {
      expect(returnPathForRole('/sales/x', r)).toBe('/sales/x');
      expect(returnPathForRole('/admin/x', r)).toBeNull();
    }
    for (const r of ['WHOLESALER', 'SSS', 'SUB_STOCKIST']) expect(returnPathForRole('/partner/x', r)).toBeNull();
    expect(returnPathForRole('/gifsy', 'GIFSY_ADMIN')).toBeNull();
    expect(returnPathForRole('/vendor/catalogue', 'VENDOR')).toBeNull();
    // ZTMSE: a zonal admin's deep link into /admin or /sales is never honoured (scratch portal only).
    expect(returnPathForRole('/admin/hierarchy', 'ZONAL_ADMIN')).toBeNull();
    expect(returnPathForRole('/sales/dashboard', 'ZONAL_ADMIN')).toBeNull();
  });
  it('an unsafe next is never honoured', () => {
    expect(returnPathForRole('//evil.example/admin', 'CLIENT_ADMIN')).toBeNull();
  });
  it('the Visibility photo viewer is a return target for EVERY signed-in role (the page says "no access")', () => {
    const photo = '/visibility/photo?key=visibility-media%2Fbajaj%2Fa.jpg';
    for (const r of ['CLIENT_ADMIN', 'GIFSY_ADMIN', 'GIFSY_STAFF', 'SALES_ISR', 'SALES_SO', 'MIS_USER', 'WHOLESALER', 'SSS', 'VENDOR']) {
      expect(returnPathForRole(photo, r)).toBe(photo);
    }
    // Only the viewer page itself — not a look-alike prefix, and never an unsafe target.
    expect(returnPathForRole('/visibility/photos-admin', 'MIS_USER')).toBeNull();
    expect(returnPathForRole('/visibility', 'MIS_USER')).toBeNull();
    expect(returnPathForRole('//evil.example/visibility/photo?key=x', 'MIS_USER')).toBeNull();
  });
  it('the scheme photo viewer is a return target for EVERY signed-in role too', () => {
    const photo = '/schemes/photo?key=scheme-media%2Fdeoleo%2F2026-09%2Fa.jpg';
    for (const r of ['CLIENT_ADMIN', 'GIFSY_ADMIN', 'GIFSY_STAFF', 'SALES_ISR', 'SALES_SO', 'MIS_USER', 'WHOLESALER', 'SSS', 'VENDOR']) {
      expect(returnPathForRole(photo, r)).toBe(photo);
    }
    expect(returnPathForRole('/schemes/photos-admin', 'MIS_USER')).toBeNull();
    expect(returnPathForRole('/schemes', 'MIS_USER')).toBeNull();
    expect(returnPathForRole('//evil.example/schemes/photo?key=x', 'MIS_USER')).toBeNull();
  });
});

describe('loginUrlWithNext / readNextParam', () => {
  it('round-trips the deep link through the login URL', () => {
    const url = loginUrlWithNext('/admin/tickets?ticket=t1');
    expect(url).toBe('/auth/login?next=%2Fadmin%2Ftickets%3Fticket%3Dt1');
    expect(readNextParam(url.split('?')[1])).toBe('/admin/tickets?ticket=t1');
  });
  it('keeps extra params and drops an unsafe / login-page next', () => {
    expect(loginUrlWithNext('/admin/x', { expired: '1' })).toBe('/auth/login?expired=1&next=%2Fadmin%2Fx');
    expect(loginUrlWithNext('/auth/login')).toBe('/auth/login');
    expect(loginUrlWithNext('//evil.example')).toBe('/auth/login');
  });
});

describe('returnToForEdgeRedirect (document navigations only)', () => {
  const H = (h: Record<string, string>) => new Headers(h);
  it('a document navigation keeps path + query, minus _rsc', () => {
    expect(returnToForEdgeRedirect('/admin/tickets', '?ticket=t1&_rsc=x', H({ 'sec-fetch-dest': 'document' }))).toBe('/admin/tickets?ticket=t1');
    expect(returnToForEdgeRedirect('/admin/tickets', '?ticket=t1', H({ accept: 'text/html,application/xhtml+xml' }))).toBe('/admin/tickets?ticket=t1');
  });
  it('RSC fetches / prefetches / non-document requests → null', () => {
    for (const h of <Record<string, string>[]>[{ rsc: '1' }, { 'next-router-prefetch': '1' }, { 'next-router-state-tree': 'x' }, { purpose: 'prefetch' },
      { 'sec-purpose': 'prefetch;prerender' }, { 'sec-fetch-dest': 'empty' }, { accept: '*/*' }, {}]) {
      expect(returnToForEdgeRedirect('/admin/tickets', '?ticket=t1', H(h))).toBeNull();
    }
  });
});
