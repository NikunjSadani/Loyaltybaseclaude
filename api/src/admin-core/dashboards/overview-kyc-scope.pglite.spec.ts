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
import { Prisma, PrismaClient } from '@prisma/client';
import { Test } from '@nestjs/testing';
import { startPglitePrisma, type PglitePrisma } from '../../common/testing/pglite-prisma-testkit-spec';
import { PrismaService } from '../../prisma/prisma.service';
import { AdminCoreService } from '../admin-core.service';
import { TenantService } from '../../tenant/tenant.service';
import { TenantSettingsService } from '../../tenant/tenant-settings.service';
import { SalesNotificationsService } from '../../notifications/sales-notifications.service';
import { approvedPartnerIdsSql, loadApprovedOutletCodes, loadApprovedOutletIds, localeIdOrderSql } from './overview-kyc-scope';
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

/**
 * Identical createdAt AND updatedAt → the id decides (ids are `<partnerId><suffix>`; the shared lowercase prefix leaves
 * the suffix to decide) (resolver: b.id.localeCompare(a.id), ICU: case-insensitive first,
 * then lowercase before uppercase). A byte-wise ("C") order would pick the OTHER row in each pair.
 *   case1: 'kA' (APPROVED) vs 'ka' (PENDING)  — localeCompare: ka < kA → latest = kA → approved   (C: ka latest)
 *   case2: 'Kb' (APPROVED) vs 'ka' (PENDING)  — localeCompare: ka < Kb → latest = Kb → approved   (C: ka latest)
 *   case3: 'k_1' (APPROVED) vs 'k1' (PENDING) — localeCompare: k_1 < k1 → latest = k1 → NOT approved (C: k_1 latest)
 */
const TIES: Record<string, Array<[string, string]>> = {
  case1: [['kA', 'APPROVED'], ['ka', 'PENDING_GIFSY']],
  case2: [['Kb', 'APPROVED'], ['ka', 'PENDING_GIFSY']],
  case3: [['k_1', 'APPROVED'], ['k1', 'PENDING_GIFSY']],
};

beforeAll(async () => {
  db = await startPglitePrisma();
  prisma = db.prisma;
  for (const c of [T, 'acme', 'tie2']) {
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
  for (const [pid, subs] of Object.entries(TIES)) {
    n++;
    await q(`INSERT INTO users (id,"clientId",phone,name,role,status,"updatedAt") VALUES ($1,'tie2',$2,$1,'WHOLESALER','ACTIVE',now())`, [`u-${pid}`, `91000000${String(n).padStart(2, '0')}`]);
    await q(`INSERT INTO channel_partners (id,"clientId","userId","partnerCode","businessName","ownerName","updatedAt") VALUES ($1,'tie2',$2,$1,$1,$1,now())`, [pid, `u-${pid}`]);
    await q(`INSERT INTO outlets (id,"clientId","outletTypeId","outletCode",name,city,state,"partnerId","updatedAt") VALUES ($1,'tie2','ot1',$1,$1,'Pune','MH',$2,now())`, [`o-${pid}`, pid]);
    for (const [kid, status] of subs) {
      await q(`INSERT INTO kyc_submissions (id,"userId","partnerId",status,"createdAt","updatedAt") VALUES ($1,$2,$3,$4,$5,$5)`, [`${pid}${kid}`, `u-${pid}`, pid, status, at(7)]);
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

describe('id tie-break parity with the JS resolver (identical createdAt + updatedAt, mixed-case ids)', () => {
  it('the SQL picks the same latest submission as resolveEffectiveKycStatus', async () => {
    const sqlIds = (await prisma.$queryRaw<Array<{ id: string }>>`${approvedPartnerIdsSql('tie2')}`).map((r) => r.id).sort();
    const outlets = await prisma.outlet.findMany({
      where: { clientId: 'tie2' },
      select: { outletCode: true, partnerId: true, partner: { select: { clientId: true, isActive: true, deletedAt: true } } },
    });
    const js = [...(await loadApprovedOutletCodes(prisma as unknown as PrismaService, 'tie2', outlets))].map((c) => c.slice(2)).sort();
    expect(js).toEqual(['case1', 'case2']);
    expect(sqlIds).toEqual(js);
  });

  it('localeIdOrderSql sorts exactly like localeCompare over random [A-Za-z0-9_-] ids (incl. case-only differences)', async () => {
    const chars = 'aAbBkKzZ09_-';
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
    const ids = new Set<string>(['ka', 'kA', 'Ka', 'KA', 'k_1', 'k-1', 'k1', 'K1', 'a', 'A', 'ab', 'aB', 'Ab']);
    while (ids.size < 400) {
      let s = '';
      const len = 1 + Math.floor(rnd() * 5);
      for (let i = 0; i < len; i++) s += chars[Math.floor(rnd() * chars.length)];
      ids.add(s);
    }
    await q('CREATE TEMP TABLE ord_ids (id text)');
    for (const id of ids) await q('INSERT INTO ord_ids VALUES ($1)', [id]);
    const rows = await prisma.$queryRaw<Array<{ id: string }>>`SELECT id FROM ord_ids ORDER BY ${localeIdOrderSql(Prisma.sql`id`, 'ASC')}`;
    expect(rows.map((r) => r.id)).toEqual([...ids].sort((a, b) => a.localeCompare(b)));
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
