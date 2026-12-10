import { LISTED_OUTLET } from './sales.service';
import {
  isSideLevel,
  isZonalLevel,
  loadZonalByUser,
  loadZonalInfo,
  loadZonalMap,
  SIDE_LEVEL_CODES,
  ZONAL_LEVEL_CODE,
  ZONAL_LEVEL_NUMBER,
  ZONE_LISTED_OUTLET,
  zonalReportingTargetId,
  zoneMembers,
  zoneOutletIds,
  zoneStatusOf,
  type ZoneOutletReader,
} from './zonal';

/**
 *   nsm ─ znm ─ rsm ─ asm ─ so ─ xsr
 *       │           └─ asm2 ─ xsr2
 *       └ znm2 ─ rsm2 ─ xsr3
 *   nsm ─ ztmse (ZONAL, zone = znm)
 */
const LEVEL: Record<string, string> = {
  nsm: 'NSM', znm: 'ZNM', rsm: 'RSM', asm: 'ASM', so: 'SO', xsr: 'XSR', asm2: 'ASM', xsr2: 'XSR',
  znm2: 'ZNM', rsm2: 'RSM', xsr3: 'XSR', ztmse: 'ZONAL',
};
const levelCodeOf = (id: string) => LEVEL[id] ?? null;
const EDGES = [
  { id: 'nsm', reportingToId: null },
  { id: 'znm', reportingToId: 'nsm' },
  { id: 'rsm', reportingToId: 'znm' },
  { id: 'asm', reportingToId: 'rsm' },
  { id: 'so', reportingToId: 'asm' },
  { id: 'xsr', reportingToId: 'so' },
  { id: 'asm2', reportingToId: 'rsm' },
  { id: 'xsr2', reportingToId: 'asm2' },
  { id: 'znm2', reportingToId: 'nsm' },
  { id: 'rsm2', reportingToId: 'znm2' },
  { id: 'xsr3', reportingToId: 'rsm2' },
  { id: 'ztmse', reportingToId: 'nsm' },
];
const sorted = (s: Set<string>) => [...s].sort();

describe('zonal constants + level predicates', () => {
  it('pins the code and level number', () => {
    expect(ZONAL_LEVEL_CODE).toBe('ZONAL');
    expect(ZONAL_LEVEL_NUMBER).toBe(50);
    expect(SIDE_LEVEL_CODES).toEqual(['ZONAL']);
  });
  it('isZonalLevel trims + upper-cases; null/blank/ladder codes are false', () => {
    expect(isZonalLevel('ZONAL')).toBe(true);
    expect(isZonalLevel(' zonal ')).toBe(true);
    for (const c of [null, undefined, '', 'ZNM', 'NSM', 'XSR', 'ZONALX']) expect(isZonalLevel(c)).toBe(false);
  });
  it('isSideLevel', () => {
    expect(isSideLevel('Zonal')).toBe(true);
    expect(isSideLevel('RSM')).toBe(false);
    expect(isSideLevel(null)).toBe(false);
  });
});

describe('zoneStatusOf', () => {
  const live = { deletedAt: null, isActive: true, levelCode: 'ZNM' };
  it('NO_ZONE / OK / INACTIVE / REMOVED / INVALID', () => {
    expect(zoneStatusOf(null, undefined)).toBe('NO_ZONE');
    expect(zoneStatusOf('z', live)).toBe('OK');
    expect(zoneStatusOf('z', { ...live, isActive: false })).toBe('ZNM_INACTIVE');
    expect(zoneStatusOf('z', { ...live, deletedAt: new Date() })).toBe('ZNM_REMOVED');
    expect(zoneStatusOf('z', { ...live, deletedAt: new Date(), isActive: false })).toBe('ZNM_REMOVED');
    expect(zoneStatusOf('z', undefined)).toBe('ZNM_INVALID');
    expect(zoneStatusOf('z', { ...live, levelCode: 'RSM' })).toBe('ZNM_INVALID');
    expect(zoneStatusOf('z', { ...live, levelCode: null })).toBe('ZNM_INVALID');
    expect(zoneStatusOf('z', { ...live, levelCode: ' znm ' })).toBe('OK');
  });
});

describe('zoneMembers — THE zone rule', () => {
  it('= ZNM + all descendants; never the other zone, the NSM or the ZTMSE', () => {
    expect(sorted(zoneMembers('znm', EDGES, { levelCodeOf }))).toEqual(
      ['asm', 'asm2', 'rsm', 'so', 'xsr', 'xsr2', 'znm'].sort(),
    );
    expect(sorted(zoneMembers('znm2', EDGES, { levelCodeOf }))).toEqual(['rsm2', 'xsr3', 'znm2']);
  });
  it('is empty for null, unknown id, or (with levelCodeOf) a non-ZNM id', () => {
    expect(zoneMembers(null, EDGES).size).toBe(0);
    expect(zoneMembers('nope', EDGES).size).toBe(0);
    expect(zoneMembers('rsm', EDGES, { levelCodeOf }).size).toBe(0);
    expect(zoneMembers('ztmse', EDGES, { levelCodeOf }).size).toBe(0);
    // Without levelCodeOf the level is not checked (pure tree rule).
    expect(sorted(zoneMembers('rsm2', EDGES))).toEqual(['rsm2', 'xsr3']);
  });
  it('walks THROUGH a removed middle manager; returns it only with includeDeleted', () => {
    const edges = EDGES.map((e) => (e.id === 'asm' ? { ...e, deletedAt: new Date() } : e));
    const live = zoneMembers('znm', edges, { levelCodeOf });
    expect(live.has('asm')).toBe(false);
    expect(live.has('so')).toBe(true);
    expect(live.has('xsr')).toBe(true);
    expect(zoneMembers('znm', edges, { levelCodeOf, includeDeleted: true }).has('asm')).toBe(true);
  });
  it('a removed ZNM: excluded itself (its team stays) unless includeDeleted', () => {
    const edges = EDGES.map((e) => (e.id === 'znm' ? { ...e, deletedAt: new Date() } : e));
    const live = zoneMembers('znm', edges, { levelCodeOf });
    expect(live.has('znm')).toBe(false);
    expect(live.has('rsm')).toBe(true);
    expect(zoneMembers('znm', edges, { levelCodeOf, includeDeleted: true }).has('znm')).toBe(true);
  });
  it('an inactive (vacant) ZNM is still a member', () => {
    const edges = EDGES.map((e) => (e.id === 'znm' ? { ...e, isActive: false } : e));
    expect(zoneMembers('znm', edges, { levelCodeOf }).has('znm')).toBe(true);
  });
  it('never contains a ZONAL id and does not walk through one (corrupt: someone reports to a ZTMSE)', () => {
    const edges = [
      ...EDGES.map((e) => (e.id === 'ztmse' ? { ...e, reportingToId: 'rsm' } : e)),
      { id: 'under-ztmse', reportingToId: 'ztmse' },
    ];
    const m = zoneMembers('znm', edges, { levelCodeOf });
    expect(m.has('ztmse')).toBe(false);
    expect(m.has('under-ztmse')).toBe(false);
    expect(m.has('xsr')).toBe(true);
  });
  it('is cycle-safe (a loop through the zone)', () => {
    const edges = EDGES.map((e) => (e.id === 'znm' ? { ...e, reportingToId: 'xsr' } : e));
    expect(sorted(zoneMembers('znm', edges, { levelCodeOf }))).toEqual(
      ['asm', 'asm2', 'rsm', 'so', 'xsr', 'xsr2', 'znm'].sort(),
    );
  });
});

describe('zonalReportingTargetId — nearest NSM above the ZNM', () => {
  it('finds the NSM', () => {
    expect(zonalReportingTargetId('znm', EDGES, levelCodeOf)).toBe('nsm');
  });
  it('null for no zone, a top-level ZNM, or a loop', () => {
    expect(zonalReportingTargetId(null, EDGES, levelCodeOf)).toBeNull();
    const top = EDGES.map((e) => (e.id === 'znm' ? { ...e, reportingToId: null } : e));
    expect(zonalReportingTargetId('znm', top, levelCodeOf)).toBeNull();
    const loop = EDGES.map((e) => (e.id === 'znm' ? { ...e, reportingToId: 'xsr' } : e));
    expect(zonalReportingTargetId('znm', loop, levelCodeOf)).toBeNull();
  });
  it('skips a removed NSM to the next NSM above; a vacant NSM is still the target', () => {
    const edges = [
      { id: 'top', reportingToId: null },
      { id: 'nsm', reportingToId: 'top', deletedAt: new Date() },
      { id: 'znm', reportingToId: 'nsm' },
    ];
    const lv = (id: string) => ({ top: 'NSM', nsm: 'NSM', znm: 'ZNM' })[id] ?? null;
    expect(zonalReportingTargetId('znm', edges, lv)).toBe('top');
    const vacant = edges.map((e) => (e.id === 'nsm' ? { ...e, deletedAt: null, isActive: false } : e));
    expect(zonalReportingTargetId('znm', vacant, lv)).toBe('nsm');
  });
});

// ─── Loaders over a tiny in-memory "prisma" ───────────────────────────────────

type Row = {
  id: string;
  clientId: string;
  userId: string;
  zoneZnmId: string | null;
  isActive: boolean;
  deletedAt: Date | null;
  reportingToId: string | null;
  hierarchyLevel: { code: string; name: string };
};
function fakeDb(rows: Row[], assignments: Array<{ salesUserId: string; outletId: string | null; unassignedAt: Date | null }> = []) {
  const matches = (r: Row, where: Record<string, unknown>) =>
    Object.entries(where).every(([k, v]) => {
      if (k === 'hierarchyLevel') return r.hierarchyLevel.code === (v as { code: string }).code;
      if (k === 'id' && v && typeof v === 'object') return ((v as { in: string[] }).in ?? []).includes(r.id);
      return (r as unknown as Record<string, unknown>)[k] === v;
    });
  const pick = (r: Row) => ({
    id: r.id,
    zoneZnmId: r.zoneZnmId,
    isActive: r.isActive,
    deletedAt: r.deletedAt,
    reportingToId: r.reportingToId,
    hierarchyLevel: r.hierarchyLevel,
  });
  const lastAssignWhere: { value?: unknown } = {};
  const db = {
    lastAssignWhere,
    salesUser: {
      findFirst: jest.fn(async ({ where }: { where: Record<string, unknown> }) => {
        const r = rows.find((x) => matches(x, where));
        return r ? pick(r) : null;
      }),
      findMany: jest.fn(async ({ where }: { where: Record<string, unknown> }) =>
        rows.filter((x) => matches(x, where)).map(pick),
      ),
    },
    salesUserAssignment: {
      findMany: jest.fn(async ({ where }: { where: { salesUserId: { in: string[] } } }) => {
        lastAssignWhere.value = where;
        return assignments.filter((a) => where.salesUserId.in.includes(a.salesUserId) && a.unassignedAt === null && a.outletId);
      }),
    },
  };
  return db as unknown as ZoneOutletReader & { lastAssignWhere: { value?: unknown } };
}
const lvl = (code: string, name = code) => ({ code, name });
const row = (id: string, code: string, extra: Partial<Row> = {}, name?: string): Row => ({
  id, clientId: 't1', userId: `u-${id}`, zoneZnmId: null, isActive: true, deletedAt: null, reportingToId: null,
  hierarchyLevel: lvl(code, name ?? code), ...extra,
});

describe('loaders', () => {
  const base = [
    row('nsm', 'NSM'),
    row('znm', 'ZNM', { reportingToId: 'nsm' }),
    row('rsm', 'RSM', { reportingToId: 'znm' }),
    row('zt1', 'ZONAL', { zoneZnmId: 'znm', reportingToId: 'nsm' }, 'ZTMSE'),
    row('zt2', 'ZONAL', {}, 'ZTMSE'),
    row('zt3', 'ZONAL', { zoneZnmId: 'rsm' }, 'ZTMSE'),
    row('zt4', 'ZONAL', { zoneZnmId: 'other-tenant-znm' }, 'ZTMSE'),
    row('other-tenant-znm', 'ZNM', { clientId: 't2' }),
  ];

  it('loadZonalInfo: OK with the client label; null for a ladder position / unknown / other tenant', async () => {
    const db = fakeDb(base);
    await expect(loadZonalInfo(db, 't1', 'zt1')).resolves.toEqual({
      salesUserId: 'zt1', znmSalesUserId: 'znm', zoneStatus: 'OK', label: 'ZTMSE',
    });
    await expect(loadZonalInfo(db, 't1', 'rsm')).resolves.toBeNull();
    await expect(loadZonalInfo(db, 't1', 'nope')).resolves.toBeNull();
    await expect(loadZonalInfo(db, 't2', 'zt1')).resolves.toBeNull();
    await expect(loadZonalInfo(db, 't1', '')).resolves.toBeNull();
  });

  it('loadZonalInfo: NO_ZONE, not-a-ZNM and cross-tenant link → status + null znm id', async () => {
    const db = fakeDb(base);
    expect(await loadZonalInfo(db, 't1', 'zt2')).toMatchObject({ zoneStatus: 'NO_ZONE', znmSalesUserId: null });
    expect(await loadZonalInfo(db, 't1', 'zt3')).toMatchObject({ zoneStatus: 'ZNM_INVALID', znmSalesUserId: null });
    expect(await loadZonalInfo(db, 't1', 'zt4')).toMatchObject({ zoneStatus: 'ZNM_INVALID', znmSalesUserId: null });
  });

  it('loadZonalInfo: removed / inactive ZNM keeps the id (for includeDeleted retrieval)', async () => {
    const removed = fakeDb(base.map((r) => (r.id === 'znm' ? { ...r, deletedAt: new Date() } : r)));
    expect(await loadZonalInfo(removed, 't1', 'zt1')).toMatchObject({ zoneStatus: 'ZNM_REMOVED', znmSalesUserId: 'znm' });
    const inactive = fakeDb(base.map((r) => (r.id === 'znm' ? { ...r, isActive: false } : r)));
    expect(await loadZonalInfo(inactive, 't1', 'zt1')).toMatchObject({ zoneStatus: 'ZNM_INACTIVE', znmSalesUserId: 'znm' });
  });

  it('loadZonalInfo falls back to the generic label when the level name is blank', async () => {
    const db = fakeDb([row('z', 'ZONAL', {}, '  ')]);
    expect((await loadZonalInfo(db, 't1', 'z'))?.label).toBe('Zonal admin');
  });

  it('loadZonalByUser: by login; a removed zonal position is not an actor', async () => {
    const db = fakeDb(base);
    expect(await loadZonalByUser(db, 't1', 'u-zt1')).toMatchObject({ salesUserId: 'zt1', zoneStatus: 'OK' });
    expect(await loadZonalByUser(db, 't1', 'u-rsm')).toBeNull();
    expect(await loadZonalByUser(db, 't1', '')).toBeNull();
    const removed = fakeDb(base.map((r) => (r.id === 'zt1' ? { ...r, deletedAt: new Date() } : r)));
    expect(await loadZonalByUser(removed, 't1', 'u-zt1')).toBeNull();
  });

  it('loadZonalMap: every zonal position of the tenant with its status', async () => {
    const db = fakeDb(base);
    const m = await loadZonalMap(db, 't1');
    expect([...m.keys()].sort()).toEqual(['zt1', 'zt2', 'zt3', 'zt4']);
    expect(m.get('zt1')).toMatchObject({ zoneStatus: 'OK', znmSalesUserId: 'znm' });
    expect(m.get('zt2')?.zoneStatus).toBe('NO_ZONE');
    expect(m.get('zt3')?.zoneStatus).toBe('ZNM_INVALID');
    expect(m.get('zt4')?.zoneStatus).toBe('ZNM_INVALID');
    expect((await loadZonalMap(fakeDb([row('a', 'NSM')]), 't1')).size).toBe(0);
  });

  it('zoneOutletIds: active assignments of live zone members only (never the ZTMSE, other zones, unassigned)', async () => {
    const rows = [
      ...base,
      row('xsr', 'XSR', { reportingToId: 'rsm' }),
      row('gone', 'XSR', { reportingToId: 'rsm', deletedAt: new Date() }),
      row('znm2', 'ZNM', { reportingToId: 'nsm' }),
      row('xsr9', 'XSR', { reportingToId: 'znm2' }),
    ];
    const db = fakeDb(rows, [
      { salesUserId: 'xsr', outletId: 'o2', unassignedAt: null },
      { salesUserId: 'rsm', outletId: 'o1', unassignedAt: null },
      { salesUserId: 'xsr', outletId: 'o1', unassignedAt: null },
      { salesUserId: 'xsr', outletId: 'old', unassignedAt: new Date() },
      { salesUserId: 'gone', outletId: 'o-gone', unassignedAt: null },
      { salesUserId: 'zt1', outletId: 'o-ztmse', unassignedAt: null },
      { salesUserId: 'xsr9', outletId: 'o-other', unassignedAt: null },
    ]);
    await expect(zoneOutletIds(db, 't1', 'znm')).resolves.toEqual(['o1', 'o2']);
    expect(db.lastAssignWhere.value).toMatchObject({ unassignedAt: null, outlet: { clientId: 't1', deletedAt: null } });
    await expect(zoneOutletIds(db, 't1', 'rsm')).resolves.toEqual([]); // not a ZNM
    await expect(zoneOutletIds(db, 't1', '')).resolves.toEqual([]);
  });

  it('ZONE_LISTED_OUTLET is the same filter as the sales LISTED_OUTLET', () => {
    expect(ZONE_LISTED_OUTLET).toEqual(LISTED_OUTLET);
  });
});
