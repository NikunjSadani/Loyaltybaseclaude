/**
 * Login history (owner 2026-12-09) — role gate (HO + assumed Gifsy only), tenant scoping (every read carries the JWT
 * clientId; activity read by userId IN the tenant's users), IST month bucketing, never-signed-in, inactive / removed
 * users included and marked, vacant positions, filters / sort / paging, Excel export (audited).
 * Run: npx jest src/scratch/logins --maxWorkers=2
 */
import { ForbiddenException } from '@nestjs/common';
import * as XLSX from 'xlsx';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';
import { ScratchFeatureGuard } from '../scratch-feature.guard';
import { ScratchLoginHistoryController } from './login-history.controller';
import { ScratchLoginHistoryService } from './login-history.service';
import {
  buildRows,
  istMonthsBack,
  LOGIN_HISTORY_ROLE_MESSAGE,
  notActiveCutoffKey,
  resolveFormerRungs,
  roleOptions,
  sortRows,
  tallyAggregates,
  windowStartOf,
  type UserIn,
} from './login-history.rules';

/* eslint-disable @typescript-eslint/no-explicit-any */

const A = 'tenantA';
const B = 'tenantB';
const jwt = (role: string, extra: Partial<JwtPayload> = {}): JwtPayload => ({ sub: `actor-${role}`, role, clientId: A, phone: '', name: role, ...extra }) as JwtPayload;

/** IST day (YYYY-MM-DD) → the stored activityDate (UTC midnight of that IST day, like Prisma @db.Date). */
const day = (d: string) => new Date(`${d}T00:00:00.000Z`);
const daysAgo = (now: Date, n: number) => {
  const shifted = new Date(now.getTime() + 330 * 60_000 - n * 86_400_000);
  return day(shifted.toISOString().slice(0, 10));
};

type U = UserIn & { clientId: string };
const user = (id: string, over: Partial<U> = {}): U => ({
  id,
  clientId: A,
  name: id,
  phone: '9876500000',
  role: 'SALES_ISR',
  status: 'ACTIVE',
  deletedAt: null,
  lastLoginAt: null,
  loginCount: 0,
  salesUser: { employeeCode: `E-${id}`, deletedAt: null, hierarchyLevel: { code: 'ISR', level: 1, clientId: A } },
  ...over,
});

interface Position { clientId: string; employeeCode: string; hierarchyLevel: { code: string; level: number; clientId: string } }

/**
 * In-memory prisma. `$queryRaw` emulates the aggregate SQL from its bound values — [cutoffKey, ...userIds, sinceKey]
 * — with the same semantics (IST month = the stored day's YYYY-MM; recent = day ≥ cutoff), so the service is tested
 * end to end; the SQL text itself is asserted separately.
 */
function fakePrisma(users: U[], activity: { userId: string; activityDate: Date }[], extra: { levels?: { clientId: string; code: string; level: number; name?: string }[]; positions?: Position[] } = {}) {
  const p: any = {
    user: {
      findMany: jest.fn(async ({ where }: any) => users.filter((u) => u.clientId === where.clientId && where.role.in.includes(u.role)).map((u) => ({ ...u }))),
    },
    userActivityDay: { findMany: jest.fn(async () => { throw new Error('raw day rows must not be read'); }) },
    salesHierarchyLevel: {
      findMany: jest.fn(async ({ where }: any) => (extra.levels ?? []).filter((l) => l.clientId === where.clientId)),
      findFirst: jest.fn(async ({ where }: any) => (extra.levels ?? []).find((l) => l.clientId === where.clientId && l.code === where.code) ?? null),
    },
    salesUser: {
      findMany: jest.fn(async ({ where }: any) => (extra.positions ?? []).filter((x) => x.clientId === where.clientId && where.employeeCode.in.includes(x.employeeCode))),
    },
    $queryRaw: jest.fn(async (q: any) => {
      const vals: any[] = q.values;
      const [cutoff, since, ids] = [vals[0] as string, vals[vals.length - 1] as string, vals.slice(1, -1) as string[]];
      const agg = new Map<string, { userId: string; ym: string; days: number; recent: number }>();
      for (const a of activity) {
        const d = a.activityDate.toISOString().slice(0, 10);
        if (!ids.includes(a.userId) || d < since) continue;
        const k = `${a.userId}|${d.slice(0, 7)}`;
        const r = agg.get(k) ?? { userId: a.userId, ym: d.slice(0, 7), days: 0, recent: 0 };
        r.days += 1;
        if (d >= cutoff) r.recent += 1;
        agg.set(k, r);
      }
      return [...agg.values()];
    }),
    auditLog: { create: jest.fn(async () => ({ id: 'a1' })) },
  };
  return p;
}

describe('IST month window + bucketing (rules)', () => {
  it('6 months newest first; IST month boundary (00:30 IST on 1 Dec is December, though UTC is still 30 Nov)', () => {
    const now = new Date('2026-11-30T19:00:00.000Z'); // 1 Dec 2026, 00:30 IST
    const m = istMonthsBack(now);
    expect(m.map((x) => x.ym)).toEqual(['2026-12', '2026-11', '2026-10', '2026-09', '2026-08', '2026-07']);
    expect(m[0].label).toBe('Dec 2026');
    expect(windowStartOf(m).toISOString()).toBe('2026-07-01T00:00:00.000Z');
    expect(istMonthsBack(new Date('2026-02-10T06:00:00Z')).map((x) => x.ym)).toEqual(['2026-02', '2026-01', '2025-12', '2025-11', '2025-10', '2025-09']);
  });

  it('the 30-day cutoff counts today as day 1; SQL aggregates fold into per-user tallies (bigint-safe)', () => {
    expect(notActiveCutoffKey(new Date('2026-12-09T06:00:00.000Z'))).toBe('2026-11-10');
    const t = tallyAggregates([
      { userId: 'u1', ym: '2026-12', days: 2, recent: 2 },
      { userId: 'u1', ym: '2026-11', days: BigInt(3), recent: BigInt(2) },
    ]);
    expect(Object.fromEntries(t.get('u1')!.byMonth)).toEqual({ '2026-12': 2, '2026-11': 3 });
    expect(t.get('u1')!.recent).toBe(4);
  });

  it('counting runs in SQL: GROUP BY user + IST month (to_char of the DATE) with a FILTER count; all values bound', async () => {
    const now = new Date('2026-12-09T06:00:00.000Z');
    jest.useFakeTimers({ now });
    try {
      const p = fakePrisma([user('u1'), user('u2')], [
        { userId: 'u1', activityDate: day('2026-12-01') },
        { userId: 'u1', activityDate: day('2026-12-09') },
        { userId: 'u1', activityDate: day('2026-11-30') },
        { userId: 'u1', activityDate: day('2026-11-09') }, // 31 days ago — not recent
        { userId: 'u1', activityDate: day('2026-11-10') },
        { userId: 'u1', activityDate: day('2026-06-30') }, // before the 6-month window
      ]);
      const r = await new ScratchLoginHistoryService(p).list(jwt('CLIENT_ADMIN'), {});
      const q = p.$queryRaw.mock.calls[0][0];
      const sql = q.strings.join('?');
      expect(sql).toMatch(/to_char\("activityDate", 'YYYY-MM'\)/);
      expect(sql).toMatch(/count\(\*\) FILTER \(WHERE "activityDate" >= \?::date\)/);
      expect(sql).toMatch(/GROUP BY 1, 2/);
      expect(sql).not.toContain('u1'); // ids are bound parameters, never concatenated
      expect(q.values).toEqual(['2026-11-10', 'u1', 'u2', '2026-07-01']);
      expect(p.userActivityDay.findMany).not.toHaveBeenCalled();
      const u1 = r.rows.find((x) => x.userId === 'u1')!;
      expect(u1.activeDays).toEqual([2, 3, 0, 0, 0, 0]);
      expect(u1.activeLast30).toBe(4);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('buildRows (rules)', () => {
  const now = new Date('2026-12-09T06:00:00.000Z');
  const months = istMonthsBack(now);

  it('never signed in, statuses (inactive / suspended / removed incl. a removed hierarchy row), roles + masked mobile', () => {
    const { rows, hiddenVacant } = buildRows(
      A,
      [
        user('ho', { role: 'CLIENT_ADMIN', salesUser: null, lastLoginAt: new Date('2026-12-08T10:00:00Z'), loginCount: 7 }),
        user('mis', { role: 'MIS_USER', salesUser: null, status: 'INACTIVE' }),
        user('gone', { deletedAt: new Date() }),
        user('left', { salesUser: { employeeCode: 'E9', deletedAt: new Date(), hierarchyLevel: { code: 'SO', level: 2, clientId: A } } }),
        user('susp', { status: 'SUSPENDED' }),
      ],
      new Map(),
      months,
    );
    expect(hiddenVacant).toBe(0);
    const by = Object.fromEntries(rows.map((r) => [r.userId, r]));
    expect(by.ho).toMatchObject({ roleLabel: 'Head office', employeeId: null, neverSignedIn: false, signIns: 7, status: 'ACTIVE', lastSignInAt: '2026-12-08T10:00:00.000Z' });
    expect(by.mis).toMatchObject({ roleLabel: 'MIS', status: 'INACTIVE', statusLabel: 'Inactive', neverSignedIn: true, lastSignInAt: null });
    expect(by.gone).toMatchObject({ status: 'REMOVED', statusLabel: 'Removed', roleKey: 'LEVEL:ISR', employeeId: 'E-gone' });
    expect(by.left).toMatchObject({ status: 'REMOVED', roleLabel: 'SO' });
    expect(by.susp.statusLabel).toBe('Suspended');
    expect(by.ho.mobileMasked).toBe('••••0000');
    expect(by.ho.activeDays).toEqual([0, 0, 0, 0, 0, 0]);
  });

  it('a vacant position with no history is not listed (counted); one with a former person’s history is kept: "Left (position now vacant)"', () => {
    const { rows, hiddenVacant } = buildRows(
      A,
      [
        user('v1', { phone: '__vacant__:E1', status: 'INACTIVE', name: '(vacant) E1' }),
        user('v2', { phone: '__vacant__:E2', status: 'INACTIVE', name: '(vacant) E2', loginCount: 3, lastLoginAt: new Date('2026-10-01T05:00:00Z') }),
      ],
      new Map(),
      months,
    );
    expect(hiddenVacant).toBe(1);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ userId: 'v2', status: 'VACANT', statusLabel: 'Left (position now vacant)', mobileMasked: '—' });
  });

  it('the old login of a position since FILLED reads "Left" and files under the same rung as live holders (one ISR option)', () => {
    const former = user('f1', { name: '(former) E7', phone: '__vacant__:E7', status: 'INACTIVE', salesUser: null, loginCount: 9, lastLoginAt: new Date('2026-11-01T05:00:00Z') });
    const unknown = user('f2', { name: 'Old rep', status: 'INACTIVE', salesUser: null, loginCount: 1, lastLoginAt: new Date('2026-10-01T05:00:00Z') });
    const empty = user('f3', { name: '(former) E8', phone: '__vacant__:E8', status: 'INACTIVE', salesUser: null }); // never a person
    const all = [user('live'), former, unknown, empty];
    resolveFormerRungs(all, new Map([['E7', { code: 'ISR', level: 1 }]]), [{ code: 'ISR', level: 1 }, { code: 'SO', level: 2 }]);
    const { rows, hiddenVacant } = buildRows(A, all, new Map(), months);
    expect(hiddenVacant).toBe(1);
    const by = Object.fromEntries(rows.map((r) => [r.userId, r]));
    expect(by.f1).toMatchObject({ status: 'LEFT', statusLabel: 'Left', roleKey: 'LEVEL:ISR', roleLabel: 'ISR', employeeId: 'E7' });
    expect(by.f2).toMatchObject({ roleKey: 'LEVEL:ISR', status: 'INACTIVE' }); // SALES_ISR → the tenant's single ISR-bucket rung
    expect(roleOptions(rows).filter((o) => o.label === 'ISR')).toHaveLength(1);
  });

  it('a hierarchy rung of another tenant is never shown', () => {
    const { rows } = buildRows(A, [user('x', { salesUser: { employeeCode: 'E', deletedAt: null, hierarchyLevel: { code: 'ZZ', level: 3, clientId: B } } })], new Map(), months);
    expect(rows[0].roleKey).toBe('ROLE:SALES_ISR');
    expect(rows[0].roleLabel).toBe('ISR (level unknown)');
  });

  it('role fallback when the role maps to several rungs (ISR + TSI → SALES_ISR): one live rung ⇒ merged; none / several ⇒ "(level unknown)"', () => {
    const levels = [{ code: 'ISR', level: 1 }, { code: 'TSI', level: 1 }];
    const orphan = () => user('o', { name: 'Old rep', status: 'INACTIVE', salesUser: null, loginCount: 1, lastLoginAt: new Date('2026-10-01T05:00:00Z') });
    // only ISR has live SALES_ISR people → merged into LEVEL:ISR, one "ISR" option
    let all = [user('a'), orphan()];
    resolveFormerRungs(all, new Map(), levels);
    let built = buildRows(A, all, new Map(), months).rows;
    expect(built.find((r) => r.userId === 'o')!.roleKey).toBe('LEVEL:ISR');
    expect(roleOptions(built).map((o) => o.label)).toEqual(['ISR']);
    // live people on BOTH rungs → distinct "(level unknown)" option; labels never collide
    all = [user('a'), user('b', { salesUser: { employeeCode: 'E-b', deletedAt: null, hierarchyLevel: { code: 'TSI', level: 1, clientId: A } } }), orphan()];
    resolveFormerRungs(all, new Map(), levels);
    built = buildRows(A, all, new Map(), months).rows;
    const labels = roleOptions(built).map((o) => o.label);
    expect(labels).toContain('ISR (level unknown)');
    expect(new Set(labels).size).toBe(labels.length);
  });

  it('sort: last sign-in desc puts "never" last; asc puts it first', () => {
    const { rows } = buildRows(
      A,
      [user('a', { lastLoginAt: new Date('2026-12-01T00:00:00Z'), loginCount: 1 }), user('b'), user('c', { lastLoginAt: new Date('2026-12-05T00:00:00Z'), loginCount: 1 })],
      new Map(),
      months,
    );
    expect(sortRows(rows, 'lastSignIn', 'desc').map((r) => r.userId)).toEqual(['c', 'a', 'b']);
    expect(sortRows(rows, 'lastSignIn', 'asc').map((r) => r.userId)).toEqual(['b', 'a', 'c']);
  });
});

describe('ScratchLoginHistoryService', () => {
  const now = new Date();
  const users: U[] = [
    user('u1', { name: 'Asha', lastLoginAt: new Date(now.getTime() - 3_600_000), loginCount: 12 }),
    user('u2', { name: 'Bala', status: 'INACTIVE', lastLoginAt: new Date(now.getTime() - 90 * 86_400_000), loginCount: 2 }),
    user('u3', { name: 'Chitra' }), // never signed in
    user('u4', { name: 'Dev', role: 'CLIENT_ADMIN', salesUser: null, phone: '9000001234', lastLoginAt: now, loginCount: 1 }),
    user('u5', { name: 'Esha', deletedAt: new Date(), loginCount: 4, lastLoginAt: new Date(now.getTime() - 40 * 86_400_000) }),
    user('o1', { name: 'Other tenant', clientId: B, loginCount: 99, lastLoginAt: now }),
    user('g1', { name: 'Gifsy staff', role: 'GIFSY_ADMIN', salesUser: null, loginCount: 5, lastLoginAt: now }),
  ];
  const activity = [
    { userId: 'u1', activityDate: daysAgo(now, 0) },
    { userId: 'u1', activityDate: daysAgo(now, 1) },
    { userId: 'u4', activityDate: daysAgo(now, 0) },
    { userId: 'u2', activityDate: daysAgo(now, 90) },
    { userId: 'o1', activityDate: daysAgo(now, 0) },
  ];
  const svc = (p = fakePrisma(users, activity)) => ({ p, s: new ScratchLoginHistoryService(p) });

  it.each([
    ['MIS_USER', {}],
    ['SALES_HO', {}],
    ['SALES_ISR', {}],
    ['GIFSY_STAFF', { assumed: true }],
    ['GIFSY_ADMIN', { assumed: false }], // Gifsy must be assumed into the brand
  ])('%s is refused (403) and nothing is read', async (role, extra) => {
    const { p, s } = svc();
    await expect(s.list(jwt(role, extra as Partial<JwtPayload>), {})).rejects.toThrow(new ForbiddenException(LOGIN_HISTORY_ROLE_MESSAGE));
    await expect(s.exportXlsx(jwt(role, extra as Partial<JwtPayload>), {})).rejects.toBeInstanceOf(ForbiddenException);
    expect(p.user.findMany).not.toHaveBeenCalled();
  });

  it('HO: only this tenant’s scratch people (sales / HO / MIS — removed + inactive included), activity by userId IN them', async () => {
    const { p, s } = svc();
    const r = await s.list(jwt('CLIENT_ADMIN'), {});
    expect(p.user.findMany.mock.calls[0][0].where).toEqual({ clientId: A, role: { in: ['SALES_HO', 'SALES_STATE_HEAD', 'SALES_ASM', 'SALES_SO', 'SALES_ISR', 'ZONAL_ADMIN', 'CLIENT_ADMIN', 'MIS_USER'] } });
    expect(p.user.findMany.mock.calls[0][0].where.deletedAt).toBeUndefined();
    expect(p.$queryRaw.mock.calls[0][0].values.slice(1, -1).sort()).toEqual(['u1', 'u2', 'u3', 'u4', 'u5']);
    // Removed / left people are hidden by default ("Hide removed / left people" on); showLeft lists them.
    expect(r.rows.map((x) => x.name)).toEqual(['Asha', 'Bala', 'Chitra', 'Dev']);
    expect(r.totalPeople).toBe(4); // net of the hidden removed person
    expect(r.hiddenLeftCount).toBe(1);
    expect(r.trackingNote).toBe('Active days are counted from 30 Jun 2026, when tracking started.');
    for (const row of r.rows) expect(Object.keys(row)).not.toContain('phone');
    expect(JSON.stringify(r)).not.toContain('9000001234');
    const all = await s.list(jwt('CLIENT_ADMIN'), { showLeft: true });
    expect(all.rows.map((x) => x.name)).toEqual(['Asha', 'Bala', 'Chitra', 'Dev', 'Esha']);
    expect(all.totalPeople).toBe(5);
    expect(all.hiddenLeftCount).toBe(1); // still reported (the checkbox label) when shown
    const by = Object.fromEntries(all.rows.map((x) => [x.userId, x]));
    expect(by.u1.activeDays[0] + by.u1.activeDays[1]).toBe(2);
    expect(by.u1.activeLast30).toBe(2);
    expect(by.u2.statusLabel).toBe('Inactive');
    expect(by.u5.statusLabel).toBe('Removed');
    expect(by.u3.neverSignedIn).toBe(true);
    expect(r.counts).toEqual({ neverSignedIn: 1, notActive30: 2 }); // Esha (removed) hidden → not counted
    expect(all.counts).toEqual({ neverSignedIn: 1, notActive30: 3 });
    expect(r.months).toHaveLength(6);
  });

  it('assumed Gifsy admin works in the assumed tenant only', async () => {
    const { p, s } = svc();
    await s.list(jwt('GIFSY_ADMIN', { assumed: true, clientId: B }), {});
    expect(p.user.findMany.mock.calls[0][0].where.clientId).toBe(B);
  });

  it('filters: never signed in · not active in 30 days · role · search by name / employee ID / mobile last digits', async () => {
    const { s } = svc();
    const ho = jwt('CLIENT_ADMIN');
    expect((await s.list(ho, { neverSignedIn: true })).rows.map((r) => r.userId)).toEqual(['u3']);
    expect((await s.list(ho, { notActive30: true })).rows.map((r) => r.userId)).toEqual(['u2', 'u3']);
    expect((await s.list(ho, { notActive30: true, showLeft: true })).rows.map((r) => r.userId)).toEqual(['u2', 'u3', 'u5']);
    expect((await s.list(ho, { role: 'ROLE:CLIENT_ADMIN' })).rows.map((r) => r.userId)).toEqual(['u4']);
    expect((await s.list(ho, { q: 'chi' })).rows.map((r) => r.userId)).toEqual(['u3']);
    expect((await s.list(ho, { q: 'e-u2' })).rows.map((r) => r.userId)).toEqual(['u2']);
    expect((await s.list(ho, { q: '1234' })).rows.map((r) => r.userId)).toEqual(['u4']);
    expect((await s.list(ho, { q: '1234' })).rows[0].mobileMasked).toBe('••••1234');
    const page = await s.list(ho, { neverSignedIn: true, notActive30: true });
    expect(page.total).toBe(1);
  });

  it('mobile search: only 1–4 trailing digits match (what the screen shows); 5+ digits or a middle substring never do', async () => {
    const { s } = svc();
    const ho = jwt('CLIENT_ADMIN');
    for (const q of ['4', '34', '234', '1234']) expect((await s.list(ho, { q })).rows.map((r) => r.userId)).toEqual(['u4']);
    for (const q of ['01234', '001234', '9000001234', '90000', '0000', '000012']) {
      expect((await s.list(ho, { q })).rows.map((r) => r.userId)).not.toContain('u4');
    }
    // 5+ digits may still match an employee ID
    const p2 = fakePrisma([user('n1', { salesUser: { employeeCode: '123456', deletedAt: null, hierarchyLevel: { code: 'ISR', level: 1, clientId: A } } })], []);
    expect((await new ScratchLoginHistoryService(p2).list(ho, { q: '123456' })).rows.map((r) => r.userId)).toEqual(['n1']);
  });

  it('mobile search never matches a synthetic placeholder phone', async () => {
    const p = fakePrisma([user('v', { phone: '__vacant__:1234', status: 'INACTIVE', name: '(vacant) X', salesUser: { employeeCode: 'X', deletedAt: null, hierarchyLevel: { code: 'ISR', level: 1, clientId: A } }, loginCount: 2, lastLoginAt: new Date() })], []);
    const r = await new ScratchLoginHistoryService(p).list(jwt('CLIENT_ADMIN'), { q: '1234', showLeft: true });
    expect(r.rows).toHaveLength(0);
  });

  it('role choices come from the visible set: a role held only by hidden people is not offered while hidden (unless chosen)', async () => {
    const p = fakePrisma([user('h', { role: 'CLIENT_ADMIN', salesUser: null }), user('m', { role: 'MIS_USER', salesUser: null, deletedAt: new Date() })], []);
    const s = new ScratchLoginHistoryService(p);
    const keys = async (q: any) => (await s.list(jwt('CLIENT_ADMIN'), q)).roles.map((r) => r.key);
    expect(await keys({})).toEqual(['ROLE:CLIENT_ADMIN']);
    expect(await keys({ showLeft: true })).toEqual(['ROLE:CLIENT_ADMIN', 'ROLE:MIS_USER']);
    expect(await keys({ role: 'ROLE:MIS_USER' })).toEqual(['ROLE:CLIENT_ADMIN', 'ROLE:MIS_USER']);
    const only = await s.list(jwt('CLIENT_ADMIN'), { role: 'ROLE:MIS_USER' });
    expect(only).toMatchObject({ total: 0, hiddenLeftCount: 1 });
  });

  it('hiddenLeftMatchingCount: hidden removed people count only if they ALSO pass the checkboxes (the two-Ravi case)', async () => {
    const live = user('r1', { name: 'Ravi', loginCount: 3, lastLoginAt: new Date() });
    const goneSignedIn = user('r2', { name: 'Ravi K', deletedAt: new Date(), loginCount: 2, lastLoginAt: new Date() });
    const s1 = new ScratchLoginHistoryService(fakePrisma([live, goneSignedIn], []));
    const a = await s1.list(jwt('CLIENT_ADMIN'), { q: 'Ravi', neverSignedIn: true });
    expect(a).toMatchObject({ total: 0, hiddenLeftCount: 1, hiddenLeftMatchingCount: 0 }); // un-hiding would add nobody
    const goneNever = user('r3', { name: 'Ravi M', deletedAt: new Date() });
    const s2 = new ScratchLoginHistoryService(fakePrisma([live, goneSignedIn, goneNever], []));
    expect(await s2.list(jwt('CLIENT_ADMIN'), { q: 'Ravi', neverSignedIn: true })).toMatchObject({ total: 0, hiddenLeftCount: 2, hiddenLeftMatchingCount: 1 });
    expect(await s2.list(jwt('CLIENT_ADMIN'), { q: 'Ravi', neverSignedIn: true, showLeft: true })).toMatchObject({ total: 1, hiddenLeftMatchingCount: 0 });
  });

  it('a brand with no people: no activity query, everything 0', async () => {
    const p = fakePrisma([], []);
    const r = await new ScratchLoginHistoryService(p).list(jwt('CLIENT_ADMIN'), {});
    expect(p.$queryRaw).not.toHaveBeenCalled();
    expect(r).toMatchObject({ rows: [], total: 0, totalPeople: 0, hiddenLeftCount: 0, hiddenVacant: 0, page: 1, counts: { neverSignedIn: 0, notActive30: 0 }, roles: [] });
  });

  it('more than 5,000 people: the activity query runs in chunks of 5,000 ids, every id once', async () => {
    const many = Array.from({ length: 5001 }, (_, i) => user(`p${i}`));
    const p = fakePrisma(many, [{ userId: 'p5000', activityDate: daysAgo(new Date(), 0) }]);
    const r = await new ScratchLoginHistoryService(p).list(jwt('CLIENT_ADMIN'), { sort: 'm0', dir: 'desc', pageSize: 1 });
    expect(p.$queryRaw).toHaveBeenCalledTimes(2);
    const sizes = p.$queryRaw.mock.calls.map((c: any[]) => c[0].values.length - 2);
    expect(sizes).toEqual([5000, 1]);
    expect(r.total).toBe(5001);
    expect(r.rows[0].userId).toBe('p5000');
    expect(r.rows[0].activeDays[0]).toBe(1);
  });

  it('counts with showLeft OFF (default) leave hidden people out; with it on they count', async () => {
    const { s } = svc();
    expect((await s.list(jwt('CLIENT_ADMIN'), { showLeft: false })).counts).toEqual({ neverSignedIn: 1, notActive30: 2 });
    expect((await s.list(jwt('CLIENT_ADMIN'), { showLeft: true })).counts).toEqual({ neverSignedIn: 1, notActive30: 3 });
  });

  it('checkbox counts follow the role + search filter (not the checkboxes themselves)', async () => {
    const { s } = svc();
    const r = await s.list(jwt('CLIENT_ADMIN'), { role: 'ROLE:CLIENT_ADMIN', neverSignedIn: true });
    expect(r.counts).toEqual({ neverSignedIn: 0, notActive30: 0 });
    expect((await s.list(jwt('CLIENT_ADMIN'), { q: 'chi' })).counts).toEqual({ neverSignedIn: 1, notActive30: 1 });
  });

  it('paging + sort', async () => {
    const { s } = svc();
    const r = await s.list(jwt('CLIENT_ADMIN'), { sort: 'signIns', dir: 'desc', page: 2, pageSize: 2, showLeft: true });
    expect(r).toMatchObject({ page: 2, pageSize: 2, total: 5 });
    expect(r.rows.map((x) => x.userId)).toEqual(['u2', 'u4']); // 12, 4 | 2, 1 | 0
    expect((await s.list(jwt('CLIENT_ADMIN'), { page: 99, pageSize: 2, showLeft: true })).page).toBe(3); // clamped to the last page
  });

  it('Excel: the filtered rows, masked mobiles, "Never signed in", an About sheet; the download is audited', async () => {
    const { p, s } = svc();
    const out = await s.exportXlsx(jwt('CLIENT_ADMIN'), { notActive30: true, showLeft: true });
    expect(out.rows).toBe(3);
    expect(out.filename).toMatch(/^scratch-login-history-\d{4}-\d{2}-\d{2}\.xlsx$/);
    const wb = XLSX.read(out.buffer, { type: 'buffer' });
    expect(wb.SheetNames).toEqual(['Login history', 'About']);
    const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(wb.Sheets['Login history']);
    expect(rows.map((r) => r.Name)).toEqual(['Bala', 'Chitra', 'Esha']);
    expect(rows[1]['Last sign-in (IST)']).toBe('Never signed in');
    expect(String(rows[0].Mobile)).toMatch(/^••••\d{4}$/);
    expect(Object.keys(rows[0]).some((k) => k.endsWith('(this month)'))).toBe(true);
    expect(p.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ action: 'EXPORT', entityType: 'ScratchLoginHistory', entityId: A }) }));
    const about = XLSX.utils.sheet_to_json<Record<string, string>>(wb.Sheets.About).map((r) => r.Notes).join(' ');
    expect(about).toContain('Active days are counted from 30 Jun 2026');
    expect(about).not.toContain('not included'); // shown → nothing left out
    // default (hide removed / left): the export matches the screen — Esha (removed) is not in it
    const def = XLSX.read((await s.exportXlsx(jwt('CLIENT_ADMIN'), { notActive30: true })).buffer, { type: 'buffer' });
    expect(XLSX.utils.sheet_to_json<Record<string, unknown>>(def.Sheets['Login history']).map((r) => r.Name)).toEqual(['Bala', 'Chitra']);
    const defAbout = XLSX.utils.sheet_to_json<Record<string, string>>(def.Sheets.About).map((r) => r.Notes).join(' ');
    expect(defAbout).toContain('1 removed / left person not included');
    expect(defAbout).toContain('2 of 4 people');
  });

  it('Excel: a formula-like name is written as text, never a live formula', async () => {
    const p = fakePrisma([user('x1', { name: '=HYPERLINK("http://evil","click")' }), user('x2', { name: '+SUM(1,2)' })], []);
    const out = await new ScratchLoginHistoryService(p).exportXlsx(jwt('CLIENT_ADMIN'), {});
    const ws = XLSX.read(out.buffer, { type: 'buffer', cellFormula: true }).Sheets['Login history'];
    const cells = Object.entries(ws).filter(([k]) => /^B\d+$/.test(k) && k !== 'B1').map(([, c]: [string, any]) => c);
    expect(cells).toHaveLength(2);
    for (const c of cells) {
      expect(c.f).toBeUndefined();
      expect(String(c.v)).toMatch(/^'[=+]/);
    }
  });
});

describe('ScratchLoginHistoryController — guards + role metadata', () => {
  it('ScratchFeatureGuard on the class; every route is CLIENT_ADMIN + GIFSY_ADMIN only', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, ScratchLoginHistoryController)).toContain(ScratchFeatureGuard);
    for (const m of ['list', 'export']) {
      expect(Reflect.getMetadata(ROLES_KEY, (ScratchLoginHistoryController.prototype as any)[m])).toEqual(['CLIENT_ADMIN', 'GIFSY_ADMIN']);
    }
  });
});

// ── ZTMSE phase 1 (owner 2026-12-10): the zonal admins' sign-ins are listed ────────────────────────────────────────
describe('login history — the zonal admin (ZONAL_ADMIN / "ZTMSE")', () => {
  const now = new Date();
  const ladder = (id: string, code: string, level: number, name = id) =>
    user(id, { name, role: code === 'NSM' ? 'SALES_HO' : 'SALES_ISR', salesUser: { employeeCode: `E-${id}`, deletedAt: null, hierarchyLevel: { code, level, clientId: A } } });
  const ztmse = (id: string, name: string, over: Partial<U> = {}) =>
    user(id, {
      name, role: 'ZONAL_ADMIN', lastLoginAt: new Date(now.getTime() - 3_600_000), loginCount: 4,
      salesUser: { employeeCode: `ZT-${id}`, deletedAt: null, hierarchyLevel: { code: 'ZONAL', level: 50, clientId: A, name: 'ZTMSE' } },
      ...over,
    });
  const people = () => [
    user('ho', { name: 'Hema', role: 'CLIENT_ADMIN', salesUser: null }),
    ladder('n', 'NSM', 6, 'Neha'),
    ladder('i', 'ISR', 1, 'Ishan'),
    ztmse('t1', 'Tara'),
    ztmse('t2', 'Tanu'),
    // A zonal login whose position row is gone: still the ZTMSE option (tenant's label), no employee ID.
    ztmse('t3', 'Tom', { salesUser: null, status: 'INACTIVE' }),
  ];
  const levels = [{ clientId: A, code: 'ZONAL', level: 50, name: 'ZTMSE' }];

  it('rows: label = the client’s name for the level, Employee ID from the position; one filter option, after the whole ladder', async () => {
    const p = fakePrisma(people(), [], { levels });
    expect(p.user.findMany).not.toHaveBeenCalled();
    const r = await new ScratchLoginHistoryService(p).list(jwt('CLIENT_ADMIN'), {});
    expect(p.user.findMany.mock.calls[0][0].where.role.in).toContain('ZONAL_ADMIN');
    const t1 = r.rows.find((x) => x.userId === 't1')!;
    expect(t1).toMatchObject({ roleKey: 'LEVEL:ZONAL', roleLabel: 'ZTMSE', employeeId: 'ZT-t1', signIns: 4, neverSignedIn: false });
    expect(r.rows.find((x) => x.userId === 't3')).toMatchObject({ roleKey: 'LEVEL:ZONAL', roleLabel: 'ZTMSE', employeeId: null });
    expect(r.roles.map((o) => o.label)).toEqual(['Head office', 'NSM', 'ISR', 'ZTMSE']);
    expect(r.roles.filter((o) => o.key === 'LEVEL:ZONAL')).toHaveLength(1);
    // The filter keeps exactly the zonal admins.
    const only = await new ScratchLoginHistoryService(fakePrisma(people(), [], { levels })).list(jwt('CLIENT_ADMIN'), { role: 'LEVEL:ZONAL' });
    expect(only.rows.map((x) => x.name).sort()).toEqual(['Tanu', 'Tara', 'Tom']); // inactive is still listed (only removed / left are hidden)
  });

  it('Excel: the ZTMSE rows carry the label + Employee ID; the filter is named in words', async () => {
    const out = await new ScratchLoginHistoryService(fakePrisma(people(), [], { levels })).exportXlsx(jwt('CLIENT_ADMIN'), { role: 'LEVEL:ZONAL' });
    const wb = XLSX.read(out.buffer, { type: 'buffer' });
    const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(wb.Sheets['Login history']);
    expect(rows.map((x) => [x.Name, x['Employee ID'] ?? '', x['Role / level']]).sort()).toEqual([['Tanu', 'ZT-t2', 'ZTMSE'], ['Tara', 'ZT-t1', 'ZTMSE'], ['Tom', '', 'ZTMSE']]);
    expect(JSON.stringify(XLSX.utils.sheet_to_json(wb.Sheets.About))).toContain('Role / level: ZTMSE');
  });

  it('no zonal logins: no extra read, options unchanged (Deoleo / Bajaj byte-identical)', async () => {
    const p = fakePrisma([ladder('n', 'NSM', 6, 'Neha'), ladder('i', 'ISR', 1, 'Ishan')], []);
    const r = await new ScratchLoginHistoryService(p).list(jwt('CLIENT_ADMIN'), {});
    expect(p.salesHierarchyLevel.findFirst).not.toHaveBeenCalled();
    expect(r.roles.map((o) => o.label)).toEqual(['NSM', 'ISR']);
  });
});
