/**
 * GET /v1/partner/targets → `figuresUpdatedAt` on a REAL Postgres (PGlite) with the REAL PrismaClient (F27, owner
 * 2027-01-02): the newest write to the caller's tenant's sales figures for the month asked for — never another
 * tenant's, never another month's, null when the month has no records.
 */
import type { PrismaClient } from '@prisma/client';
import { startPglitePrisma, type PglitePrisma } from '../common/testing/pglite-prisma-testkit-spec';
import type { JwtPayload } from '../common/decorators/current-user.decorator';
import { PartnerService } from './partner.service';

jest.setTimeout(240_000);

let db: PglitePrisma;
let prisma: PrismaClient;
let service: PartnerService;

const DAY = 86_400_000;
const now = Date.now();
const monthKey = (back: number) => {
  const d = new Date(now);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - back, 1)).toISOString().slice(0, 7);
};
const MONTH = monthKey(0);
const LAST_MONTH = monthKey(1);
const EMPTY_MONTH = monthKey(2);
const caller: JwtPayload = { sub: 'u-own', role: 'WHOLESALER', clientId: 'bajaj', phone: '', name: '' };

const record = (clientId: string, outletCode: string, month: string, updatedAt: Date) =>
  prisma.outletSalesRecord.create({
    data: { clientId, outletCode, outletName: outletCode, month, kpiValues: { SALES: 5 }, batchId: `b-${clientId}`, updatedAt },
  });

beforeAll(async () => {
  db = await startPglitePrisma();
  prisma = db.prisma;
  service = new PartnerService(prisma as never, {} as never, {} as never, {} as never);
  const q = (sql: string, params: unknown[] = []) => db.pool.query(sql, params);
  for (const c of ['bajaj', 'acme']) {
    await q(`INSERT INTO clients (id,"internalName",status,"onboardedAt",branding,features,"approvalHierarchy",notifications,invoicing,wallet,"updatedAt")
             VALUES ($1,$1,'ACTIVE',now(),'{}','{}','{}','{}','{}','{}',now())`, [c]);
    await prisma.salesUploadBatch.create({ data: { id: `b-${c}`, clientId: c, uploadedById: 'admin', month: MONTH } });
  }
  await q(`INSERT INTO outlet_types (id,code,name,"updatedAt") VALUES ('ot1','RETAIL','Retail',now())`);
  await q(`INSERT INTO users (id,"clientId",phone,name,role,status,"updatedAt") VALUES ('u-own','bajaj','9000000001','x','WHOLESALER','ACTIVE',now())`);
  await q(`INSERT INTO channel_partners (id,"clientId","userId","partnerCode","businessName","ownerName","updatedAt") VALUES ('cp','bajaj','u-own','cp','x','x',now())`);
  await q(`INSERT INTO outlets (id,"clientId","outletTypeId","outletCode",name,city,state,"partnerId","updatedAt") VALUES ('o1','bajaj','ot1','O1','x','Pune','MH','cp',now())`);
});

afterAll(async () => db?.close());

describe('figuresUpdatedAt', () => {
  it('is the tenant’s newest write for the month — another tenant’s and another month’s newer writes are ignored', async () => {
    const newest = new Date(now - 3 * DAY);
    await record('bajaj', 'O1', MONTH, new Date(now - 5 * DAY));
    await record('bajaj', 'O2', MONTH, newest); // the same tenant's other outlet
    await record('bajaj', 'O1', LAST_MONTH, new Date(now - 1 * DAY)); // newer, another month
    await record('acme', 'O1', MONTH, new Date(now)); // newer, another tenant (same outlet code)

    const res = (await service.getTargets(caller, { period: MONTH })) as { figuresUpdatedAt?: Date | null };
    expect(res.figuresUpdatedAt?.toISOString()).toBe(newest.toISOString());
  });

  it('is null for a month with no records', async () => {
    const res = await service.getTargets(caller, { period: EMPTY_MONTH });
    expect(res).toEqual({ period: EMPTY_MONTH, outlets: [], figuresUpdatedAt: null });
  });
});
