/**
 * EVERY registered export kind (both batches) through the REAL queued round trip:
 *   ExportsService.request (API: validate + store)  →  Postgres JSON (JSON round trip)  →
 *   ExportsProcessorService.processClaimed (worker: reload + parse + run)  →  READY,
 * plus the Downloads-page summary of the stored row.
 *
 * Regression guard for the "params parsed twice" defect: the API used to store PARSED params and the worker parsed them
 * AGAIN with strict DTOs (unknown fields refused), so delivery-status (`platformWide`), target-vs-sales (`months[]`)
 * and targets-template (`monthsRaw` / array `months`) ALWAYS failed once queued. Params are now stored RAW and parsed
 * exactly once on each side. A NEW kind without cases here fails the coverage test below — add realistic params for
 * it (incl. the screen's default request) when you register it.
 */
import type { ModuleRef } from '@nestjs/core';
import type { ExportRequest } from '@prisma/client';
import type { Readable } from 'node:stream';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';
import type { GifsyRoleService } from '../../common/rbac/gifsy-role.service';
import type { PrismaService } from '../../prisma/prisma.service';
import type { StorageService } from '../../storage/storage.service';
import type { TenantService } from '../../tenant/tenant.service';
import { ExportAccessChecker } from '../export-access';
import type { AnyExportKind } from '../export-kinds';
import { userFromActor } from '../exports-actor';
import { ExportsProcessorService } from '../exports-processor.service';
import type { ExportsRunnerService } from '../exports-runner.service';
import { ExportsService, storedParams } from '../exports.service';
import { EXPORT_KINDS } from './index';

const OWNER_HOME: JwtPayload = { sub: 'u-owner', role: 'GIFSY_ADMIN', clientId: 'gifsy', phone: '', name: 'Owner' }; // un-assumed = all tenants
const OWNER_ASSUMED: JwtPayload = { ...OWNER_HOME, clientId: 'bajaj', assumed: true };
const CLIENT_ADMIN: JwtPayload = { sub: 'u-ca', role: 'CLIENT_ADMIN', clientId: 'bajaj', phone: '', name: 'Admin' };
const MIS: JwtPayload = { sub: 'u-mis', role: 'MIS_USER', clientId: 'bajaj', phone: '', name: 'Mis' };
const USERS = [OWNER_HOME, OWNER_ASSUMED, CLIENT_ADMIN, MIS];

/** Realistic raw params per kind, as the screens / query strings send them (strings), incl. each screen's default. */
const CASES: Record<string, Array<Record<string, unknown>>> = {
  'outlet-master': [{}],
  'visibility-captures': [{}, { windowKey: '2026-11-P1' }, { windowKey: '  ' }, { month: '2026-10' }],
  'visibility-status': [{}, { dateFrom: '2026-10-01', dateTo: '2026-10-31' }, { dateFrom: '2026-01-01' }],
  'kyc-review-dump': [{}],
  'kyc-rejected': [{}],
  'kyc-status': [{}, { dateFrom: '2026-10-01', dateTo: '2026-10-31' }],
  'target-vs-sales': [
    { fromMonth: '2026-01', toMonth: '2026-06' },
    { fromMonth: '2025-11', toMonth: '2026-10' },
    { fromMonth: '2026-10', toMonth: '2026-10' },
    // 2026-11-23 filters (the Overview card's "Download Target vs Sales" sends these).
    { fromMonth: '2026-10', toMonth: '2026-10', format: 'xlsx', program: 'Gold', outletType: 'RETAIL', managerId: 'su-1' },
    { fromMonth: '2026-11', toMonth: '2026-11', format: 'xlsx', program: 'Gold', bucket: 'P20_40' },
    { fromMonth: '2026-01', toMonth: '2026-06', program: '', outletType: '  ', bucket: 'ACHIEVED' },
  ],
  'targets-template': [{ months: '2026-07,2026-08,2026-09,2026-10,2026-11' }, { months: '2026-11' }],
  'achievements-template': [{ month: '2026-10' }],
  'targets-export': [{ month: '2026-10' }],
  'achievements-export': [{ month: '2026-10' }],
  'target-history': [{}, { outletCode: 'R0001' }, { outletCode: 'R0001', month: '2026-12', kpiCode: 'MONTH_TGT' }],
  'tds-payouts': [{}, { period: '2026-10' }, { clientId: 'bajaj', period: '2026-10' }],
  'payments-report': [{}, { status: 'FAILED', from: '2026-10-01', to: '2026-10-31' }, { clientId: 'bajaj' }],
  'delivery-status': [{}, { channel: 'SMS', from: '2026-10-01', to: '2026-11-14' }, { event: 'OTP_LOGIN' }],
  'points-credit-upload': [{ period: '2026-10' }, { period: '2026-10', program: 'Gold', kpiCode: 'TOTAL' }],
  'points-preview-report': [{ period: '2026-10' }],
  'points-payout-report': [{ period: '2026-10', program: 'Silver' }],
  // Client-format payout report (Bajaj — owner 2026-12-02) + the internal working file (never a release).
  'points-payout-tracker': [{ period: '2026-10' }, { period: '2026-11', expectedKey: 'pp_x', acceptVisibilityPendingKey: 'vp_x' }],
  'points-payout-working': [{ period: '2026-10' }, { period: '2026-10', program: 'Silver' }],
  'app-installed-users': [{}, { roleGroup: 'partner' }, { roleGroup: 'sales', since: '2026-11-01' }],
  'usage-report': [
    {},
    { from: '2026-11-01', to: '2026-11-30', format: 'xlsx' },
    { from: '2026-01-01', to: '2026-11-30', role: 'SSS', program: 'Gold', region: 'Maharashtra', sort: 'days', includeInactive: 'true' },
  ],
  'location-compliance': [
    {},
    { from: '2026-11-01', to: '2026-11-30', format: 'xlsx' },
    { from: '2026-01-01', to: '2026-11-30', role: 'SALES_ISR', region: 'Maharashtra', sort: 'name' },
  ],
  'billing-progress-outlets': [
    { bucket: 'BEHIND_PACE' },
    { bucket: 'P0_20', month: '2026-10', program: 'Gold', outletType: 'RETAIL', managerId: 'su-1' },
    { bucket: 'NO_TARGET', month: '2026-11', program: '' },
  ],
  'redemption-report': [
    {},
    { from: '2025-11-01', to: '2025-11-30' },
    { clientId: 'bajaj', from: '2025-01-01', to: '2025-11-30', status: 'DELIVERED', rewardType: 'CASH', zone: 'West', state: 'Maharashtra' },
  ],
  // Fund reconciliation (src/fund) — tenant-only: the un-assumed owner is refused (no client context).
  'fund-reconciliation': [{}, { from: '2026-10-01', to: '2026-10-31' }],
  // Scratch background apply (owner-approved test-only line, 2026-12-03): parseParams round-trip of a ticket's params.
  'scratch-payout-apply': [{ campaignId: 'k1', importId: 'i1', fileSha256: 'a'.repeat(64), ticketId: 't1', campaignCode: 'DIW', fileName: 'result.xlsx' }],
  // Scratch bulk allocation from the pool (background run, 2026-12-08): parseParams round-trip of a ticket's params.
  'scratch-bulk-allocation': [{ campaignId: 'k1', previewId: 'p1', ticketId: 't1', fileSha256: 'a'.repeat(64), campaignCode: 'DIW', fileName: 'alloc.xlsx' }],
  'billing-comparison-slower': [
    {},
    { month: '2026-10', program: 'Gold', outletType: 'RETAIL', managerId: 'su-1' },
    { month: '2026-11', program: '' },
  ],
  // Same-store growth (owner-approved 2026-12-05): the Overview card sends compare + month (or all) + filters.
  'same-store-growth': [
    {},
    { compare: 'QOQ', month: 'all' },
    { compare: 'yoy', month: '2026-10', program: 'Gold', outletType: 'RETAIL', managerId: 'su-1' },
    { compare: 'MOM', month: '2026-11', program: '' },
  ],
};

const REQ = { headers: { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'bajajloyalty.gifsy.in' } };

function harness(def: AnyExportKind) {
  const run = jest.fn(async (_ctx: unknown, _p: unknown, out: { addSheet: (n: string, h: string[]) => Promise<unknown> }) => {
    await out.addSheet('S', ['A']);
    return { rowCount: 0 };
  });
  const kind: AnyExportKind = { ...def, run }; // real parse / isHeavy / describe / fileName; the DB work stubbed
  const registry = new Map([[kind.kind, kind]]);
  const rows: ExportRequest[] = [];
  const prisma = {
    $queryRaw: jest.fn(async () => []),
    $executeRaw: jest.fn(async () => 1),
    $transaction: jest.fn(async (cb: (tx: unknown) => Promise<unknown>) => cb(prisma)),
    exportRequest: {
      findMany: jest.fn(async () => rows),
      create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
        // Postgres JSON columns: exactly what JSON round-trips.
        const now = new Date();
        rows.push({
          id: `r${rows.length}`,
          clientId: data.clientId as string,
          requestedById: data.requestedById as string,
          kind: data.kind as string,
          params: JSON.parse(JSON.stringify(data.params)),
          actor: JSON.parse(JSON.stringify(data.actor)),
          status: 'QUEUED',
          fileName: null,
          storagePath: null,
          sizeBytes: null,
          rowCount: null,
          error: null,
          attempts: 0,
          claimToken: null,
          heartbeatAt: null,
          createdAt: now,
          startedAt: null,
          finishedAt: null,
          expiresAt: null,
          updatedAt: now,
        });
        return { id: rows[rows.length - 1].id };
      }),
      updateMany: jest.fn(async (_a: { data: Record<string, unknown> }) => ({ count: 1 })),
      deleteMany: jest.fn(async () => ({ count: 0 })),
    },
  };
  const storage = {
    uploadStream: jest.fn(async (_k: string, source: Readable) => {
      for await (const _c of source) void _c;
      return 'gs://x';
    }),
    deleteFile: jest.fn(async () => undefined),
  };
  const processor = new ExportsProcessorService(prisma as unknown as PrismaService, storage as unknown as StorageService, {} as ModuleRef, registry);
  const access = new ExportAccessChecker(
    { getPermissions: async () => new Set() } as unknown as GifsyRoleService,
    { isFeatureEnabled: async () => false } as unknown as TenantService,
  );
  const svc = new ExportsService(
    prisma as unknown as PrismaService,
    storage as unknown as StorageService,
    {} as ModuleRef,
    access,
    { isConfigured: () => true, kick: async () => 'job' } as unknown as ExportsRunnerService,
    registry,
    processor,
  );
  return { svc, processor, prisma, rows, run, access, kind };
}

describe('export kinds — queued round trip (store RAW → reload → parse once → run)', () => {
  beforeAll(() => {
    delete process.env.RBAC_ENFORCEMENT;
  });

  it('every registered kind (both batches) has round-trip cases', () => {
    expect([...EXPORT_KINDS.keys()].filter((k) => !CASES[k])).toEqual([]);
  });

  for (const [kindId, cases] of Object.entries(CASES)) {
    for (const raw of cases) {
      it(`${kindId} ${JSON.stringify(raw)} → queued, the worker parses the stored params and the file is READY`, async () => {
        const def = EXPORT_KINDS.get(kindId);
        expect(def).toBeDefined();
        let exercised = 0;
        for (const user of USERS) {
          const h = harness(def!);
          if (!(await h.access.allowed(user, def!.access))) continue;
          // The API-side parse of exactly what gets stored (what isHeavy / validation saw).
          let apiParsed: unknown;
          try {
            apiParsed = def!.parseParams(storedParams(raw, REQ), user);
          } catch {
            continue; // not a valid request for this user (e.g. a tenant-only report for the all-tenant owner)
          }
          exercised++;
          const queued = await h.svc.request(user, kindId, raw, REQ);
          expect(queued.exportRequestId).toBe('r0');
          const stored = h.rows[0];
          expect(stored.params).toEqual(storedParams(raw, REQ)); // RAW + server origin, never the parsed shape

          // Worker: claim → process.
          const claimed = { ...stored, status: 'RUNNING', claimToken: 'tok', attempts: 1 } as ExportRequest;
          await expect(h.processor.processClaimed(claimed)).resolves.toBe('finished');
          const finish = h.prisma.exportRequest.updateMany.mock.calls.at(-1)![0].data;
          expect(finish.status).toBe('READY');
          expect(h.run).toHaveBeenCalledTimes(1);
          expect(h.run.mock.calls[0][1]).toEqual(apiParsed); // the worker's single parse == the API's
          expect((h.run.mock.calls[0][0] as { user: JwtPayload }).user).toMatchObject(
            userFromActor(user.sub, stored.actor) as unknown as Record<string, unknown>,
          );

          // Downloads page: the summary is built from the stored row (never blank for a valid request).
          const list = await h.svc.list(user);
          expect(list.items[0].paramsSummary).toBe(def!.describeParams(apiParsed));
        }
        expect(exercised).toBeGreaterThan(0);
      });
    }
  }
});

// ── onReady (pay a period once — audit H3): the worker calls a kind's READY hook ONLY once the file is stored + READY ──
describe('export kinds — onReady hook', () => {
  const kindWith = (onReady: jest.Mock): AnyExportKind => ({ ...EXPORT_KINDS.get('points-preview-report')!, onReady });

  it('is called once, after READY, with the request id', async () => {
    const onReady = jest.fn(async () => undefined);
    const h = harness(kindWith(onReady));
    await h.svc.request(CLIENT_ADMIN, 'points-preview-report', { period: '2026-10' }, REQ);
    await expect(h.processor.processClaimed({ ...h.rows[0], status: 'RUNNING', claimToken: 'tok', attempts: 1 } as ExportRequest)).resolves.toBe('finished');
    expect(h.prisma.exportRequest.updateMany.mock.calls.at(-1)![0].data.status).toBe('READY');
    expect(onReady).toHaveBeenCalledTimes(1);
    expect((onReady.mock.calls[0] as unknown[])[0]).toMatchObject({ requestId: 'r0', clientId: 'bajaj' });
  });

  it('is NOT called when the build fails or the finish is superseded; a throwing hook never fails the file', async () => {
    const onReady = jest.fn(async () => undefined);
    const failing = harness(kindWith(onReady));
    failing.run.mockRejectedValueOnce(new Error('boom'));
    await failing.svc.request(CLIENT_ADMIN, 'points-preview-report', { period: '2026-10' }, REQ);
    await failing.processor.processClaimed({ ...failing.rows[0], status: 'RUNNING', claimToken: 'tok', attempts: 1 } as ExportRequest);
    expect(onReady).not.toHaveBeenCalled();

    const superseded = harness(kindWith(onReady));
    superseded.prisma.exportRequest.updateMany.mockResolvedValue({ count: 0 }); // another attempt owns the row now
    await superseded.svc.request(CLIENT_ADMIN, 'points-preview-report', { period: '2026-10' }, REQ);
    await expect(
      superseded.processor.processClaimed({ ...superseded.rows[0], status: 'RUNNING', claimToken: 'tok', attempts: 1 } as ExportRequest),
    ).resolves.toBe('superseded');
    expect(onReady).not.toHaveBeenCalled();

    const throwing = harness(kindWith(jest.fn(async () => { throw new Error('hook down'); })));
    await throwing.svc.request(CLIENT_ADMIN, 'points-preview-report', { period: '2026-10' }, REQ);
    await expect(throwing.processor.processClaimed({ ...throwing.rows[0], status: 'RUNNING', claimToken: 'tok', attempts: 1 } as ExportRequest)).resolves.toBe('finished');
  });
});

describe('export kinds — onFailed hook (audit MED-2)', () => {
  const kindWith = (onFailed: jest.Mock): AnyExportKind => ({ ...EXPORT_KINDS.get('points-preview-report')!, onFailed });
  const claimed = (h: ReturnType<typeof harness>, attempts = 1) => ({ ...h.rows[0], status: 'RUNNING', claimToken: 'tok', attempts } as ExportRequest);

  it('called when the build really FAILED (run throws / upload rejects / attempts exhausted), with the request id', async () => {
    const onFailed = jest.fn(async () => undefined);
    const thrown = harness(kindWith(onFailed));
    thrown.run.mockRejectedValueOnce(new Error('boom'));
    await thrown.svc.request(CLIENT_ADMIN, 'points-preview-report', { period: '2026-10' }, REQ);
    await expect(thrown.processor.processClaimed(claimed(thrown))).resolves.toBe('finished');
    expect(onFailed).toHaveBeenCalledTimes(1);
    expect((onFailed.mock.calls[0] as unknown[])[0]).toMatchObject({ requestId: 'r0' });

    onFailed.mockClear();
    const upload = harness(kindWith(onFailed));
    await upload.svc.request(CLIENT_ADMIN, 'points-preview-report', { period: '2026-10' }, REQ);
    const storageFail = { uploadStream: jest.fn(async (_k: string, source: Readable) => { source.resume(); throw new Error('gcs down'); }), deleteFile: jest.fn(async () => undefined) };
    const proc = new ExportsProcessorService(upload.prisma as unknown as PrismaService, storageFail as unknown as StorageService, {} as ModuleRef, new Map([[upload.kind.kind, upload.kind]]));
    await expect(proc.processClaimed(claimed(upload))).resolves.toBe('finished');
    expect(upload.prisma.exportRequest.updateMany.mock.calls.at(-1)![0].data.status).toBe('FAILED');
    expect(onFailed).toHaveBeenCalledTimes(1);

    onFailed.mockClear();
    const exhausted = harness(kindWith(onFailed));
    await exhausted.svc.request(CLIENT_ADMIN, 'points-preview-report', { period: '2026-10' }, REQ);
    await expect(exhausted.processor.processClaimed(claimed(exhausted, 99))).resolves.toBe('finished');
    expect(onFailed).toHaveBeenCalledTimes(1);
  });

  it('NOT called on a stop / requeue (released) nor on a superseded finish', async () => {
    const onFailed = jest.fn(async () => undefined);
    const stopped = harness(kindWith(onFailed));
    await stopped.svc.request(CLIENT_ADMIN, 'points-preview-report', { period: '2026-10' }, REQ);
    const stop = { requested: true, onStop: (cb: () => void) => { cb(); return () => undefined; } };
    await expect(stopped.processor.processClaimed(claimed(stopped), stop as never)).resolves.toBe('released');
    expect(onFailed).not.toHaveBeenCalled();

    const superseded = harness(kindWith(onFailed));
    superseded.run.mockRejectedValueOnce(new Error('boom'));
    superseded.prisma.exportRequest.updateMany.mockResolvedValue({ count: 0 }); // another attempt owns the row
    await superseded.svc.request(CLIENT_ADMIN, 'points-preview-report', { period: '2026-10' }, REQ);
    await expect(superseded.processor.processClaimed(claimed(superseded))).resolves.toBe('superseded');
    expect(onFailed).not.toHaveBeenCalled();
  });
});

describe('export processor — FAILED hook on the other failure paths (audit MED-B)', () => {
  it('params no longer valid → FAILED → the hook runs', async () => {
    const onFailed = jest.fn(async () => undefined);
    const h = harness({ ...EXPORT_KINDS.get('points-preview-report')!, onFailed });
    await h.svc.request(CLIENT_ADMIN, 'points-preview-report', { period: '2026-10' }, REQ);
    const bad = { ...h.rows[0], params: { period: 'not-a-month' }, status: 'RUNNING', claimToken: 'tok', attempts: 1 } as ExportRequest;
    await expect(h.processor.processClaimed(bad)).resolves.toBe('finished');
    expect(onFailed).toHaveBeenCalledTimes(1);
  });

  it('the 24 h queue give-up fails hook kinds ONE BY ONE and runs their hook; other kinds stay one bulk update', async () => {
    const onFailed = jest.fn(async () => undefined);
    const hookKind = { ...EXPORT_KINDS.get('points-preview-report')!, onFailed };
    const plain = EXPORT_KINDS.get('outlet-master')!;
    const old = new Date(Date.now() - 48 * 60 * 60 * 1000);
    const prisma = {
      exportRequest: {
        findMany: jest.fn(async (a: { where: { status?: unknown; kind?: unknown } }) =>
          a.where.status === 'QUEUED' && a.where.kind
            ? [{ id: 'q1', kind: 'points-preview-report', clientId: 'bajaj', requestedById: 'u-ca', actor: { role: 'CLIENT_ADMIN', clientId: 'bajaj' }, params: { period: '2026-10' }, createdAt: old }]
            : [],
        ),
        updateMany: jest.fn(async (a: { where: { id?: string } }) => ({ count: a.where.id ? 1 : 3 })),
        deleteMany: jest.fn(async () => ({ count: 0 })),
      },
    };
    const proc = new ExportsProcessorService(
      prisma as unknown as PrismaService,
      { deleteFile: jest.fn() } as unknown as StorageService,
      {} as ModuleRef,
      new Map([[hookKind.kind, hookKind], [plain.kind, plain]]),
    );
    const res = await proc.sweep({ now: new Date() });
    expect(res.gaveUp).toBe(4); // 1 hook-kind request + 3 others in bulk
    expect(onFailed).toHaveBeenCalledTimes(1);
    expect((onFailed.mock.calls[0] as unknown[])[0]).toMatchObject({ requestId: 'q1', clientId: 'bajaj' });
    const bulk = prisma.exportRequest.updateMany.mock.calls.map((c) => c[0] as { where: Record<string, unknown> }).find((c) => !c.where.id)!;
    expect(bulk.where).toMatchObject({ status: 'QUEUED', kind: { notIn: ['points-preview-report'] } });
  });
});
