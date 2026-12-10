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

import { PORTAL_ROLES, getRoleHome, SCRATCH_PORTAL_ONLY_HOME } from '@/lib/auth-client';
import { SCRATCH_PORTAL_HOME } from '@/lib/scratch-landing';
import { ROLE_ROUTES } from '@/proxy';

const SALES = ['SALES_HO', 'SALES_STATE_HEAD', 'SALES_ASM', 'SALES_SO', 'SALES_ISR'];

describe('PORTAL_ROLES.scratch', () => {
  it('admits sales roles + CLIENT_ADMIN + MIS_USER + GIFSY_ADMIN + ZONAL_ADMIN (ZTMSE) only', () => {
    expect([...PORTAL_ROLES.scratch].sort()).toEqual([...SALES, 'CLIENT_ADMIN', 'MIS_USER', 'GIFSY_ADMIN', 'ZONAL_ADMIN'].sort());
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

  // ZTMSE phase 1 (owner-approved ⚠️ PLATFORM-WIDE 2026-12-10).
  it('ZONAL_ADMIN: home is the scratch Home; admitted to the scratch portal and to NO other portal', () => {
    expect(getRoleHome('ZONAL_ADMIN')).toBe('/scratch/home');
    expect(SCRATCH_PORTAL_ONLY_HOME).toBe(SCRATCH_PORTAL_HOME);
    expect(PORTAL_ROLES.scratch).toContain('ZONAL_ADMIN');
    for (const p of ['admin', 'partner', 'sales', 'gifsy', 'vendor'] as const) expect(PORTAL_ROLES[p]).not.toContain('ZONAL_ADMIN');
  });
});
