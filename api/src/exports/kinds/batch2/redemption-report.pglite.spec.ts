/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * REDEMPTION REPORT export on a REAL Postgres (PGlite over the wire protocol) with the REAL PrismaClient — the exact
 * worker path: parseParams(stored raw params, GIFSY_ADMIN assumed into bajaj) → run(ctx, params, real XLSX stream
 * writer). The unit specs mock Prisma, so a query that Postgres / Prisma refuses only shows up here.
 *
 * Regression (staging 2026-12-01): a Downloads-page request with params {} (default range = 1st of the IST month →
 * today) on the 1st of the month matched 0 orders → the kind's 404 "0 redemptions matched these filters." reached the
 * worker as a plain NotFoundException → generic "We couldn't prepare this file" (and, with the job's logs buffered,
 * no trace at all). Orders are seeded relative to now; their IST day is passed explicitly so the test never depends on
 * the wall clock (e.g. a run just after IST midnight).
 */
import { PassThrough } from 'node:stream';
import ExcelJS from 'exceljs';
import { PrismaClient } from '@prisma/client';
import { startPglitePrisma, type PglitePrisma } from '../../../common/testing/pglite-prisma-testkit-spec';
import { createXlsxStreamWriter } from '../../../common/xlsx-stream';
import { GifsyRoleService } from '../../../common/rbac/gifsy-role.service';
import { REDEMPTION_REPORT_KIND, REDEMPTION_REPORT_NONE_MESSAGE } from './redemption-report.kind';
import { istDateKey } from '../../../common/ist-date';
import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Readable } from 'node:stream';
import { PrismaService } from '../../../prisma/prisma.service';
import { StorageService } from '../../../storage/storage.service';
import { ExportsProcessorService } from '../../exports-processor.service';
import { ExportsWorkerModule } from '../../exports-worker.module';
import { actorOf } from '../../exports-actor';

jest.setTimeout(240_000);

let db: PglitePrisma;
let prisma: PrismaClient;
const q = (sql: string, params: unknown[] = []) => db.pool.query(sql, params);

const GIFSY = { sub: 'gadmin', clientId: 'bajaj', role: 'GIFSY_ADMIN', assumed: true } as any;
const NOW = new Date();
const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000);
const ORDER_AT = minutesAgo(60);
/** The orders' IST day as an explicit range (the kind's default would depend on the wall clock). */
const RANGE = { from: istDateKey(ORDER_AT), to: istDateKey(ORDER_AT) };

beforeAll(async () => {
  db = await startPglitePrisma();
  prisma = db.prisma;
  for (const c of ['bajaj', 'gifsy', 'acme']) {
    await q(`INSERT INTO clients (id,"internalName",status,"onboardedAt",branding,features,"approvalHierarchy",notifications,invoicing,wallet,"updatedAt")
             VALUES ($1,$1,'ACTIVE',now(),'{}','{}','{}','{}','{}','{}',now())`, [c]);
  }
  await q(`INSERT INTO client_domains (id,"clientId",domain,"isPrimary","updatedAt") VALUES ('d1','bajaj','bajaj.gifsy.in',true,now())`);
  await q(`INSERT INTO users (id,"clientId",phone,name,role,status,"updatedAt") VALUES ('gadmin','gifsy','9000000001','Admin','GIFSY_ADMIN','ACTIVE',now())`);
  await q(`INSERT INTO users (id,"clientId",phone,name,role,status,"updatedAt") VALUES ('u1','bajaj','9000000002','Ravi','WHOLESALER','ACTIVE',now())`);
  await q(`INSERT INTO outlet_types (id,code,name,"updatedAt") VALUES ('ot1','RETAILER','Retailer',now())`);
  await q(`INSERT INTO channel_partners (id,"clientId","userId","partnerCode","businessName","ownerName",phone,"updatedAt")
           VALUES ('cp1','bajaj','u1','P1','Ravi Stores','Ravi','9000000002',now())`);
  await q(`INSERT INTO outlets (id,"clientId","outletTypeId","outletCode",name,city,state,"partnerId","isPrimary","updatedAt")
           VALUES ('o1','bajaj','ot1','50100001','Ravi Stores','Pune','MH','cp1',true,now())`);
  await q(`INSERT INTO reward_categories (id,"clientId",code,name,"updatedAt") VALUES ('rc1','bajaj','GIFTS','Gifts',now())`);
  await q(`INSERT INTO reward_catalog (id,"clientId","categoryId",code,name,"pointsCost","redemptionMode","updatedAt")
           VALUES ('rw_phys','bajaj','rc1','MIXER','Mixer grinder',1000,'PHYSICAL_GIFT',now()),
                  ('rw_gc','bajaj','rc1','AMZ','Amazon card',500,'GIFT_CARD',now())`);

  const order = (id: string, status: string, rewardId: string, mode: string, extra: Record<string, unknown> = {}) =>
    prisma.redemptionOrder.create({
      data: {
        id, partnerId: 'cp1', rewardId, orderNumber: `RD-${id}`, pointsDeducted: 1000, totalPointsCost: 1000,
        redemptionMode: mode as any, status: status as any, createdAt: ORDER_AT, ...extra,
      } as any,
    });
  await order('ord_del', 'DELIVERED', 'rw_phys', 'PHYSICAL_GIFT', {
    dispatchedAt: minutesAgo(40), deliveredAt: minutesAgo(20), deliveryCity: 'Pune', podUrl: 'https://example.com/pod.pdf',
  });
  await order('ord_dis', 'DISPATCHED', 'rw_phys', 'PHYSICAL_GIFT', { dispatchedAt: minutesAgo(30), trackingNumber: 'TRK1' });
  await order('ord_gc', 'DELIVERED', 'rw_gc', 'GIFT_CARD', { voucherProvider: 'Hubble' });

  const hist = (id: string, orderId: string, from: string | null, to: string, at: Date, metadata?: unknown) =>
    prisma.redemptionStatusHistory.create({
      data: { id, orderId, fromStatus: from as any, toStatus: to as any, changedById: 'gadmin', createdAt: at, ...(metadata ? { metadata: metadata as any } : {}) },
    });
  await hist('h1', 'ord_del', null, 'PENDING', minutesAgo(60));
  await hist('h2', 'ord_del', 'PENDING', 'DISPATCHED', minutesAgo(40));
  await hist('h3', 'ord_del', 'DISPATCHED', 'DELIVERED', minutesAgo(20), {
    effectiveAt: minutesAgo(50).toISOString(), effectiveAtSource: 'fulfilment-sheet',
  });
  await hist('h4', 'ord_dis', 'PENDING', 'DISPATCHED', minutesAgo(30));
  await prisma.redemptionOrderPod.create({
    data: { id: 'pod1', orderId: 'ord_del', clientId: 'bajaj', objectKey: 'pod/bajaj/x.pdf', fileName: 'x.pdf', contentType: 'application/pdf', sizeBytes: 10 },
  });
});
afterAll(async () => db?.close());

/** The worker's ModuleRef, faithfully: GifsyRoleService resolvable; anything else not registered → throws. */
function moduleRef(): any {
  const roles = new GifsyRoleService(prisma as any);
  return {
    get: (cls: unknown) => {
      if (cls === GifsyRoleService) return roles;
      throw new Error(`Nest could not find ${String((cls as { name?: string })?.name)} element`);
    },
  };
}

async function runExport(raw: Record<string, unknown>) {
  const params = REDEMPTION_REPORT_KIND.parseParams(raw, GIFSY);
  const sink = new PassThrough();
  const chunks: Buffer[] = [];
  sink.on('data', (c: Buffer) => chunks.push(c));
  const ended = new Promise((r) => sink.on('end', r));
  const out = createXlsxStreamWriter(sink);
  const res = await REDEMPTION_REPORT_KIND.run(
    { prisma: prisma as any, moduleRef: moduleRef(), clientId: 'bajaj', user: GIFSY, now: NOW, requestId: 'req1' },
    params,
    out,
  );
  await out.finish();
  await ended;
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(Buffer.concat(chunks) as any);
  return { res, wb };
}

describe('redemption-report export — real Postgres, worker path', () => {
  it('builds the workbook (POD links, back-dated history, gift card) for the default params', async () => {
    const prev = process.env.JWT_SECRET;
    process.env.JWT_SECRET = 'test-secret';
    try {
      const { res, wb } = await runExport({ ...RANGE, requestOrigin: 'https://bajaj.gifsy.in' });
      expect(res.rowCount).toBe(3);
      expect(wb.worksheets.map((w) => w.name)).toEqual(['Redemptions', 'Status history', 'Summary', 'About']);
      const sheet = wb.getWorksheet('Redemptions')!;
      const header = (sheet.getRow(1).values as unknown[]).slice(1);
      const col = (h: string) => header.indexOf(h) + 1;
      const rows = [2, 3, 4].map((r) => sheet.getRow(r));
      const del = rows.find((r) => r.getCell(1).value === 'RD-ord_del') ?? rows.find((r) => (r.values as unknown[]).includes('RD-ord_del'))!;
      expect(del.getCell(col('POD')).value).toBe('Yes — 1 file + older link');
      const link = del.getCell(col('POD file 1')).value as any;
      expect(link.text).toBe('Open POD file');
      expect(String(link.hyperlink)).toContain('/api/pod/view?token=');
      const about = wb.getWorksheet('About')!;
      const aboutText = (about.getSheetValues() as unknown[][]).flat().filter((v) => typeof v === 'string').join('\n');
      expect(aboutText).toContain('POD LINKS');
      expect(wb.getWorksheet('Status history')!.rowCount).toBe(1 + 4);
    } finally {
      if (prev === undefined) delete process.env.JWT_SECRET;
      else process.env.JWT_SECRET = prev;
    }
  });
});

describe('redemption-report — through the REAL exports worker (ExportsWorkerModule DI + ExportsProcessorService)', () => {
  it('a queued request (params {} + server origin, GIFSY_ADMIN assumed into bajaj) ends READY with the file uploaded', async () => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
    const uploaded: Buffer[] = [];
    const storage = {
      uploadStream: async (_key: string, source: Readable) => {
        for await (const c of source) uploaded.push(c as Buffer);
        return 'gs://x';
      },
      delete: async () => undefined,
    };
    const errors: string[] = [];
    const errSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation((m: unknown) => void errors.push(String(m)));
    const mod = await Test.createTestingModule({ imports: [ExportsWorkerModule] })
      .overrideProvider(PrismaService)
      .useValue(prisma)
      .overrideProvider(StorageService)
      .useValue(storage)
      .compile();
    await mod.init();
    try {
      const row = await prisma.exportRequest.create({
        data: {
          clientId: 'bajaj',
          requestedById: 'gadmin',
          kind: 'redemption-report',
          params: { ...RANGE, requestOrigin: 'https://uat-bajaj.gifsy.in' },
          actor: actorOf({ ...GIFSY, name: 'Admin' }) as any,
        },
      });
      const proc = mod.get(ExportsProcessorService);
      const claimed = await proc.claimNext();
      expect(claimed?.id).toBe(row.id);
      await proc.processClaimed(claimed!);
      const after = await prisma.exportRequest.findUniqueOrThrow({ where: { id: row.id } });
      expect({ status: after.status, error: after.error, errors }).toEqual({ status: 'READY', error: null, errors: [] });
      expect(after.rowCount).toBe(3);
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(Buffer.concat(uploaded) as any);
      expect(wb.worksheets.map((w) => w.name)).toEqual(['Redemptions', 'Status history', 'Summary', 'About']);
    } finally {
      errSpy.mockRestore();
      await mod.close().catch(() => undefined);
    }
  });
});

describe('redemption-report — a request that matches NOTHING (the staging failure of 2026-12-01)', () => {
  it('params {} for a tenant with no orders in the default range → FAILED with "0 redemptions matched…", not the generic error', async () => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
    const warns: string[] = [];
    const errors: string[] = [];
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation((m: unknown) => void warns.push(String(m)));
    const errSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation((m: unknown) => void errors.push(String(m)));
    const mod = await Test.createTestingModule({ imports: [ExportsWorkerModule] })
      .overrideProvider(PrismaService)
      .useValue(prisma)
      .overrideProvider(StorageService)
      .useValue({ uploadStream: async (_k: string, s: Readable) => { for await (const c of s) void c; return 'gs://x'; }, deleteFile: async () => undefined })
      .compile();
    await mod.init();
    try {
      // acme has no orders at all → the default range (month start → today) matches 0, exactly like bajaj staging on 1 Dec.
      const row = await prisma.exportRequest.create({
        data: {
          clientId: 'acme', requestedById: 'gadmin', kind: 'redemption-report', params: { requestOrigin: 'https://uat-acme.gifsy.in' },
          actor: actorOf({ ...GIFSY, clientId: 'acme', name: 'Admin' }) as any,
        },
      });
      const proc = mod.get(ExportsProcessorService);
      const claimed = await proc.claimNext();
      expect(claimed?.id).toBe(row.id);
      await proc.processClaimed(claimed!);
      const after = await prisma.exportRequest.findUniqueOrThrow({ where: { id: row.id } });
      expect({ status: after.status, error: after.error }).toEqual({ status: 'FAILED', error: REDEMPTION_REPORT_NONE_MESSAGE });
      expect(warns.some((w) => w.includes(`REFUSED: ${REDEMPTION_REPORT_NONE_MESSAGE}`))).toBe(true);
      expect(errors).toEqual([]);
      // 0 rows → no audit row (no personal data left the system).
      expect(await prisma.auditLog.count({ where: { entityType: 'REDEMPTION_REPORT', entityId: 'acme' } })).toBe(0);
    } finally {
      warnSpy.mockRestore();
      errSpy.mockRestore();
      await mod.close().catch(() => undefined);
    }
  });
});
