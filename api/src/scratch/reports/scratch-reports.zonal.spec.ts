/**
 * ZTMSE phase 1 (owner 2026-12-10) — the zonal admin (role ZONAL_ADMIN) as a scratch VIEWER, against a mocked Prisma:
 * its scope is ITSELF + its ZONE (the ZNM + everyone below, removed included) — never the NSM's other zones, never
 * another ZTMSE; /me nav (no Redeem / Approvals), Excel allowed, Unclaimed view-only, Summary headline = ZNM + own.
 * The real-Postgres proof (transactions, unclaimed, card history + history Excel, redeem refusal) is
 * test/scratch-zonal-scope.e2e-spec.ts.
 */
import { ForbiddenException } from '@nestjs/common';
import { ScratchReportsService } from './scratch-reports.service';
import { ScratchHistoryService } from './scratch-history.service';
import { ScratchCardHistoryService, ZONE_NOT_SET_MESSAGE, LONE_REP_MESSAGE } from '../history/card-history.service';
import { computeBalances, HopAggregate } from '../allocation/allocation.rules';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';

/* eslint-disable @typescript-eslint/no-explicit-any */

const T = 'pladisindia';
const NOW = Date.now();
const CAMPAIGN = { id: 'camp1', name: 'Diwali', code: 'DIW', redemptionOn: true, startsAt: new Date(NOW - 86_400_000), endsAt: new Date(NOW + 86_400_000) };

// N (NSM) → Z1 (ZNM) → A1 (ASM) → X1 (XSR) + R1 (XSR, REMOVED) ; N → Z2 (ZNM) → X2 ;
// T1 = ZTMSE "zone Z1" ; T2 = ZTMSE "zone Z2" ; T0 = ZTMSE with no zone ; TX = ZTMSE linked to an ASM (invalid zone).
type P = { id: string; to: string | null; level: string; zone?: string | null; removed?: boolean; user: string };
const PEOPLE: P[] = [
  { id: 'N', to: null, level: 'NSM', user: 'u-N' },
  { id: 'Z1', to: 'N', level: 'ZNM', user: 'u-Z1' },
  { id: 'A1', to: 'Z1', level: 'ASM', user: 'u-A1' },
  { id: 'X1', to: 'A1', level: 'XSR', user: 'u-X1' },
  { id: 'R1', to: 'A1', level: 'XSR', removed: true, user: 'u-R1' },
  { id: 'Z2', to: 'N', level: 'ZNM', user: 'u-Z2' },
  { id: 'X2', to: 'Z2', level: 'XSR', user: 'u-X2' },
  { id: 'T1', to: 'N', level: 'ZONAL', zone: 'Z1', user: 'u-T1' },
  { id: 'T2', to: 'N', level: 'ZONAL', zone: 'Z2', user: 'u-T2' },
  { id: 'T0', to: null, level: 'ZONAL', zone: null, user: 'u-T0' },
  { id: 'TX', to: null, level: 'ZONAL', zone: 'A1', user: 'u-TX' },
];
const byId = new Map(PEOPLE.map((p) => [p.id, p]));
const row = (p: P) => ({
  id: p.id,
  userId: p.user,
  reportingToId: p.to,
  isActive: !p.removed,
  deletedAt: p.removed ? new Date(NOW - 1000) : null,
  zoneZnmId: p.zone ?? null,
  employeeCode: `E-${p.id}`,
  user: { name: `Name ${p.id}` },
  hierarchyLevel: { code: p.level, name: p.level === 'ZONAL' ? 'ZTMSE' : p.level },
});
const u = (who: string, role = 'ZONAL_ADMIN'): JwtPayload => ({ sub: `u-${who}`, role, clientId: T, phone: '', name: who });

function makePrisma() {
  const p: any = {
    user: { findMany: jest.fn(async () => []), findFirst: jest.fn(async () => null) },
    scratchApproverGrant: { findFirst: jest.fn(async () => null) },
    salesUser: {
      findFirst: jest.fn(async ({ where }: any) => {
        if (where.clientId !== T) return null;
        const hit = where.userId ? PEOPLE.find((x) => x.user === where.userId) : where.id ? byId.get(where.id) : undefined;
        if (!hit) return null;
        if (where.deletedAt === null && hit.removed) return null;
        return row(hit);
      }),
      findMany: jest.fn(async ({ where }: any) => {
        if (where.clientId !== T) return [];
        let list = PEOPLE;
        if (where.hierarchyLevel?.code) list = list.filter((x) => x.level === where.hierarchyLevel.code);
        if (where.id?.in) list = list.filter((x) => where.id.in.includes(x.id));
        return list.map(row);
      }),
    },
    scratchLinkToken: { findMany: jest.fn(async () => []) },
    scratchCampaign: {
      findFirst: jest.fn(async ({ where }: any) => (where.id === CAMPAIGN.id && where.clientId === T ? CAMPAIGN : null)),
      findMany: jest.fn(async () => [{ ...CAMPAIGN, clubs: [{ id: 'k1', name: 'Gold', sortOrder: 1 }] }]),
    },
    client: { findUnique: jest.fn(async () => ({ features: { scratchCards: true }, status: 'ACTIVE' })) },
    scratchClub: { findMany: jest.fn(async () => [{ id: 'k1', name: 'Gold', sortOrder: 1 }]) },
    scratchCard: { groupBy: jest.fn(async () => []), count: jest.fn(async () => 0) },
    scratchRedemption: {
      findMany: jest.fn(async () => []),
      findFirst: jest.fn(async () => null),
      count: jest.fn(async () => 0),
      groupBy: jest.fn(async () => []),
      aggregate: jest.fn(async () => ({ _count: { _all: 0 }, _sum: { cardCount: null } })),
    },
    scratchOutlet: { count: jest.fn(async () => 0) },
    scratchMessage: { count: jest.fn(async () => 0) },
    auditLog: { create: jest.fn(async () => ({})) },
    $queryRaw: jest.fn(async () => []),
  };
  return p;
}

// Balances: pool→N ×100 ; N→Z1 ×40 ; N→T1 ×30 ; T1→Z1→A1→X1 ×10 ; N→Z2 ×5 ; X1 redeems 6.
const chain = (path: (string | null)[], count: number): HopAggregate[] =>
  path.slice(1).map((to, i) => ({ clubId: 'k1', kind: 'ALLOCATE' as const, from: path[i], to, count }));
const EDGES = PEOPLE.map((x) => ({ id: x.id, reportingToId: x.to, deletedAt: x.removed ? new Date() : null, isActive: !x.removed }));
const BAL = computeBalances({
  hops: [...chain([null, 'N'], 100), ...chain(['N', 'Z1'], 40), ...chain(['N', 'T1'], 30), ...chain(['T1', 'Z1', 'A1', 'X1'], 10), ...chain(['N', 'Z2'], 5)],
  held: [],
  redeemed: [{ salesUserId: 'X1', clubId: 'k1', count: 6 }],
  edges: EDGES,
});
const INSIGHT_PEOPLE = PEOPLE.map((x) => ({
  id: x.id, name: `Name ${x.id}`, employeeCode: `E-${x.id}`, reportingToId: x.to, isActive: !x.removed, removed: !!x.removed,
  levelCode: x.level, levelName: x.level === 'ZONAL' ? 'ZTMSE' : x.level, level: x.level === 'ZONAL' ? 50 : 1,
}));
const allocation = () => ({
  removedHoldersInternal: jest.fn(async () => ({ total: 0, byClub: [], rows: [] })),
  distributionBalances: jest.fn(async () => ({ people: INSIGHT_PEOPLE, edges: EDGES, balances: BAL })),
});
const svcOf = (p = makePrisma()) => new ScratchReportsService(p, allocation() as any);

describe('zonal admin viewer — scope = itself + its zone', () => {
  it('T1 (zone Z1): the ZNM + everyone below it (removed rep included) — never the NSM, the other zone, or another ZTMSE', async () => {
    const v = await svcOf().viewer(u('T1'));
    expect(v.kind).toBe('SALES');
    expect([...v.sales!.team].sort()).toEqual(['A1', 'R1', 'T1', 'X1', 'Z1']);
    expect([...v.sales!.liveBelow].sort()).toEqual(['A1', 'X1', 'Z1']);
    for (const outside of ['N', 'Z2', 'X2', 'T2', 'T0']) expect(v.sales!.team.has(outside)).toBe(false);
    expect(v.sales!.zonal).toEqual({ znmId: 'Z1', zoneStatus: 'OK', label: 'ZTMSE', znm: { id: 'Z1', name: 'Name Z1', employeeCode: 'E-Z1', removed: false } });
  });

  it('no zone set (T0) or a link to a non-ZNM (TX) ⇒ only itself', async () => {
    const v0 = await svcOf().viewer(u('T0'));
    expect([...v0.sales!.team]).toEqual(['T0']);
    expect(v0.sales!.zonal).toMatchObject({ znmId: null, zoneStatus: 'NO_ZONE' });
    const vx = await svcOf().viewer(u('TX'));
    expect([...vx.sales!.team]).toEqual(['TX']);
    expect(vx.sales!.zonal).toMatchObject({ znmId: null, zoneStatus: 'ZNM_INVALID' });
  });

  it('a ZONAL_ADMIN login sitting on a non-zonal position is refused (never falls back to a downline scope)', async () => {
    await expect(svcOf().viewer(u('Z1', 'ZONAL_ADMIN'))).rejects.toThrow(ForbiddenException);
    await expect(svcOf().viewer(u('Z1', 'ZONAL_ADMIN'))).rejects.toThrow(/zonal position was not found/);
  });

  it('a ZNM is unchanged (no zonal block, its own downline)', async () => {
    const v = await svcOf().viewer(u('Z1', 'SALES_STATE_HEAD'));
    expect(v.sales!.zonal).toBeUndefined();
    expect([...v.sales!.team].sort()).toEqual(['A1', 'R1', 'X1', 'Z1']);
  });

  it('transactions: the query is limited to the zone; asking for a rep of another zone is refused', async () => {
    const p = makePrisma();
    await svcOf(p).redemptions(u('T1'), 'camp1', {});
    const where = p.scratchRedemption.findMany.mock.calls[0][0].where;
    const inIds = where.AND.find((c: any) => c.redeemedBySalesUserId?.in).redeemedBySalesUserId.in;
    expect([...inIds].sort()).toEqual(['A1', 'R1', 'T1', 'X1', 'Z1']);
    await expect(svcOf().redemptions(u('T1'), 'camp1', { redeemedBy: 'X2' })).rejects.toThrow('That person is not in your team');
    await expect(svcOf().redemptions(u('T1'), 'camp1', { scope: 'all' })).rejects.toThrow(ForbiddenException);
  });

  it('Excel export is allowed (zone-scoped)', async () => {
    const p = makePrisma();
    const out = await svcOf(p).exportRedemptions(u('T1'), 'camp1', {});
    expect(out.scope).toBe('team');
    expect(out.seesAmounts).toBe(false);
  });
});

describe('zonal admin — /scratch/me', () => {
  it('nav: no Redeem, no Approvals; Allocate, Reports, Card history; zone block for the banner', async () => {
    const me = await svcOf().me(u('T1'));
    expect(me.kind).toBe('SALES');
    expect(me.nav).toMatchObject({ redeem: false, approvals: false, setup: false, allocate: true, reports: true, cardHistory: true, unclaimed: true });
    expect(me.canExport).toBe(true);
    expect(me.sales).toMatchObject({ levelCode: 'ZONAL', levelName: 'ZTMSE', hasTeam: true, teamSize: 3, zonal: { znmId: 'Z1', zoneStatus: 'OK', label: 'ZTMSE' } });
  });
  it('no zone: no Card history (nothing to see), still no Redeem', async () => {
    const me = await svcOf().me(u('T0'));
    expect(me.nav).toMatchObject({ redeem: false, approvals: false, cardHistory: false, allocate: true });
    expect(me.sales).toMatchObject({ hasTeam: false, zonal: { zoneStatus: 'NO_ZONE' } });
  });
  it('a rep / ZNM /me carries no zonal block (Deoleo / Bajaj unchanged)', async () => {
    const me = await svcOf().me(u('Z1', 'SALES_STATE_HEAD'));
    expect(me.sales).not.toHaveProperty('zonal');
    expect(me.nav.redeem).toBe(true);
  });
});

describe('zonal admin — Summary (dashboard insights)', () => {
  it("headline = the ZNM's figures + its own kept cards; rows = ZNM's direct reports + ZNM own + You own (they add up)", async () => {
    const d = await svcOf().dashboard(u('T1'), 'camp1');
    // person(Z1).received = 40 + 10 (through) = 50 ; own(T1) = 30 − 10 = 20.
    expect(d.insights.scope.received).toBe(70);
    expect(d.insights.basis).toBe('TEAM');
    const rows = d.insights.people!.rows;
    expect(rows.map((r) => [r.salesUserId, r.ownOnly, r.self, r.zoneHead ?? false])).toEqual([
      ['A1', false, false, false],
      ['Z1', true, false, true],
      ['T1', true, true, false],
    ]);
    expect(rows.reduce((n, r) => n + r.received, 0)).toBe(70);
    expect(JSON.stringify(d.insights)).not.toMatch(/"Z2"|"X2"|"T2"|"salesUserId":"N"/);
    expect(d.zones).toBeNull();
    expect(d.needsAttention.selfDealing).toBeNull();
  });
  it('no zone: own figures only, no table', async () => {
    const d = await svcOf().dashboard(u('T0'), 'camp1');
    expect(d.insights.people).toBeNull();
    expect(d.insights.basis).toBe('SELF');
    expect(d.insights.scope.received).toBe(0);
  });
  it("the NSM's table: the ZTMSE row is own-cards-only and the rows add up to the NSM", async () => {
    const d = await svcOf().dashboard(u('N', 'SALES_HO'), 'camp1');
    const rows = d.insights.people!.rows;
    expect(rows.find((r) => r.salesUserId === 'T1')).toMatchObject({ ownOnly: true, received: 20 });
    expect(rows.reduce((n, r) => n + r.received, 0)).toBe(d.insights.scope.received);
  });
});

describe('zonal admin — Unclaimed is view only', () => {
  it('rows never offer Resend; the list says read-only', async () => {
    const p = makePrisma();
    const rowIn: any = {
      id: 'r1', ref: 'SC-1', createdAt: new Date(NOW - 60_000), cardCount: 1, casesBefore: '0', casesAfter: '1', outletMobile: '9876543210',
      outletProgress: 'LINK_SENT', firstOpenedAt: null, upiCapturedAt: null, scratchCompletedAt: null, linkIssuedAt: new Date(NOW - 60_000),
      linkSendCount: 1, linkTokenHash: 'h', zoneKey: 'Z1',
      redeemedBySalesUser: { id: 'X1', employeeCode: 'E-X1', deletedAt: null, user: { name: 'Name X1' }, hierarchyLevel: { code: 'XSR', name: 'XSR' } },
      outlet: { outletCode: '1', name: 'Shop', inList: true, beatName: null, mappedSalesUserId: null },
      club: { id: 'k1', name: 'Gold' }, cards: [], messages: [],
    };
    p.scratchRedemption.findMany = jest.fn(async () => [rowIn]);
    p.scratchRedemption.count = jest.fn(async () => 1);
    const reports = svcOf(p);
    const out = await new ScratchHistoryService(p, reports).unclaimed(u('T1'), 'camp1', {});
    expect(out.readOnly).toBe(true);
    expect(out.items[0]).toMatchObject({ canResend: false, canRotateLink: false });
    expect(out.items[0].resendBlockedReason).toMatch(/ZTMSE cannot send links/);
  });
});

describe('zonal admin — Card history', () => {
  const ch = (p = makePrisma()) => new ScratchCardHistoryService(p, svcOf(p));
  it('no zone ⇒ told the zone is not set (not the lone-rep text); a zone ⇒ allowed, scoped to the zone', async () => {
    await expect(ch().list(u('T0'), 'camp1', {})).rejects.toThrow(ZONE_NOT_SET_MESSAGE);
    await expect(ch().list(u('TX'), 'camp1', {})).rejects.toThrow(ZONE_NOT_SET_MESSAGE);
    await expect(ch().list(u('X1', 'SALES_ISR'), 'camp1', {})).rejects.toThrow(LONE_REP_MESSAGE);
    const p = makePrisma();
    p.scratchCampaign.findFirst = jest.fn(async () => ({ id: 'camp1', name: 'Diwali', code: 'DIW', cardPrefix: 'PL' }));
    const out = await ch(p).list(u('T1'), 'camp1', {});
    expect(out.scope).toBe('team');
    // The card search SQL carries exactly the zone ids (+ the ZTMSE) — never N / Z2 / X2 / T2.
    const sql = JSON.stringify(p.$queryRaw.mock.calls[0]);
    for (const id of ['T1', 'Z1', 'A1', 'X1', 'R1']) expect(sql).toContain(`"${id}"`);
    for (const id of ['"N"', '"Z2"', '"X2"', '"T2"']) expect(sql).not.toContain(id);
  });
  it("a ZTMSE is shown with the client's name for the level (\"ZTMSE\"); rungs keep their rung label", () => {
    const svc: any = ch();
    expect(svc.personRef(T, row(byId.get('T1')!))).toMatchObject({ levelCode: 'ZONAL', levelLabel: 'ZTMSE' });
    expect(svc.personRef(T, row(byId.get('Z1')!))).toMatchObject({ levelCode: 'ZNM', levelLabel: 'ZNM' });
    expect(svc.personRef('bajaj', row(byId.get('Z1')!))).toMatchObject({ levelLabel: 'ZH' });
  });
  it('who-did-it: another ZTMSE (or a ZONAL_ADMIN login with no position) is "Outside your team" for a zone viewer', async () => {
    const p = makePrisma();
    p.user.findMany = jest.fn(async () => [
      { id: 'u-T2', name: 'Name T2', role: 'ZONAL_ADMIN', clientId: T },
      { id: 'u-ghost', name: 'Ghost', role: 'ZONAL_ADMIN', clientId: T },
      { id: 'u-T1', name: 'Name T1', role: 'ZONAL_ADMIN', clientId: T },
    ]);
    p.salesUser.findMany = jest.fn(async ({ where }: any) => (where.userId?.in ? PEOPLE.filter((x) => where.userId.in.includes(x.user)).map(row) : []));
    const label = await (ch(p) as any).actorLabeller(T, ['u-T2', 'u-ghost', 'u-T1'], new Set(['T1', 'Z1', 'A1', 'X1']));
    expect(label('u-T2')).toBe('Outside your team');
    expect(label('u-ghost')).toBe('Outside your team');
    expect(label('u-T1')).toBe('Name T1 (E-T1) · ZTMSE');
  });
});
