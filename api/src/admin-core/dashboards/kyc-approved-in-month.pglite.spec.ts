/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * "Approved in <month>" (admin KYC dashboard) on a REAL Postgres with the REAL PrismaClient: the card figure, its
 * first-time / re-KYC split and the outlet list agree for every filter; IST month edges; tenant isolation; no personal
 * data in the list. All dates are relative to now (the month under test = the previous IST month).
 */
import { PrismaClient } from '@prisma/client';
import { Test } from '@nestjs/testing';
import { startPglitePrisma, type PglitePrisma } from '../../common/testing/pglite-prisma-testkit-spec';
import { PrismaService } from '../../prisma/prisma.service';
import { AdminCoreService } from '../admin-core.service';
import { TenantService } from '../../tenant/tenant.service';
import { TenantSettingsService } from '../../tenant/tenant-settings.service';
import { SalesNotificationsService } from '../../notifications/sales-notifications.service';
import { istMonthBounds, istMonthKey } from '../../common/ist-date';
import { UNKNOWN_LATER_DATE, UNKNOWN_LIVE_BEFORE, UNKNOWN_OTHER_OUTLET } from './kyc-approved-in-month';

jest.setTimeout(240_000);

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const CUR = istMonthKey(new Date());
const MONTH = istMonthKey(new Date(istMonthBounds(CUR).start.getTime() - DAY));
const BEFORE = istMonthKey(new Date(istMonthBounds(MONTH).start.getTime() - DAY));
const { start, endExclusive } = istMonthBounds(MONTH);
const s = (ms: number) => new Date(start.getTime() + ms);
const LONG_AGO = s(-200 * DAY);

let db: PglitePrisma;
let prisma: PrismaClient;
let svc: AdminCoreService;
/** Dates go in as UTC text: `pg` would write a Date in the machine's own time zone into a column that holds UTC. */
const q = (sql: string, params: unknown[] = []) => db.pool.query(sql, params.map((p) => (p instanceof Date ? p.toISOString() : p)));
const user = (clientId: string) => ({ sub: 'a', role: 'CLIENT_ADMIN', clientId, phone: '', name: '' }) as any;

type Sub = { status: string; created: Date; approved?: Date | null; outlet?: string; proposed?: boolean };
let phone = 0;
async function owner(id: string, clientId: string) {
  await q(`INSERT INTO users (id,"clientId",phone,name,role,status,"updatedAt") VALUES ($1,$2,$3,$1,'WHOLESALER','ACTIVE',now())`, [`u-${id}`, clientId, `9${String(++phone).padStart(9, '0')}`]);
  await q(`INSERT INTO channel_partners (id,"clientId","userId","partnerCode","businessName","ownerName","updatedAt") VALUES ($1,$2,$3,$1,$1,$1,now())`, [id, clientId, `u-${id}`]);
}
async function outlet(code: string, clientId: string, partnerId: string, o: { type?: string; program?: string; intent?: string } = {}) {
  await q(
    `INSERT INTO outlets (id,"clientId","outletTypeId","outletCode",name,city,state,"partnerId","programName","kycIntent","updatedAt")
     VALUES ($1,$2,$3,$1,$4,'Pune','MH',$5,$6,$7,now())`,
    [code, clientId, o.type ?? 'ot-r', `Shop ${code}`, partnerId, o.program ?? 'Gold', o.intent ?? null],
  );
}
async function subs(partnerId: string, rows: Sub[]) {
  let n = 0;
  for (const r of rows) {
    await q(
      `INSERT INTO kyc_submissions (id,"userId","partnerId","outletId",status,"submittedAt","createdAt","approvedAt","proposedPartner","updatedAt")
       VALUES ($1,$2,$3,$4,$5,$6,$6,$7,$8,now())`,
      [`k-${partnerId}-${++n}`, `u-${partnerId}`, partnerId, r.outlet ?? null, r.status, r.created, r.approved ?? null, r.proposed ? '{"panNumber":"ABCDE1234F"}' : null],
    );
  }
}
/** An approval creates the owner's wallet when there is none yet (kyc.service applyBridgeOutcome). */
const wallet = (partnerId: string, created: Date) =>
  q(`INSERT INTO wallets (id,"partnerId","createdAt","updatedAt") VALUES ($1,$2,$3,now())`, [`w-${partnerId}`, partnerId, created]);
let hist = 0;
const history = (submissionId: string, from: string, to: string, at: Date) =>
  q(`INSERT INTO kyc_status_history (id,"kycSubmissionId","fromStatus","toStatus","createdAt") VALUES ($1,$2,$3,$4,$5)`, [`h${++hist}`, submissionId, from, to, at]);
/** One owner + one outlet (same code) + its submissions. */
async function shop(code: string, rows: Sub[], o: Parameters<typeof outlet>[3] = {}, clientId = 'bajaj') {
  await owner(code, clientId);
  await outlet(code, clientId, code, o);
  await subs(code, rows);
}

beforeAll(async () => {
  db = await startPglitePrisma();
  prisma = db.prisma;
  for (const c of ['bajaj', 'acme', 'empty']) {
    await q(`INSERT INTO clients (id,"internalName",status,"onboardedAt",branding,features,"approvalHierarchy",notifications,invoicing,wallet,"updatedAt")
             VALUES ($1,$1,'ACTIVE',now(),'{}','{}','{}','{}','{}','{}',now())`, [c]);
  }
  await q(`INSERT INTO outlet_types (id,code,name,"updatedAt") VALUES ('ot-r','RETAIL','Retail',now()),('ot-w','WHOLESALER','Wholesale',now())`);

  // First-time, approved one minute past midnight IST on the 1st (still the previous day in UTC).
  // The approval's own history entry and wallet (a few ms after it) do not make it a re-KYC / "not known".
  await shop('FIRST', [{ status: 'APPROVED', created: s(-2 * DAY), approved: s(MIN) }]);
  await history('k-FIRST-1', 'PENDING_GIFSY', 'APPROVED', s(MIN + 5));
  await wallet('FIRST', s(MIN + 5));
  // One minute before that midnight → the month before; exactly the next month's midnight → the next month.
  await shop('EDGE-BEFORE', [{ status: 'APPROVED', created: s(-2 * DAY), approved: s(-MIN) }]);
  await shop('EDGE-AFTER', [{ status: 'APPROVED', created: s(DAY), approved: endExclusive }]);
  // Re-KYC: the old approval keeps its date; or (imported) has none.
  await shop('REKYC', [{ status: 'RE_KYC_REQUIRED', created: LONG_AGO, approved: LONG_AGO }, { status: 'APPROVED', created: s(DAY), approved: s(3 * DAY), proposed: true }], { type: 'ot-w', program: 'Silver' });
  await shop('IMPORTED', [{ status: 'APPROVED', created: LONG_AGO, approved: null }, { status: 'APPROVED', created: s(DAY), approved: s(4 * DAY), proposed: true }]);
  // Rejected once, filed again (proposedPartner set), never approved before → first-time.
  await shop('REFILED', [{ status: 'REJECTED', created: s(-5 * DAY) }, { status: 'APPROVED', created: s(DAY), approved: s(5 * DAY), proposed: true }], { type: 'ot-w' });
  // Its wallet is newer than the first filing (though older than the second) → says nothing about an earlier life.
  await wallet('REFILED', s(-3 * DAY));
  // Approved in the month, since flagged by the bulk re-KYC upload (only Outlet.reKycFlags) → still counted. Its own
  // history entry sits a few ms BEFORE approvedAt (clock difference) and is still not an earlier approval.
  await shop('FLAGGED', [{ status: 'APPROVED', created: s(DAY), approved: s(9 * DAY) }]);
  await q(`UPDATE outlets SET "reKycFlags"='{"panNumber":true}' WHERE id='FLAGGED'`);
  await history('k-FLAGGED-1', 'PENDING_GIFSY', 'APPROVED', s(9 * DAY - 5));
  // The SAME row approved twice: approved, moved back to DRAFT (PATCH), approved again (approvedAt overwritten).
  await shop('TWICE', [{ status: 'APPROVED', created: LONG_AGO, approved: s(10 * DAY) }]);
  await history('k-TWICE-1', 'PENDING_GIFSY', 'APPROVED', s(-100 * DAY));
  await history('k-TWICE-1', 'DRAFT', 'PENDING_GIFSY', s(9 * DAY));
  await history('k-TWICE-1', 'PENDING_GIFSY', 'APPROVED', s(10 * DAY + 5));
  // Live before its first KYC; a rejected filing and an abandoned draft in between do not hide that.
  await shop('OLD-WALLET', [{ status: 'REJECTED', created: s(-5 * DAY) }, { status: 'DRAFT', created: s(-4 * DAY) }, { status: 'APPROVED', created: s(DAY), approved: s(11 * DAY) }]);
  await wallet('OLD-WALLET', LONG_AGO);
  // Approved in the month, since sent for re-KYC / re-filed and pending → no longer approved, not counted.
  await shop('SENT-BACK', [{ status: 'RE_KYC_REQUIRED', created: s(DAY), approved: s(2 * DAY) }]);
  await shop('PENDING-AGAIN', [{ status: 'APPROVED', created: s(DAY), approved: s(2 * DAY) }, { status: 'PENDING_GIFSY', created: s(6 * DAY) }]);
  // Not addressable.
  await shop('PARKED', [{ status: 'APPROVED', created: s(DAY), approved: s(2 * DAY) }], { intent: 'PARKED' });
  // One owner, two outlets: the month's approval was filed for the second one.
  await owner('TWO', 'bajaj');
  await outlet('TWO-A', 'bajaj', 'TWO');
  await outlet('TWO-B', 'bajaj', 'TWO');
  await subs('TWO', [{ status: 'APPROVED', created: LONG_AGO, approved: LONG_AGO, outlet: 'TWO-A' }, { status: 'APPROVED', created: s(DAY), approved: s(6 * DAY), outlet: 'TWO-B' }]);
  await wallet('TWO', LONG_AGO); // created by TWO-A's approval
  // Live before its only KYC (wallet already there), nothing on record about an approval.
  await shop('LIVE-BEFORE', [{ status: 'APPROVED', created: s(DAY), approved: s(7 * DAY) }]);
  await wallet('LIVE-BEFORE', LONG_AGO);
  // An older KYC with a LATER approval date (bad imported data).
  await shop('ODD-DATES', [{ status: 'APPROVED', created: LONG_AGO, approved: s(20 * DAY) }, { status: 'APPROVED', created: s(DAY), approved: s(8 * DAY) }]);
  // Another client, same month.
  await shop('ACME-1', [{ status: 'APPROVED', created: s(DAY), approved: s(2 * DAY) }], {}, 'acme');

  const mod = await Test.createTestingModule({
    providers: [
      AdminCoreService,
      { provide: PrismaService, useValue: prisma },
      { provide: TenantService, useValue: { resolveClient: async (slug: string) => ({ slug }) } },
      { provide: TenantSettingsService, useValue: {} },
      { provide: SalesNotificationsService, useValue: {} },
    ],
  }).compile();
  svc = mod.get(AdminCoreService);
});

afterAll(async () => db?.close());

const EXPECTED: Record<string, [string, string | null]> = {
  'OLD-WALLET': ['UNKNOWN', UNKNOWN_LIVE_BEFORE],
  TWICE: ['RE_KYC', null],
  FLAGGED: ['FIRST_TIME', null],
  'ODD-DATES': ['UNKNOWN', UNKNOWN_LATER_DATE],
  'LIVE-BEFORE': ['UNKNOWN', UNKNOWN_LIVE_BEFORE],
  'TWO-A': ['UNKNOWN', UNKNOWN_OTHER_OUTLET],
  'TWO-B': ['FIRST_TIME', null],
  REFILED: ['FIRST_TIME', null],
  IMPORTED: ['RE_KYC', null],
  REKYC: ['RE_KYC', null],
  FIRST: ['FIRST_TIME', null],
};

it('the list = the month’s outlets, newest first, each first-time / re-KYC / unknown', async () => {
  const list = await svc.kycApprovedOutlets(user('bajaj'), { month: MONTH });
  expect(list.rows.map((r) => [r.outletCode, [r.kind, r.note]])).toEqual(Object.entries(EXPECTED));
  expect(list).toMatchObject({ month: MONTH, total: 11, split: { firstTime: 4, reKyc: 3, unknown: 4 } });
  expect(list.rows[10]).toEqual({
    outletCode: 'FIRST', outletName: 'Shop FIRST', outletType: 'RETAIL', kind: 'FIRST_TIME', note: null, approvedAt: s(MIN).toISOString(),
  });
});

it.each([
  ['no filter', undefined, undefined, 11],
  ['program', 'Gold', undefined, 10],
  ['outlet type', undefined, 'WHOLESALER', 2],
  ['program + outlet type', 'Silver', 'WHOLESALER', 1],
  ['nothing matches', 'Silver', 'RETAIL', 0],
])('card = split total = list length with the same filters: %s', async (_n, programName, outletType, n) => {
  const dash = await svc.kycDashboard(user('bajaj'), programName, MONTH, outletType);
  const list = await svc.kycApprovedOutlets(user('bajaj'), { month: MONTH, programName, outletType });
  expect(dash.approvedInMonth).toBe(n);
  expect(list.total).toBe(n);
  expect(list.rows).toHaveLength(n);
  expect(dash.approvedInMonthSplit).toEqual(list.split);
  expect(list.split.firstTime + list.split.reKyc + list.split.unknown).toBe(n);
  expect(dash.sla.sampleSize).toBe(n); // the SLA box samples the same approvals
});

it('IST month edges: 00:01 on the 1st is this month, 23:59 the day before is the previous one; next midnight is the next', async () => {
  const codes = async (month: string) => (await svc.kycApprovedOutlets(user('bajaj'), { month })).rows.map((r) => r.outletCode);
  expect(s(MIN).toISOString().slice(0, 7)).toBe(BEFORE); // in UTC it is still the previous month
  expect(await codes(MONTH)).toContain('FIRST');
  expect(await codes(BEFORE)).toEqual(['EDGE-BEFORE']);
  expect(await codes(CUR)).toEqual(['EDGE-AFTER']);
});

it('changing the month changes the approvals, not the "today" figures; All time has no figure and no list', async () => {
  const [a, b, all] = [await svc.kycDashboard(user('bajaj'), undefined, MONTH), await svc.kycDashboard(user('bajaj'), undefined, BEFORE), await svc.kycDashboard(user('bajaj'), undefined, 'all')];
  expect([a.approvedInMonth, b.approvedInMonth, all.approvedInMonth]).toEqual([11, 1, null]);
  expect(all.approvedInMonthSplit).toBeNull();
  expect(b.headline).toEqual(a.headline);
  expect(b.universe).toEqual(a.universe);
  expect(a.headline.inPipeline).toBe(a.headline.awaitingGifsy + a.headline.pendingField);
  await expect(svc.kycApprovedOutlets(user('bajaj'), { month: 'all' })).rejects.toThrow(/Pick one month/);
});

it('a client sees only its own approvals', async () => {
  const acme = await svc.kycApprovedOutlets(user('acme'), { month: MONTH });
  expect(acme.rows.map((r) => r.outletCode)).toEqual(['ACME-1']);
  expect((await svc.kycDashboard(user('acme'), undefined, MONTH)).approvedInMonth).toBe(1);
  // A clientId in the query is ignored.
  expect((await svc.kycApprovedOutlets(user('acme'), { month: MONTH, clientId: 'bajaj' })).total).toBe(1);
  expect(await svc.kycApprovedOutlets(user('empty'), { month: MONTH })).toMatchObject({ total: 0, rows: [], split: { firstTime: 0, reKyc: 0, unknown: 0 } });
});

it('pages add up to the whole list; a page past the end shows the last one; bad values → 400', async () => {
  const page = (p: number) => svc.kycApprovedOutlets(user('bajaj'), { month: MONTH, page: String(p), pageSize: '3' });
  const pages = [await page(1), await page(2), await page(3), await page(4)];
  expect(pages.map((p) => p.rows.length)).toEqual([3, 3, 3, 2]);
  expect(pages.flatMap((p) => p.rows.map((r) => r.outletCode))).toEqual(Object.keys(EXPECTED));
  expect((await page(99)).page).toBe(4);
  await expect(svc.kycApprovedOutlets(user('bajaj'), { month: MONTH, page: '0' })).rejects.toThrow(/page/);
});
