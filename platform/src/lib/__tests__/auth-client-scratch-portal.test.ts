// @vitest-environment node
/**
 * Scratch-card module — `PORTAL_ROLES.scratch` (design §7.1/§7.3, owner D25-1): the /scratch staff portal admits the
 * sales roles + CLIENT_ADMIN + MIS_USER (read-only, OQ-10) + GIFSY_ADMIN (no GIFSY_STAFF — OQ-4), and must match the
 * edge proxy's ROLE_ROUTES['/scratch']. Regression: every existing portal list and getRoleHome are unchanged.
 * Run: npx vitest run src/lib/__tests__/auth-client-scratch-portal.test.ts
 */
import { describe, it, expect, vi } from 'vitest';

vi.mock('@/lib/platform/tenant-resolution', () => ({ resolveTenantSync: vi.fn() }));
vi.mock('@/lib/platform/tenant-routing-cache', () => ({ ensureWarm: vi.fn(), refreshIfStale: vi.fn() }));

import { PORTAL_ROLES, getRoleHome } from '@/lib/auth-client';
import { ROLE_ROUTES } from '@/proxy';

const SALES = ['SALES_HO', 'SALES_STATE_HEAD', 'SALES_ASM', 'SALES_SO', 'SALES_ISR'];

describe('PORTAL_ROLES.scratch', () => {
  it('admits sales roles + CLIENT_ADMIN + MIS_USER + GIFSY_ADMIN only', () => {
    expect([...PORTAL_ROLES.scratch].sort()).toEqual([...SALES, 'CLIENT_ADMIN', 'MIS_USER', 'GIFSY_ADMIN'].sort());
    expect(PORTAL_ROLES.scratch).not.toContain('GIFSY_STAFF');
  });

  it('matches the edge proxy ROLE_ROUTES["/scratch"] (no shown-but-bounced gap)', () => {
    expect([...PORTAL_ROLES.scratch].sort()).toEqual([...ROLE_ROUTES['/scratch']].sort());
  });

  it('regression: the existing portal lists are byte-identical', () => {
    expect(PORTAL_ROLES.admin).toEqual(['CLIENT_ADMIN', 'MIS_USER', 'GIFSY_ADMIN', 'GIFSY_STAFF']);
    expect(PORTAL_ROLES.partner).toEqual(['SSS', 'WHOLESALER', 'SUB_STOCKIST']);
    expect(PORTAL_ROLES.sales).toEqual(SALES);
    expect(PORTAL_ROLES.gifsy).toEqual(['GIFSY_ADMIN', 'GIFSY_STAFF']);
    expect(PORTAL_ROLES.vendor).toEqual(['VENDOR']);
  });

  it('regression: getRoleHome is unchanged (scratch-only landing is decided by the admin/sales layouts, not here)', () => {
    expect(getRoleHome('CLIENT_ADMIN')).toBe('/admin/dashboard');
    expect(getRoleHome('MIS_USER')).toBe('/admin/dashboard');
    expect(getRoleHome('GIFSY_ADMIN')).toBe('/admin/dashboard');
    expect(getRoleHome('GIFSY_STAFF')).toBe('/gifsy');
    for (const r of SALES) expect(getRoleHome(r)).toBe('/sales/dashboard');
    expect(getRoleHome('SSS')).toBe('/partner/dashboard');
    expect(getRoleHome('VENDOR')).toBe('/vendor/catalogue');
  });
});
