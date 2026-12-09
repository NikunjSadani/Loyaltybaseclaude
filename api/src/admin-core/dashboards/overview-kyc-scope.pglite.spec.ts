/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Overview approved-KYC scope on a REAL Postgres (PGlite) with the REAL PrismaClient (owner 2026-12-09):
 *   - `approvedPartnerIdsSql` (the /kpis SQL subquery) selects EXACTLY the partners the canonical JS gate
 *     (`isPartnerPayable(resolveEffectiveKycStatus(...))` via `loadApprovedOutletCodes`) approves — re-KYC, inactive,
 *     removed, never-submitted, another client's partner, a createdAt tie broken by updatedAt;
 *   - `/kpis` (AdminCoreService.dashboardKpis) runs its raw SQL on Postgres and counts approved owners / outlets only,
 *     with the program filter and the dashboard month; Pending KYC stays unscoped.
 * The unit specs mock Prisma, so SQL Postgres refuses only shows up here.
 */
import { PrismaClient } from '@prisma/client';
import { Test } from '@nestjs/testing';
import { startPglitePrisma, type PglitePrisma } from '../../common/testing/pglite-prisma-testkit-spec';
import { PrismaService } from '../../prisma/prisma.service';
import { AdminCoreService } from '../admin-core.service';
import { TenantService } from '../../tenant/tenant.service';
import { TenantSettingsService } from '../../tenant/tenant-settings.service';
import { SalesNotificationsService } from '../../notifications/sales-notifications.service';
import { approvedPartnerIdsSql, loadApprovedOutletCodes, loadApprovedOutletIds } from './overview-kyc-scope';
import { parseDashboardMonth } from './dashboard-month';

jest.setTimeout(240_000);

let db: PglitePrisma;
let prisma: PrismaClient;
const q = (sql: string, params: unknown[] = []) => db.pool.query(sql, params);
const T = 'bajaj';
const T0 = new Date('2026-01-01T00:00:00Z');
const at = (min: number) => new Date(T0.getTime() + min * 60_000);

/** id → [clientId, isActive, deleted, submissions [status, createdAtMin, updatedAtMin][]]. */
const PARTNERS: Record<string, [string, boolean, boolean, Array<[string, number, number]>]> = {
  ok: [T, true, false, [['APPROVED', 1, 1]]],
  ok2: [T, true, false, [['REJECTED', 1, 1], ['APPROVED', 5, 5]]], // re-approved after a rejection
  rekyc: [T, true, false, [['APPROVED', 1, 1], ['RE_KYC_REQUIRED', 9, 9]]], // latest is re-KYC → NOT approved
  tie: [T, true, false, [['PENDING_GIFSY', 3, 3], ['APPROVED', 3, 4]]], // createdAt tie → updatedAt decides → approved
  inactive: [T, false, false, [['APPROVED', 1, 1]]],
  removed: [T, true, true, [['APPROVED', 1, 1]]],
  none: [T, true, false, []],
  pend: [T, true, false, [['PENDING_ASM_APPROVAL', 1, 1]]],
  other: ['acme', true, false, [['APPROVED', 1, 1]]],
};

beforeAll(async () => {
  db = await startPglitePrisma();
  prisma = db.prisma;
  for (const c of [T, 'acme']) {
    await q(`INSERT INTO clients (id,"internalName",status,"onboardedAt",branding,features,"approvalHierarchy",notifications,invoicing,wallet,"updatedAt")
             VALUES ($1,$1,'ACTIVE',now(),'{}','{}','{}','{}','{}','{}',now())`, [c]);
  }
  await q(`INSERT INTO outlet_types (id,code,name,"updatedAt") VALUES ('ot1','RETAIL','Retail',now())`);
  let n = 0;
  for (const [id, [clientId, isActive, removed, subs]] of Object.entries(PARTNERS)) {
    n++;
    await q(`INSERT INTO users (id,"clientId",phone,name,role,status,"updatedAt") VALUES ($1,$2,$3,$1,'WHOLESALER','ACTIVE',now())`, [`u-${id}`, clientId, `90000000${String(n).padStart(2, '0')}`]);
    await q(
      `INSERT INTO channel_partners (id,"clientId","userId","partnerCode","businessName","ownerName","isActive","deletedAt","updatedAt")
       VALUES ($1,$2,$3,$1,$1,$1,$4,$5,now())`,
      [id, clientId, `u-${id}`, isActive, removed ? new Date() : null],
    );
    // One LIVE outlet per partner, in program Gold (ok also owns a PARKED one — never counted).
    await q(`INSERT INTO outlets (id,"clientId","outletTypeId","outletCode",name,city,state,"partnerId","programName","updatedAt")
             VALUES ($1,$2,'ot1',$1,$1,'Pune','MH',$3,'Gold',now())`, [`o-${id}`, clientId, id]);
    let k = 0;
    for (const [status, c, u] of subs) {
      k++;
      await q(`INSERT INTO kyc_submissions (id,"userId","partnerId",status,"createdAt","updatedAt") VALUES ($1,$2,$3,$4,$5,$6)`, [
        `k-${id}-${k}`, `u-${id}`, id, status, at(c), at(u),
      ]);
    }
  }
  await q(`INSERT INTO outlets (id,"clientId","outletTypeId","outletCode",name,city,state,"partnerId","programName","kycIntent","updatedAt")
           VALUES ('o-ok-parked','bajaj','ot1','o-ok-parked','x','Pune','MH','ok','Gold','PARKED',now())`);
  // A live outlet with no owner (no KYC) in program Silver.
  await q(`INSERT INTO outlets (id,"clientId","outletTypeId","outletCode",name,city,state,"programName","updatedAt")
           VALUES ('o-noown','bajaj','ot1','o-noown','x','Pune','MH','Silver',now())`);
  // Wallets: liability = positive balances; owed = negative balances.
  for (const [pid, pts] of [['ok', 100], ['ok2', -30], ['rekyc', 500], ['none', 900], ['inactive', -50]] as const) {
    await q(`INSERT INTO wallets (id,"partnerId","redeemablePoints","updatedAt") VALUES ($1,$2,$3,now())`, [`w-${pid}`, pid, pts]);
  }
  const now = new Date();
  for (const [id, pid, status, paise, created] of [
    ['p1', 'ok', 'SUCCESS', 1000, now],
    ['p2', 'rekyc', 'SUCCESS', 5000, now],
    ['p3', 'ok', 'PENDING', 200, new Date('2024-01-15T00:00:00Z')], // an old month, still in today's queue
    ['p4', 'none', 'PENDING', 700, now],
    ['p5', 'tie', 'FAILED', 300, now],
  ] as const) {
    await q(
      `INSERT INTO payout_transactions (id,"partnerId","payoutMode",status,"amountPaise","netAmountPaise","createdAt","updatedAt")
       VALUES ($1,$2,'UPI',$3,$4,$4,$5,now())`,
      [id, pid, status, paise, created],
    );
  }
  // Visibility (AMOUNT_UPLOAD count): SUBMITTED captures of ok (counted) and pend (not approved → not counted).
  for (const pid of ['ok', 'pend']) {
    await q(
      `INSERT INTO visibility_captures (id,"clientId","outletId","outletCode","outletName","windowKey","formVersion","updatedAt")
       VALUES ($1,'bajaj',$2,$2,$2,'2026-11-P1',1,now())`,
      [`vc-${pid}`, `o-${pid}`],
    );
  }
});

afterAll(async () => db?.close());

describe('approvedPartnerIdsSql ⇔ the canonical JS gate (same data, real Postgres)', () => {
  it('selects exactly the partners loadOutletPayability approves', async () => {
    const sqlIds = (await prisma.$queryRaw<Array<{ id: string }>>`${approvedPartnerIdsSql(T)}`).map((r) => r.id).sort();
    expect(sqlIds).toEqual(['ok', 'ok2', 'tie']);
    const outlets = await prisma.outlet.findMany({
      where: { clientId: T, partnerId: { not: null }, kycIntent: null },
      select: { outletCode: true, partnerId: true, partner: { select: { clientId: true, isActive: true, deletedAt: true } } },
    });
    const js = [...(await loadApprovedOutletCodes(prisma as unknown as PrismaService, T, outlets))].map((c) => c.slice(2)).sort();
    expect(js).toEqual(sqlIds);
    const ids = await loadApprovedOutletIds(prisma as unknown as PrismaService, T);
    expect([...ids].sort()).toEqual(['o-ok', 'o-ok-parked', 'o-ok2', 'o-tie']);
  });
});

describe('/kpis on Postgres — approved owners / outlets only', () => {
  async function svc() {
    const mod = await Test.createTestingModule({
      providers: [
        AdminCoreService,
        { provide: PrismaService, useValue: prisma },
        { provide: TenantService, useValue: { resolveVisibilityCaptureMode: async () => 'AMOUNT_UPLOAD' } },
        { provide: TenantSettingsService, useValue: { getVisibilityEnabledUncached: async () => true } },
        { provide: SalesNotificationsService, useValue: {} },
      ],
    }).compile();
    return mod.get(AdminCoreService);
  }
  const user = { sub: 'a', role: 'CLIENT_ADMIN', clientId: T, phone: '', name: '' } as any;

  it('all programs, All time', async () => {
    const res = await (await svc()).dashboardKpis(user, undefined, parseDashboardMonth('all'));
    expect(res.activePartners).toBe(3); // ok, ok2, tie
    expect(res.totalRedeemablePoints).toBe(100); // rekyc 500 / none 900 are not approved
    expect(res.totalOwedPoints).toBe(30); // ok2 −30 (inactive −50 is not approved)
    expect(res.owedWallets).toBe(1);
    expect(res.payoutSummary).toEqual({ SUCCESS: { count: 1, amountPaise: 1000 }, PENDING: { count: 1, amountPaise: 200 }, FAILED: { count: 1, amountPaise: 300 } });
    expect(res.pendingPayouts).toEqual({ count: 1, amountPaise: 200 }); // none's 700 is not approved
    expect(res.pendingVisibility).toBe(1); // ok's capture only
    // Live bajaj outlets: 8 partner outlets + o-noown = 9; approved: o-ok, o-ok2, o-tie → 6 not counted.
    expect(res.kycNotApprovedOutlets).toBe(6);
    expect(res.pendingKyc).toBe(2); // tie's PENDING_GIFSY + pend's PENDING_ASM_APPROVAL — NOT approved-scoped
    expect(res.kycScope).toBe('APPROVED');
  });

  it('the dashboard month narrows the payout summary only; the pending queue stays today', async () => {
    const res = await (await svc()).dashboardKpis(user, undefined, parseDashboardMonth(undefined));
    expect(res.payoutSummary).toEqual({ SUCCESS: { count: 1, amountPaise: 1000 }, FAILED: { count: 1, amountPaise: 300 } });
    expect(res.pendingPayouts).toEqual({ count: 1, amountPaise: 200 });
  });

  it('a program narrows every scoped figure (partners via a LIVE outlet in it)', async () => {
    const silver = await (await svc()).dashboardKpis(user, 'Silver', parseDashboardMonth('all'));
    expect(silver).toMatchObject({ activePartners: 0, totalRedeemablePoints: 0, pendingVisibility: 0, kycNotApprovedOutlets: 1 });
    const gold = await (await svc()).dashboardKpis(user, 'Gold', parseDashboardMonth('all'));
    expect(gold).toMatchObject({ activePartners: 3, totalRedeemablePoints: 100, pendingVisibility: 1, kycNotApprovedOutlets: 5 });
  });
});
