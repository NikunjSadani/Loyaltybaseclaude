/**
 * ZTMSE (owner-approved ⚠️ PLATFORM-WIDE 2026-12-10) — the zonal admin is a SIDE position, never a chain row:
 *  - "Download current" never writes one (not as a row start, not in the completeness safety net — which would put it
 *    in the LEAF columns and the next upload would turn it into an XSR);
 *  - the download → upload round trip with a ZTMSE present yields exactly the chain people, no ZTMSE, no XSR-ified ZTMSE;
 *  - an upload row using a ZTMSE's ID, reporting to one, or reusing one's phone is refused (plain words);
 *  - without the zonal option everything is unchanged (Deoleo / Bajaj).
 * Run: npx vitest run src/lib/__tests__/employee-hierarchy-zonal.test.ts
 */
import { describe, it, expect } from 'vitest';
import {
  buildHierarchyChainExportRows,
  getHierarchyChainHeaders,
  parseHierarchyChainRows,
  validateEmployeeUpload,
  DEOLEO_HIERARCHY,
} from '../employee-hierarchy';
import { isSideLevel, isZonalLevel, zoneStatusText, ZONAL_ADMIN_ROLE, ZONAL_LEVEL_CODE } from '../zonal';
import type { HierarchyEmployee } from '@/types';

const config = DEOLEO_HIERARCHY;
const emp = (o: Partial<HierarchyEmployee>): HierarchyEmployee => ({
  id: 'X', tenantId: 'pladis', roleCode: 'XSR', roleLabel: 'XSR', reportsToId: null, hierarchyPath: '',
  name: null, mobile: null, status: 'ACTIVE', hasOutlets: false, hasSubReports: false, ...o,
});
const chain: HierarchyEmployee[] = [
  emp({ id: 'NSM-1', roleCode: 'NSM', name: 'Top', mobile: '9000000006' }),
  emp({ id: 'ZNM-1', roleCode: 'ZNM', name: 'Zone', mobile: '9000000005', reportsToId: 'NSM-1' }),
  emp({ id: 'RSM-1', roleCode: 'RSM', name: 'Reg', mobile: '9000000004', reportsToId: 'ZNM-1' }),
  emp({ id: 'ASM-1', roleCode: 'ASM', name: 'Area', mobile: '9000000003', reportsToId: 'RSM-1' }),
  emp({ id: 'SO-1', roleCode: 'SO', name: 'SaleO', mobile: '9000000002', reportsToId: 'ASM-1' }),
  emp({ id: 'XSR-1', roleCode: 'XSR', name: 'Rep A', mobile: '9000000010', reportsToId: 'SO-1' }),
];
const ztmse = emp({ id: 'ZT-1', roleCode: 'ZONAL', roleLabel: 'ZTMSE', name: 'Tara', mobile: '9000000099', reportsToId: 'NSM-1' });

describe('platform zonal helpers', () => {
  it('codes + predicates + status text', () => {
    expect(ZONAL_LEVEL_CODE).toBe('ZONAL');
    expect(ZONAL_ADMIN_ROLE).toBe('ZONAL_ADMIN');
    expect(isZonalLevel(' zonal ')).toBe(true);
    expect(isSideLevel('ZONAL')).toBe(true);
    for (const c of ['XSR', 'ZNM', 'NSM', '', null, undefined]) expect(isSideLevel(c)).toBe(false);
    expect(zoneStatusText('NO_ZONE')).toBe('Zone not set');
    expect(zoneStatusText('OK')).toBe('Zone set');
    expect(zoneStatusText('ZNM_INACTIVE')).toBe('ZNM post vacant');
    expect(zoneStatusText('ZNM_INACTIVE', 'ZH')).toBe('ZH post vacant');
  });
});

describe('chain export never carries a ZTMSE', () => {
  it('a ZTMSE (even one that is a tree-leaf and would hit the safety net) is not in any row', () => {
    const withZt = buildHierarchyChainExportRows([...chain, ztmse], config);
    const without = buildHierarchyChainExportRows(chain, config);
    expect(withZt).toEqual(without);
    expect(withZt.flat()).not.toContain('ZT-1');
    expect(withZt.flat()).not.toContain('Tara');
  });

  it('round trip: download → parse → validate with a ZTMSE present = the chain people only, no XSR-ified ZTMSE', () => {
    const headers = getHierarchyChainHeaders(config);
    const raw = buildHierarchyChainExportRows([...chain, ztmse], config).map((r) =>
      Object.fromEntries(headers.map((h, i) => [h, r[i]])),
    );
    const parsed = parseHierarchyChainRows(raw, config);
    expect(parsed.hasErrors).toBe(false);
    expect(parsed.employeeRows.map((r) => r.employeeId).sort()).toEqual(chain.map((e) => e.id).sort());
    const v = validateEmployeeUpload(parsed.employeeRows, chain, config, {
      zonal: { label: 'ZTMSE', people: [{ code: 'ZT-1', mobile: '9000000099' }] },
    });
    expect(v.canProceed).toBe(true);
  });
});

describe('upload refuses ZTMSE rows', () => {
  const zonal = { label: 'ZTMSE', people: [{ code: 'ZT-1', mobile: '9000000099' }] };
  const row = (o: Partial<Record<string, string | number>>) => ({
    rowNum: 2, hierarchy: 'XSR', employeeId: 'XSR-9', employeeName: 'New', employeePhone: '9000000077',
    reportingManagerHierarchy: 'SO', reportingManagerEmployeeId: 'SO-1', ...o,
  }) as never;

  it("a row using a ZTMSE's ID → error naming the panel", () => {
    const v = validateEmployeeUpload([row({ employeeId: 'ZT-1' })], chain, config, { zonal });
    expect(v.canProceed).toBe(false);
    expect(v.rows[0].errors.join(' ')).toMatch(/"ZT-1" is a ZTMSE\. ZTMSEs are managed in the ZTMSE panel on this page/);
  });

  it('a row reporting to a ZTMSE → error', () => {
    const v = validateEmployeeUpload([row({ reportingManagerEmployeeId: 'ZT-1' })], chain, config, { zonal });
    expect(v.rows[0].errors.join(' ')).toMatch(/"ZT-1" is a ZTMSE — nobody reports to a ZTMSE/);
  });

  it("a row reusing a ZTMSE's phone → error", () => {
    const v = validateEmployeeUpload([row({ employeePhone: '9000000099' })], chain, config, { zonal });
    expect(v.rows[0].errors.join(' ')).toMatch(/already registered to ZTMSE "ZT-1"/);
  });

  it("a row reusing a REMOVED ZTMSE's ID → \"belonged to a removed ZTMSE — use a new ID\"", () => {
    const v = validateEmployeeUpload([row({ employeeId: 'ZT-OLD' })], chain, config, {
      zonal: { ...zonal, removedCodes: ['ZT-OLD'] },
    });
    expect(v.canProceed).toBe(false);
    expect(v.rows[0].errors).toContain('"ZT-OLD" belonged to a removed ZTMSE — use a new ID.');
  });

  it('no zonal option (Deoleo / Bajaj) → no zonal checks, same result as before', () => {
    const a = validateEmployeeUpload([row({})], chain, config);
    const b = validateEmployeeUpload([row({})], chain, config, {});
    expect(a).toEqual(b);
    expect(a.canProceed).toBe(true);
  });
});
