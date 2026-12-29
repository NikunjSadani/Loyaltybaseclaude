import { ForbiddenException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import {
  buildLocationReport,
  istBounds,
  LOCATION_REPORT_OFF_MESSAGE,
  LOCATION_TIMEOUT_MESSAGE,
  locationAggregateSql,
  locationBlockedListSql,
  LOCATION_BLOCKED_ROW_CAP,
  LOCATION_EXPORT_QUERY_TIMEOUT_MS,
  locationSwitchedOffBanner,
  pageOfLocationReport,
  resolveLocationParams,
  type LocationAggRow,
  type LocationParams,
} from './location-compliance-report';
import { ReportsService } from '../reports.service';
import { USAGE_QUERY_TIMEOUT_MS } from '../usage/usage-report';
import {
  distanceKmCell,
  LOCATION_ABOUT_SHEET,
  LOCATION_BLOCKED_HEADERS,
  LOCATION_BLOCKED_NONE_ROW,
  LOCATION_BLOCKED_SHEET,
  locationBlockedSheetRows,
  LOCATION_COMPLIANCE_KIND,
  LOCATION_REPORT_HEADERS,
  LOCATION_REPORT_NONE_MESSAGE,
} from '../../exports/kinds/batch2/location-compliance.kind';
import { startPgliteTestDb, type PgliteTestDb } from '../../common/testing/pglite-testkit-spec';

const NOW = new Date('2026-11-20T06:30:00.000Z'); // 12:00 IST

const params = (over: Partial<LocationParams> = {}): LocationParams => ({
  from: '2026-11-01',
  to: '2026-11-30',
  role: null,
  region: null,
  sort: 'issues',
  page: 1,
  pageSize: 50,
  ...over,
});

const agg = (userId: string | null, o: Partial<LocationAggRow> = {}): LocationAggRow => ({
  userId,
  isTotal: userId === null ? 1 : 0,
  kycs: 0,
  visibilityCaptures: 0,
  noGps: 0,
  poorAccuracy: 0,
  unverifiable: 0,
  blockedOutside: 0,
  medianAccuracyM: null,
  medianLockMs: null,
  ...o,
});

function fixtures() {
  return {
    // deoleo = emergency off (explicit false); acme = no key → DEFAULT ON (owner 2026-11-21).
    features: { bajaj: { requireLocation: true, outletMasterGeo: true }, deoleo: { requireLocation: false }, acme: {} } as Record<string, Record<string, unknown>>,
    users: [
      { id: 'isr1', clientId: 'bajaj', name: 'Asha ISR', phone: '919876500001', role: 'SALES_ISR', salesUser: { region: null, zone: null } },
      { id: 'so1', clientId: 'bajaj', name: 'Bala SO', phone: '919876500002', role: 'SALES_SO', salesUser: { region: 'West', zone: null } },
      { id: 'isr2', clientId: 'bajaj', name: 'Idle ISR', phone: '919876500003', role: 'SALES_ISR', salesUser: { region: null, zone: null } },
      { id: 'dso', clientId: 'deoleo', name: 'Deoleo SO', phone: '919800000001', role: 'SALES_SO', salesUser: null },
    ],
    assignments: [
      { salesUser: { userId: 'isr1', clientId: 'bajaj' }, outlet: { state: 'Maharashtra', deletedAt: null, clientId: 'bajaj' } },
      { salesUser: { userId: 'so1', clientId: 'bajaj' }, outlet: { state: 'Gujarat', deletedAt: null, clientId: 'bajaj' } },
    ],
    // What Postgres would return for the bajaj population (the SQL itself is proven against PGlite below).
    agg: [
      agg('isr1', { kycs: 4, visibilityCaptures: 6, noGps: 1, poorAccuracy: 2, unverifiable: 1, blockedOutside: 3, medianAccuracyM: 14.6, medianLockMs: 2100 }),
      agg('so1', { kycs: 1, visibilityCaptures: 0, medianAccuracyM: 8, medianLockMs: 900 }),
      agg(null, { kycs: 5, visibilityCaptures: 6, noGps: 1, poorAccuracy: 2, unverifiable: 1, blockedOutside: 3, medianAccuracyM: '12', medianLockMs: '1500' }),
    ],
    // What Postgres would return for the blocked list (newest first) — 3 rows for isr1 = its blockedOutside.
    blocked: [
      { at: new Date('2026-11-19T13:05:00.000Z'), outletId: 'o1', outletCode: 'BJ-001', outletName: 'Shree Stores', actorId: 'isr1', flow: 'VISIBILITY', distanceM: 412.4, accuracyM: '18' },
      { at: new Date('2026-11-10T04:00:00.000Z'), outletId: 'o9', outletCode: null, outletName: null, actorId: 'isr1', flow: 'KYC', distanceM: 250, accuracyM: null },
      { at: '2026-11-02T18:45:00.000Z', outletId: 'o1', outletCode: 'BJ-001', outletName: 'Shree Stores', actorId: 'isr1', flow: 'KYC', distanceM: null, accuracyM: 30 },
    ] as any[],
  };
}

const isListSql = (sql: any) => String(sql.text).includes('LIMIT');

function fakePrisma(fx = fixtures()) {
  // eslint-disable-next-line prefer-const
  let ref: any;
  const prisma = {
    client: { findUnique: jest.fn(async ({ where }: any) => ({ features: fx.features[where.id] ?? {} })) },
    programSetting: { findUnique: jest.fn(async () => null) },
    user: { findMany: jest.fn(async ({ where }: any) => fx.users.filter((u) => u.clientId === where.clientId && where.role.in.includes(u.role))) },
    salesUserAssignment: {
      findMany: jest.fn(async ({ where }: any) => fx.assignments.filter((a) => a.salesUser.clientId === where.salesUser.clientId)),
    },
    $executeRawUnsafe: jest.fn(async () => 0),
    $transaction: jest.fn(async (fn: any) => fn(ref)),
    $queryRaw: jest.fn(async (sql: any) => (sql.values[0] !== 'bajaj' ? [] : isListSql(sql) ? fx.blocked : fx.agg)),
    auditLog: { create: jest.fn().mockResolvedValue({}), findFirst: jest.fn().mockResolvedValue(null) },
  };
  ref = prisma;
  return prisma;
}

describe('resolveLocationParams', () => {
  it('defaults: last 30 IST days, issues sort, page 1 × 50', () => {
    expect(resolveLocationParams({}, NOW)).toEqual({
      from: '2026-10-22', to: '2026-11-20', role: null, region: null, sort: 'issues', page: 1, pageSize: 50,
    });
  });

  it('IST bounds: inclusive days → [00:00 IST, next-day 00:00 IST)', () => {
    const b = istBounds('2026-11-01', '2026-11-30');
    expect(b.start.toISOString()).toBe('2026-10-31T18:30:00.000Z');
    expect(b.end.toISOString()).toBe('2026-11-30T18:30:00.000Z');
  });
});

describe('buildLocationReport', () => {
  it('TENANT ISOLATION: every read pinned to the caller tenant; another tenant never appears', async () => {
    const prisma = fakePrisma();
    const r = await buildLocationReport(prisma as any, 'bajaj', params(), NOW);
    expect(prisma.user.findMany.mock.calls[0][0].where.clientId).toBe('bajaj');
    expect(prisma.salesUserAssignment.findMany.mock.calls[0][0].where.salesUser).toEqual({ clientId: 'bajaj' });
    const sql = prisma.$queryRaw.mock.calls[0][0];
    expect(sql.values[0]).toBe('bajaj');
    const repIds = sql.values.find((v: unknown) => Array.isArray(v));
    expect(repIds.sort()).toEqual(['isr1', 'isr2', 'so1']); // only bajaj sales users
    expect(r.rows.map((x) => x.userId)).not.toContain('dso');
  });

  it('refuses a missing tenant (403) before any read', async () => {
    const prisma = fakePrisma();
    await expect(buildLocationReport(prisma as any, ' ', params(), NOW)).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.user.findMany).not.toHaveBeenCalled();
  });

  it('rows = reps with activity only; numbers + rounded medians; totals from the SQL totals row', async () => {
    const r = await buildLocationReport(fakePrisma() as any, 'bajaj', params(), NOW);
    expect(r.rows.map((x) => x.userId)).toEqual(['isr1', 'so1']); // isr2 had nothing → not listed
    expect(r.rows[0]).toMatchObject({
      kycs: 4, visibilityCaptures: 6, noGps: 1, poorAccuracy: 2, unverifiable: 1, blockedOutside: 3,
      medianAccuracyM: 15, medianLockMs: 2100, regions: ['Maharashtra'],
    });
    expect(r.rows[1].regions).toEqual(['West']); // employee-record region wins over the assigned outlet state
    expect(r.totals).toEqual({
      reps: 2, kycs: 5, visibilityCaptures: 6, noGps: 1, poorAccuracy: 2, unverifiable: 1, blockedOutside: 3,
      medianAccuracyM: 12, medianLockMs: 1500,
    });
    expect(r.setting).toEqual({ requireLocation: true, switchedOffSince: null, fenceOn: true, outletMasterFence: true });
  });

  it('role / region filters shrink the rep ids sent to SQL (totals follow the filter)', async () => {
    const prisma = fakePrisma();
    await buildLocationReport(prisma as any, 'bajaj', params({ region: 'west' }), NOW);
    const ids = prisma.$queryRaw.mock.calls[0][0].values.find((v: unknown) => Array.isArray(v));
    expect(ids).toEqual(['so1']);
    prisma.$queryRaw.mockClear();
    await buildLocationReport(prisma as any, 'bajaj', params({ role: 'SALES_ISR' }), NOW);
    expect(prisma.$queryRaw.mock.calls[0][0].values.find((v: unknown) => Array.isArray(v)).sort()).toEqual(['isr1', 'isr2']);
  });

  it('no reps in the filter → no SQL at all, empty totals', async () => {
    const prisma = fakePrisma();
    const r = await buildLocationReport(prisma as any, 'bajaj', params({ region: 'Nowhere' }), NOW);
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
    expect(r.rows).toEqual([]);
    expect(r.totals.reps).toBe(0);
    expect(r.totals.medianAccuracyM).toBeNull();
  });

  it('DEFAULT ON: a tenant with no requireLocation key gets the report (no 403); setting reads ON', async () => {
    const prisma = fakePrisma();
    const r = await buildLocationReport(prisma as any, 'acme', params(), NOW);
    expect(r.setting.requireLocation).toBe(true);
  });

  it('AUDIT 2026-11-21 #4: emergency off (explicit false) → report STILL available; setting OFF + switchedOffSince from the console audit', async () => {
    const prisma = fakePrisma();
    prisma.auditLog.findFirst.mockResolvedValueOnce({ createdAt: new Date('2026-11-21T05:00:00.000Z') });
    const r = await buildLocationReport(prisma as any, 'deoleo', params(), NOW);
    expect(r.setting).toMatchObject({ requireLocation: false, switchedOffSince: '2026-11-21T05:00:00.000Z' });
    expect(prisma.user.findMany.mock.calls[0][0].where.clientId).toBe('deoleo'); // history is read, not hidden
    expect(prisma.auditLog.findFirst.mock.calls[0][0].where).toEqual({
      entityType: 'ClientFeatures', entityId: 'deoleo', newValues: { path: ['requireLocation'], equals: false },
    });
    expect(locationSwitchedOffBanner(r.setting.switchedOffSince)).toBe(
      'Location is currently switched off for this client (emergency off since 21 Nov 2026) — new submissions may have no location.',
    );
  });

  it('emergency off with no audit row / a failed audit read → switchedOffSince null ("since" omitted)', async () => {
    const prisma = fakePrisma();
    prisma.auditLog.findFirst.mockRejectedValueOnce(new Error('db down'));
    const r = await buildLocationReport(prisma as any, 'deoleo', params(), NOW);
    expect(r.setting.switchedOffSince).toBeNull();
    expect(locationSwitchedOffBanner(null)).toBe(
      'Location is currently switched off for this client (emergency off) — new submissions may have no location.',
    );
  });

  it('ON → no switched-off lookup at all', async () => {
    const prisma = fakePrisma();
    const r = await buildLocationReport(prisma as any, 'bajaj', params(), NOW);
    expect(r.setting.switchedOffSince).toBeNull();
    expect(prisma.auditLog.findFirst).not.toHaveBeenCalled();
  });

  it('unknown tenant (no client row) → 403 before any roster read', async () => {
    const prisma = fakePrisma();
    prisma.client.findUnique.mockResolvedValueOnce(null as any);
    await expect(buildLocationReport(prisma as any, 'ghost', params(), NOW)).rejects.toThrow(
      new ForbiddenException(LOCATION_REPORT_OFF_MESSAGE),
    );
    expect(prisma.user.findMany).not.toHaveBeenCalled();
  });

  it('statement timeout → a clear 503 worded for this report', async () => {
    const prisma = fakePrisma();
    prisma.$transaction.mockRejectedValueOnce(new Error('canceling statement due to statement timeout (57014)'));
    await expect(buildLocationReport(prisma as any, 'bajaj', params(), NOW)).rejects.toThrow(
      new ServiceUnavailableException(LOCATION_TIMEOUT_MESSAGE),
    );
  });

  it('BLOCKED LIST: JSON path never runs the list query; the Excel path runs it with the SAME tenant, rep ids and bounds as the count', async () => {
    const prisma = fakePrisma();
    const json = await buildLocationReport(prisma as any, 'bajaj', params(), NOW);
    expect(json.blockedList).toBeUndefined();
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);

    for (const over of [{}, { role: 'SALES_ISR' }, { region: 'west' }] as Partial<LocationParams>[]) {
      prisma.$queryRaw.mockClear();
      await buildLocationReport(prisma as any, 'bajaj', params(over), NOW, { blockedList: true });
      expect(prisma.$queryRaw).toHaveBeenCalledTimes(2);
      const [aggSql, listSql] = prisma.$queryRaw.mock.calls.map((c: any[]) => c[0]);
      expect(isListSql(listSql)).toBe(true);
      const ids = (s: any) => s.values.find((v: unknown) => Array.isArray(v));
      const dates = (s: any) => s.values.filter((v: unknown) => v instanceof Date).map((d: Date) => d.toISOString());
      expect(ids(listSql)).toEqual(ids(aggSql)); // same rep population (role/region filters applied identically)
      expect(dates(listSql)).toEqual(dates(aggSql).slice(-2)); // same IST bounds as the block branch of the count
      expect(listSql.values.filter((v: unknown) => v === 'bajaj').length).toBeGreaterThanOrEqual(2); // tenant on join + where
      expect(listSql.values).toContain(LOCATION_BLOCKED_ROW_CAP);
    }
  });

  it('BLOCKED LIST (audit 2026-12-29): Excel path = ONE REPEATABLE READ snapshot + the longer export budget; JSON path unchanged', async () => {
    const prisma = fakePrisma();
    await buildLocationReport(prisma as any, 'bajaj', params(), NOW);
    const jsonOpts = (prisma.$transaction.mock.calls[0] as unknown[])[1];
    expect(jsonOpts).toEqual({ maxWait: 5_000, timeout: USAGE_QUERY_TIMEOUT_MS + 5_000 });
    expect(prisma.$executeRawUnsafe).toHaveBeenCalledWith(`SET LOCAL statement_timeout = ${USAGE_QUERY_TIMEOUT_MS}`);

    prisma.$transaction.mockClear();
    prisma.$executeRawUnsafe.mockClear();
    await buildLocationReport(prisma as any, 'bajaj', params(), NOW, { blockedList: true });
    expect((prisma.$transaction.mock.calls[0] as unknown[])[1]).toEqual({
      maxWait: 5_000,
      timeout: LOCATION_EXPORT_QUERY_TIMEOUT_MS + 5_000,
      isolationLevel: 'RepeatableRead',
    });
    expect(prisma.$executeRawUnsafe).toHaveBeenCalledWith(`SET LOCAL statement_timeout = ${LOCATION_EXPORT_QUERY_TIMEOUT_MS}`);
  });

  it('BLOCKED LIST: rows mapped to rep name/role (no phone), numbers rounded; total = the blockedOutside total', async () => {
    const r = await buildLocationReport(fakePrisma() as any, 'bajaj', params(), NOW, { blockedList: true });
    const list = r.blockedList!;
    expect(list).toMatchObject({ total: 3, capped: false });
    expect(list.rows).toHaveLength(3);
    expect(list.rows[0]).toMatchObject({
      outletCode: 'BJ-001', outletName: 'Shree Stores', repUserId: 'isr1', repName: 'Asha ISR', repRole: 'SALES_ISR',
      flow: 'VISIBILITY', distanceM: 412, accuracyM: 18,
    });
    expect(list.rows[2].at).toBeInstanceOf(Date);
    expect(JSON.stringify(list)).not.toMatch(/9198765/); // no phone numbers anywhere in the list
    // parity: per-rep rows === that rep's blockedOutside on the Location rows
    for (const row of r.rows) expect(list.rows.filter((b) => b.repUserId === row.userId)).toHaveLength(row.blockedOutside);
  });

  it('BLOCKED LIST: another tenant → no rows (the list query is pinned to the caller tenant)', async () => {
    const prisma = fakePrisma();
    const r = await buildLocationReport(prisma as any, 'deoleo', params(), NOW, { blockedList: true });
    expect(r.blockedList).toEqual({ rows: [], total: 0, capped: false });
    const listSql = prisma.$queryRaw.mock.calls.map((c: any[]) => c[0]).find(isListSql);
    expect(listSql.values).not.toContain('bajaj');
    expect(listSql.values.find((v: unknown) => Array.isArray(v))).toEqual(['dso']);
  });

  it('sorts by issues (default) / captures / name; pagination keeps totals', async () => {
    const prisma = fakePrisma();
    expect((await buildLocationReport(prisma as any, 'bajaj', params({ sort: 'name' }), NOW)).rows.map((r) => r.userId)).toEqual(['isr1', 'so1']);
    const r = await buildLocationReport(prisma as any, 'bajaj', params(), NOW);
    const pg = pageOfLocationReport(r, params({ page: 2, pageSize: 1 }));
    expect(pg).toMatchObject({ page: 2, pageCount: 2, totalRows: 2 });
    expect(pg.rows.map((x) => x.userId)).toEqual(['so1']);
    expect(pg.totals).toEqual(r.totals);
  });
});

// ─── The aggregate SQL against a REAL Postgres (PGlite) ─────────────────────────────────────────────────────
describe('locationAggregateSql — real Postgres', () => {
  let db: PgliteTestDb;
  const { start, end } = istBounds('2026-11-01', '2026-11-30');

  beforeAll(async () => {
    db = startPgliteTestDb();
    await db.exec(`
      CREATE TABLE "users" ("id" TEXT PRIMARY KEY, "clientId" TEXT NOT NULL);
      CREATE TABLE "sales_users" ("id" TEXT PRIMARY KEY, "userId" TEXT NOT NULL, "clientId" TEXT NOT NULL);
      CREATE TABLE "kyc_submissions" ("id" TEXT PRIMARY KEY, "userId" TEXT NOT NULL, "submittedAt" TIMESTAMP(3),
        "boardPhotoLat" DECIMAL(10,8), "boardPhotoLng" DECIMAL(11,8), "boardPhotoGeoAccuracy" DECIMAL(8,2),
        "geoFenceStatus" TEXT, "geoLockMs" INTEGER);
      CREATE TABLE "visibility_capture_submissions" ("id" TEXT PRIMARY KEY, "clientId" TEXT NOT NULL,
        "submittedBySalesUserId" TEXT, "createdAt" TIMESTAMP(3) NOT NULL, "captureLat" DECIMAL(10,8),
        "captureLng" DECIMAL(11,8), "captureAccuracy" DECIMAL(8,2), "geoFenceOk" BOOLEAN);
      CREATE TABLE "audit_logs" ("id" TEXT PRIMARY KEY, "actorId" TEXT, "entityType" TEXT NOT NULL, "metadata" JSONB,
        "createdAt" TIMESTAMP(3) NOT NULL, "entityId" TEXT);
      CREATE TABLE "outlets" ("id" TEXT PRIMARY KEY, "clientId" TEXT NOT NULL, "outletCode" TEXT NOT NULL, "name" TEXT NOT NULL);
      INSERT INTO "outlets" VALUES ('o1','bajaj','BJ-001','Shree Stores'), ('o2','deoleo','DE-1','Deoleo Mart');

      INSERT INTO "users" VALUES ('r1','bajaj'), ('r2','bajaj'), ('x1','deoleo');
      INSERT INTO "sales_users" VALUES ('su1','r1','bajaj'), ('su2','r2','bajaj'), ('sx1','x1','deoleo');

      INSERT INTO "kyc_submissions" VALUES
        ('k1','r1','2026-11-05 06:00', 12.9, 77.5, 10,  'OK',           1000),
        ('k2','r1','2026-11-06 06:00', 12.9, 77.5, 80,  'UNVERIFIABLE', 3000),
        ('k3','r1','2026-11-07 06:00', NULL, NULL, NULL,'UNVERIFIABLE', NULL),
        ('k4','r1','2026-10-31 18:00', 12.9, 77.5, 5,   'OK',           100),   -- 23:30 IST 31 Oct → before range
        ('k5','r1','2026-11-30 18:29', 12.9, 77.5, 30,  'OK',           2000),  -- 23:59 IST 30 Nov → last minute, in
        ('k6','r1','2026-11-30 18:31', 12.9, 77.5, 30,  'OK',           2000),  -- 00:01 IST 1 Dec → after range
        ('k7','x1','2026-11-05 06:00', NULL, NULL, NULL, NULL, NULL);           -- other tenant

      INSERT INTO "visibility_capture_submissions" VALUES
        ('v1','bajaj','su1','2026-11-10 06:00', 12.9, 77.5, 20,   true),
        ('v2','bajaj','su1','2026-11-11 06:00', NULL, NULL, NULL, NULL),
        ('v3','bajaj','su2','2026-11-12 06:00', 12.9, 77.5, 60,   NULL),
        ('v4','deoleo','sx1','2026-11-12 06:00', NULL, NULL, NULL, NULL);

      INSERT INTO "audit_logs" ("id","actorId","entityType","metadata","createdAt","entityId") VALUES
        ('a1','r1','LOCATION_FENCE_BLOCK','{"flow":"KYC","clientId":"bajaj","distanceM":250,"accuracyM":null}','2026-11-08 06:00','o1'),
        -- entity = ANOTHER tenant's outlet → the row still counts/lists, but its name never leaks (join pinned to tenant)
        ('a2','r2','LOCATION_FENCE_BLOCK','{"flow":"VISIBILITY","clientId":"bajaj","distanceM":"bad"}','2026-11-08 07:00','o2'),
        ('a3','r2','USAGE_REPORT','{"clientId":"bajaj"}','2026-11-08 07:00','bajaj'),
        ('a4','x1','LOCATION_FENCE_BLOCK','{"flow":"KYC","clientId":"deoleo"}','2026-11-08 07:00','o2'),
        ('a5','r1','LOCATION_FENCE_BLOCK','{"flow":"VISIBILITY","clientId":"bajaj","distanceM":412,"accuracyM":18}','2026-11-30 18:29','o1'), -- 23:59 IST 30 Nov → in
        ('a6','r1','LOCATION_FENCE_BLOCK','{"flow":"KYC","clientId":"bajaj","distanceM":300}','2026-10-31 18:00','o1'),  -- 23:30 IST 31 Oct → before
        ('a7','r2','LOCATION_FENCE_BLOCK','{"flow":"KYC","clientId":"deoleo","distanceM":999}','2026-11-09 06:00','o2'); -- logged under another tenant
    `);
  }, 180_000); // embedded DB start can exceed 60 s under the full pre-push suite on the dev laptop (2026-12-01)

  afterAll(async () => {
    await db?.close();
  });

  it('per-rep counts, medians and ONE totals row; range edges in IST; other tenants excluded', async () => {
    const sql = locationAggregateSql('bajaj', ['r1', 'r2', 'x1'], start, end, true);
    const rows = await db.query<any>(sql.text, sql.values as unknown[]);
    const by = new Map(rows.map((r) => [r.isTotal === 1 ? 'TOTAL' : r.userId, r]));
    expect([...by.keys()].sort()).toEqual(['TOTAL', 'r1', 'r2']);
    // r1: KYC k1,k2,k3,k5 (4) + visibility v1,v2 (2) + 2 blocks (a1, a5; a6 is before the range)
    expect(by.get('r1')).toMatchObject({
      kycs: 4, visibilityCaptures: 2, noGps: 2, poorAccuracy: 1, unverifiable: 3, blockedOutside: 2,
    });
    // accuracies with a fix: 10, 80, 30, 20 → median 25 ; lock ms (KYC, non-null): 1000, 3000, 2000 → 2000
    expect(Number(by.get('r1').medianAccuracyM)).toBe(25);
    expect(Number(by.get('r1').medianLockMs)).toBe(2000);
    expect(by.get('r2')).toMatchObject({ kycs: 0, visibilityCaptures: 1, noGps: 0, poorAccuracy: 1, unverifiable: 1, blockedOutside: 1 });
    expect(by.get('r2').medianLockMs).toBeNull();
    expect(by.get('TOTAL')).toMatchObject({ kycs: 4, visibilityCaptures: 3, noGps: 2, poorAccuracy: 2, unverifiable: 4, blockedOutside: 3 });
    // all fixes: 10, 80, 30, 20, 60 → 30
    expect(Number(by.get('TOTAL').medianAccuracyM)).toBe(30);
  });

  it('fence OFF → a visibility capture with geoFenceOk NULL is NOT counted unverifiable', async () => {
    const sql = locationAggregateSql('bajaj', ['r2'], start, end, false);
    const rows = await db.query<any>(sql.text, sql.values as unknown[]);
    expect(rows.find((r) => r.isTotal === 0)).toMatchObject({ unverifiable: 0 });
  });

  it('BLOCKED LIST: one row per attempt, newest first; IST range edges; other tenants + other entity types excluded', async () => {
    const sql = locationBlockedListSql('bajaj', ['r1', 'r2', 'x1'], start, end, 1000);
    const rows = await db.query<any>(sql.text, sql.values as unknown[]);
    expect(rows.map((r) => r.actorId + ':' + r.outletId)).toEqual(['r1:o1', 'r2:o2', 'r1:o1']); // a5, a2, a1
    expect(rows[0]).toMatchObject({ outletCode: 'BJ-001', outletName: 'Shree Stores', flow: 'VISIBILITY' });
    expect(Number(rows[0].distanceM)).toBe(412);
    expect(Number(rows[0].accuracyM)).toBe(18);
    // a2's outlet belongs to deoleo → name/code never leak; a non-numeric distance reads as NULL (no SQL error)
    expect(rows[1]).toMatchObject({ outletCode: null, outletName: null, flow: 'VISIBILITY', distanceM: null, accuracyM: null });
    expect(rows[2]).toMatchObject({ flow: 'KYC', accuracyM: null });
    expect(Number(rows[2].distanceM)).toBe(250);
  });

  it('PARITY: per-rep row count of the blocked list === that rep’s blockedOutside count (any rep-id filter)', async () => {
    for (const ids of [['r1', 'r2', 'x1'], ['r2'], ['r1']]) {
      const a = locationAggregateSql('bajaj', ids, start, end, true);
      const l = locationBlockedListSql('bajaj', ids, start, end, 1000);
      const aggRows = await db.query<any>(a.text, a.values as unknown[]);
      const listRows = await db.query<any>(l.text, l.values as unknown[]);
      for (const r of aggRows.filter((x) => x.isTotal === 0)) {
        expect(listRows.filter((x) => x.actorId === r.userId)).toHaveLength(r.blockedOutside);
      }
      expect(listRows).toHaveLength(aggRows.find((x) => x.isTotal === 1).blockedOutside);
    }
  });

  it('BLOCKED LIST: the limit keeps the NEWEST rows', async () => {
    const sql = locationBlockedListSql('bajaj', ['r1', 'r2'], start, end, 1);
    const rows = await db.query<any>(sql.text, sql.values as unknown[]);
    expect(rows).toHaveLength(1);
    expect(Number(rows[0].distanceM)).toBe(412); // a5 — 23:59 IST 30 Nov
  });
});

describe('ReportsService.locationCompliance + export kind', () => {
  it('/enabled: every existing tenant gets the report (emergency off keeps its history); requireLocation tells the state', async () => {
    const prisma = fakePrisma();
    const svc = new ReportsService(prisma as any, {} as any);
    await expect(svc.locationComplianceEnabled({ clientId: 'bajaj' } as any)).resolves.toEqual({ enabled: true, requireLocation: true });
    await expect(svc.locationComplianceEnabled({ clientId: 'acme' } as any)).resolves.toEqual({ enabled: true, requireLocation: true });
    await expect(svc.locationComplianceEnabled({ clientId: 'deoleo' } as any)).resolves.toEqual({ enabled: true, requireLocation: false });
    await expect(svc.locationComplianceEnabled({ clientId: ' ' } as any)).resolves.toEqual({ enabled: false, requireLocation: false });
    prisma.client.findUnique.mockResolvedValueOnce(null as any);
    await expect(svc.locationComplianceEnabled({ clientId: 'ghost' } as any)).resolves.toEqual({ enabled: false, requireLocation: false });
  });

  it('JSON: one page + totals for the caller tenant', async () => {
    const svc = new ReportsService(fakePrisma() as any, {} as any);
    const res: any = await svc.locationCompliance({ sub: 'u', role: 'CLIENT_ADMIN', clientId: 'bajaj' } as any, { pageSize: 1 } as any);
    expect(res.kind).toBe('json');
    expect(res.data).toMatchObject({ page: 1, pageSize: 1, totalRows: 2, pageCount: 2 });
  });

  function writer() {
    const sheets: Array<{ name: string; headers: readonly string[]; rows: unknown[][] }> = [];
    return {
      sheets,
      addSheet: jest.fn(async (name: string, headers: string[]) => {
        const s = { name, headers, rows: [] as unknown[][] };
        sheets.push(s);
        return { addRow: async (r: unknown[]) => void s.rows.push(r) };
      }),
    };
  }
  const user = { sub: 'admin-1', role: 'CLIENT_ADMIN', clientId: 'bajaj', phone: '', name: 'A' } as any;

  it('Excel: audit row BEFORE bytes; data sheet + TOTAL row; About sheet', async () => {
    const prisma = fakePrisma();
    const out = writer();
    const order: string[] = [];
    prisma.auditLog.create.mockImplementation(async () => void order.push('audit'));
    out.addSheet.mockImplementationOnce(async (name: string, headers: string[]) => {
      order.push('sheet');
      const s = { name, headers, rows: [] as unknown[][] };
      out.sheets.push(s);
      return { addRow: async (r: unknown[]) => void s.rows.push(r) };
    });
    const res = await LOCATION_COMPLIANCE_KIND.run({ prisma, user, now: NOW } as any, params(), out as any);
    expect(order).toEqual(['audit', 'sheet']);
    expect(res.rowCount).toBe(2);
    expect(prisma.auditLog.create.mock.calls[0][0].data).toMatchObject({ action: 'EXPORT', entityType: 'LOCATION_COMPLIANCE_REPORT', entityId: 'bajaj' });
    expect(out.sheets[0].headers).toEqual([...LOCATION_REPORT_HEADERS]);
    expect(out.sheets[0].rows).toHaveLength(3); // 2 reps + TOTAL
    expect(String(out.sheets[0].rows[2][0])).toMatch(/^TOTAL/);
    expect(out.sheets[0].rows[0][11]).toBe(2.1); // 2100 ms → 2.1 s
    expect(out.sheets.map((s) => s.name)).toEqual(['Location', LOCATION_BLOCKED_SHEET, LOCATION_ABOUT_SHEET]);
    expect(out.sheets[2].rows.map((r) => r[0])).toContain('Blocked outside fence');
  });

  it('Excel "Blocked attempts": one row per attempt, newest first, IST time, KYC/Visibility label, NO phone column', async () => {
    const prisma = fakePrisma();
    const out = writer();
    await LOCATION_COMPLIANCE_KIND.run({ prisma, user, now: NOW } as any, params(), out as any);
    const s = out.sheets.find((x) => x.name === LOCATION_BLOCKED_SHEET)!;
    expect(s.headers).toEqual([...LOCATION_BLOCKED_HEADERS]);
    expect(s.headers.join(' ')).not.toMatch(/mobile|phone/i);
    expect(s.rows).toEqual([
      ['2026-11-19 18:35', 'BJ-001', 'Shree Stores', 'Asha ISR', 'SALES ISR', 'Visibility', 0.41, 18], // km
      ['2026-11-10 09:30', 'o9', '', 'Asha ISR', 'SALES ISR', 'KYC', 0.25, ''], // outlet not in tenant → raw id
      ['2026-11-03 00:15', 'BJ-001', 'Shree Stores', 'Asha ISR', 'SALES ISR', 'KYC', '', 30], // IST date rolls over
    ]);
    // parity with the Location sheet: rows per rep === its "Blocked outside fence" cell
    const blockedCol = LOCATION_REPORT_HEADERS.indexOf('Blocked outside fence');
    const asha = out.sheets[0].rows.find((r) => r[0] === 'Asha ISR')!;
    expect(s.rows.filter((r) => r[3] === 'Asha ISR')).toHaveLength(asha[blockedCol] as number);
    // About explains the sheet with the existing `blocked` note wording
    const about = out.sheets.find((x) => x.name === LOCATION_ABOUT_SHEET)!;
    const line = about.rows.find((r) => r[0] === LOCATION_BLOCKED_SHEET)!;
    expect(String(line[1])).toContain('"Require location" is switched on');
  });

  it('Excel "Blocked attempts": an empty period still gets the sheet with ONE "none" row', async () => {
    const fx = fixtures();
    fx.blocked = [];
    fx.agg = [agg('so1', { kycs: 1 }), agg(null, { kycs: 1 })];
    const out = writer();
    await LOCATION_COMPLIANCE_KIND.run({ prisma: fakePrisma(fx), user, now: NOW } as any, params(), out as any);
    const s = out.sheets.find((x) => x.name === LOCATION_BLOCKED_SHEET)!;
    expect(s.rows).toEqual([[LOCATION_BLOCKED_NONE_ROW]]);
  });

  it('Excel "Blocked attempts": a capped list ends with a loud "showing the newest N of M" row', () => {
    const row = {
      at: new Date('2026-11-19T13:05:00.000Z'), outletId: 'o1', outletCode: 'BJ-001', outletName: 'S', repUserId: 'isr1',
      repName: 'Asha', repRole: 'SALES_ISR', flow: 'KYC', distanceM: 300, accuracyM: 10,
    };
    const rows = locationBlockedSheetRows({ rows: [row, row], total: 60_000, capped: true });
    expect(rows).toHaveLength(3);
    expect(String(rows[2][0])).toMatch(/^Showing the newest 2 of 60,000 blocked attempts/);
    expect(locationBlockedSheetRows({ rows: [row], total: 1, capped: false })).toHaveLength(1);
  });

  it('Excel "Blocked attempts": distance is km to 2 decimals (a far-off fix reads sensibly), still a number', () => {
    expect(distanceKmCell(712_616)).toBe(712.62);
    expect(distanceKmCell(1_654_598)).toBe(1654.6);
    expect(distanceKmCell(201)).toBe(0.2);
    expect(distanceKmCell(206)).toBe(0.21);
    expect(distanceKmCell(null)).toBe('');
    expect(distanceKmCell(Number.NaN)).toBe('');
  });

  it('Excel: 0 reps → 404, no audit row', async () => {
    const prisma = fakePrisma();
    await expect(
      LOCATION_COMPLIANCE_KIND.run({ prisma, user, now: NOW } as any, params({ region: 'Nowhere' }), writer() as any),
    ).rejects.toThrow(new NotFoundException(LOCATION_REPORT_NONE_MESSAGE));
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
  });
});
