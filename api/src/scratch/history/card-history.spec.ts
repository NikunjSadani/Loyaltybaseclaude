/**
 * Card History — pure rules (stage, per-card route through a retrieval's hop groups, trail order, masking) and the
 * service with a mocked Prisma: SALES scope = their team incl. removed reps and PAST holders (hop touch), a rep with
 * nobody below → 403, tenant isolation (every read carries the JWT clientId; another tenant's campaign / card → 404),
 * SALES never get an unrevealed amount / HO remark / failure reason.
 * Run: npx jest src/scratch/history --maxWorkers=2
 */
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { planRetrieval } from '../allocation/allocation.rules';
import { ScratchReportsService } from '../reports/scratch-reports.service';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';
import { buildTrail, MoveIn, routesOf, stageOf, TrailCardIn, TrailContext, visibleAmount } from './card-history.rules';
import { CARD_HISTORY_PEOPLE_MAX, CARD_NOT_FOUND_MESSAGE, isRealDay, LONE_REP_MESSAGE, payoutHistoryOf, ScratchCardHistoryService, STAGE_SQL } from './card-history.service';

/* eslint-disable @typescript-eslint/no-explicit-any */

const T = 'pladisindia';
const t0 = new Date('2026-12-01T05:00:00.000Z').getTime();
const at = (min: number) => new Date(t0 + min * 60_000);

// ── rules ─────────────────────────────────────────────────────────────────────────────────────────────────────

describe('stageOf', () => {
  const base = { status: 'IN_POOL', revealedAt: null, approvalStatus: null, payoutStatus: 'NONE' };
  it.each([
    [base, 'IN_POOL'],
    [{ ...base, status: 'HELD' }, 'HELD'],
    [{ ...base, status: 'ISSUED', approvalStatus: 'PENDING' }, 'WITH_OUTLET'],
    [{ ...base, status: 'ISSUED', revealedAt: at(1), approvalStatus: 'PENDING' }, 'SCRATCHED'],
    [{ ...base, status: 'ISSUED', revealedAt: at(1), approvalStatus: 'APPROVED', payoutStatus: 'EXPORTED' }, 'APPROVED'],
    [{ ...base, status: 'ISSUED', revealedAt: at(1), approvalStatus: 'REJECTED' }, 'REJECTED'],
    [{ ...base, status: 'ISSUED', revealedAt: at(1), approvalStatus: 'APPROVED', payoutStatus: 'PAID' }, 'PAID'],
    [{ ...base, status: 'ISSUED', revealedAt: at(1), approvalStatus: 'APPROVED', payoutStatus: 'FAILED' }, 'PAYMENT_FAILED'],
  ] as const)('%j → %s', (c, s) => expect(stageOf(c as any)).toBe(s));

  it('the SQL filter exists for every stage', () => {
    for (const s of ['IN_POOL', 'HELD', 'WITH_OUTLET', 'SCRATCHED', 'APPROVED', 'REJECTED', 'PAID', 'PAYMENT_FAILED'] as const) {
      expect(typeof STAGE_SQL[s].sql).toBe('string');
    }
  });
});

const hopsOf = (spec: Array<{ from: string | null; to: string | null; kind?: 'ALLOCATE' | 'RETRIEVE' }>, kind: 'ALLOCATE' | 'RETRIEVE') =>
  spec.map((h, i) => ({ seq: i + 1, kind: h.kind ?? kind, fromSalesUserId: h.from, toSalesUserId: h.to }));
const move = (id: string, kind: 'ALLOCATE' | 'RETRIEVE', min: number, from: string | null, to: string | null, hops: any[]): MoveIn => ({
  id,
  kind,
  createdAt: at(min),
  actorUserId: 'u-ho',
  fromSalesUserId: from,
  toSalesUserId: to,
  hops,
});

describe('routesOf — which hops THIS card took', () => {
  it('pool allocation: the whole chain; a manager allocation extends the path', () => {
    const r = routesOf([
      move('m1', 'ALLOCATE', 1, null, 'S', hopsOf([{ from: null, to: 'N' }, { from: 'N', to: 'A' }, { from: 'A', to: 'S' }], 'ALLOCATE')),
      move('m2', 'ALLOCATE', 2, 'S', 'X', hopsOf([{ from: 'S', to: 'X' }], 'ALLOCATE')),
    ]);
    expect(r).toEqual([
      { moveId: 'm1', stops: [null, 'N', 'A', 'S'], known: true },
      { moveId: 'm2', stops: ['S', 'X'], known: true },
    ]);
  });

  it('a retrieval with TWO stored hop groups: each card gets the group that fits its own path (real planRetrieval output)', () => {
    // Card 1 came N → A → S → X; card 2 came N → B → S2 → X? No — both are held by X but via different managers.
    const edges = [
      { id: 'N', reportingToId: null, deletedAt: null },
      { id: 'A', reportingToId: 'N', deletedAt: null },
      { id: 'S', reportingToId: 'A', deletedAt: null },
      { id: 'X', reportingToId: 'S', deletedAt: null },
    ];
    const plan = planRetrieval({ kind: 'POOL' }, 'X', [
      { id: 'c1', cardNumber: 'PL-1', allocPath: ['N', 'A', 'S', 'X'], allocFromPool: true },
      { id: 'c2', cardNumber: 'PL-2', allocPath: ['S', 'X'], allocFromPool: false },
    ], edges);
    const retrieveHops = plan.hops.map((h, i) => ({ seq: i + 1, kind: h.kind ?? 'RETRIEVE', fromSalesUserId: h.from, toSalesUserId: h.to }));
    const c1 = routesOf([
      move('a1', 'ALLOCATE', 1, null, 'X', hopsOf([{ from: null, to: 'N' }, { from: 'N', to: 'A' }, { from: 'A', to: 'S' }, { from: 'S', to: 'X' }], 'ALLOCATE')),
      move('r1', 'RETRIEVE', 2, 'X', null, retrieveHops),
    ]);
    expect(c1[1]).toEqual({ moveId: 'r1', stops: ['X', 'S', 'A', 'N', null], known: true });
    // Card 2's provenance (legacy, not from the pool: path [S, X]) — a manager allocation without a pool hop first.
    const c2 = routesOf([
      { ...move('a0', 'ALLOCATE', 0, null, 'S', hopsOf([{ from: null, to: 'S' }], 'ALLOCATE')) },
      move('a2', 'ALLOCATE', 1, 'S', 'X', hopsOf([{ from: 'S', to: 'X' }], 'ALLOCATE')),
      move('r1', 'RETRIEVE', 2, 'X', null, retrieveHops),
    ]);
    expect(c2[2].known).toBe(true);
    expect(c2[2].stops[0]).toBe('X');
    expect(c2[2].stops).not.toContain('A');
  });

  it('hops that fit no stored path → route unknown, only the move from → to (never guessed)', () => {
    const r = routesOf([
      move('r1', 'RETRIEVE', 1, 'X', 'S', [
        ...hopsOf([{ from: 'X', to: 'Q' }], 'RETRIEVE'),
        ...hopsOf([{ from: 'X', to: 'P' }], 'RETRIEVE').map((h) => ({ ...h, seq: 2 })),
      ]),
    ]);
    expect(r).toEqual([{ moveId: 'r1', stops: ['X', 'S'], known: false }]);
  });
});

describe('visibleAmount (D1′ scope)', () => {
  it('SALES: hidden until scratched; HO: always', () => {
    expect(visibleAmount(5000n, false, false)).toEqual({ amountPaise: null, amountHidden: true });
    expect(visibleAmount(5000n, true, false)).toEqual({ amountPaise: '5000', amountHidden: false });
    expect(visibleAmount(5000n, false, true)).toEqual({ amountPaise: '5000', amountHidden: false });
  });
});

const trailCard = (over: Partial<TrailCardIn> = {}): TrailCardIn => ({
  id: 'c1',
  createdAt: at(0),
  amountPaise: 7_700n,
  revealedAt: null,
  approvalStatus: 'PENDING',
  approvedAt: null,
  approvedById: null,
  approvalRemark: null,
  approvalSubRemark: null,
  payoutStatus: 'NONE',
  utr: null,
  paidAt: null,
  payoutFailureReason: null,
  payoutUpdatedById: null,
  updatedAt: at(50),
  stockBatch: { createdAt: at(0), createdById: 'u-gifsy', source: 'FORM', fileName: null },
  redemption: {
    ref: 'SC-DIW-000001',
    createdAt: at(10),
    redeemedByUserId: 'u-X',
    redeemedBySalesUserId: 'X',
    firstOpenedAt: at(11),
    upiCapturedAt: at(12),
    outlet: { outletCode: '123456', name: 'Sharma Stores' },
  },
  exportLines: [],
  ...over,
});
const ctxOf = (internal: boolean, team: Set<string> | null = null): TrailContext => ({
  internal,
  campaignCode: 'DIW',
  team,
  person: (id) => (id ? { id, name: `P-${id}`, employeeCode: null, levelCode: null, levelLabel: null, removed: false } : null),
  actor: (id) => (id ? `U-${id}` : null),
});

describe('buildTrail', () => {
  const moves = [
    move('m2', 'ALLOCATE', 5, 'S', 'X', hopsOf([{ from: 'S', to: 'X' }], 'ALLOCATE')),
    move('m1', 'ALLOCATE', 1, null, 'S', hopsOf([{ from: null, to: 'N' }, { from: 'N', to: 'S' }], 'ALLOCATE')),
  ];
  it('is in time order: created → allocations → redeemed → opened → UPI → scratched → decision → file → paid', () => {
    const card = trailCard({
      revealedAt: at(13),
      approvalStatus: 'APPROVED',
      approvedAt: at(20),
      approvedById: 'u-ho',
      approvalRemark: 'ok',
      payoutStatus: 'PAID',
      utr: 'UTR1',
      paidAt: at(29),
      payoutUpdatedById: 'u-gifsy',
      exportLines: [{ createdAt: at(25), outcome: 'PAID', outcomeAt: at(30), utr: 'UTR1', export: { seq: 3, createdById: 'u-gifsy' } }],
    });
    const t = buildTrail(card, moves, ctxOf(true));
    expect(t.map((e) => e.type)).toEqual(['CREATED', 'ALLOCATED', 'ALLOCATED', 'REDEEMED', 'LINK_OPENED', 'UPI_GIVEN', 'SCRATCHED', 'APPROVED', 'PAYMENT_FILE', 'PAID']);
    expect(t[1].route?.map((p) => p?.id ?? null)).toEqual([null, 'N', 'S']);
    expect(t[2]).toMatchObject({ from: { id: 'S' }, to: { id: 'X' }, by: 'U-u-ho' });
    expect(t[8]).toMatchObject({ file: 'PAY-DIW-3', by: 'U-u-gifsy' });
    expect(t[9]).toMatchObject({ utr: 'UTR1', paidOn: at(29) });
    expect(t[7].remark).toBe('ok');
  });

  it('SALES: no unrevealed amount, no HO remark, no failure reason', () => {
    const sales = buildTrail(
      trailCard({ approvalStatus: 'REJECTED', approvedAt: at(20), approvalRemark: 'duplicate outlet', payoutStatus: 'NONE' }),
      [],
      ctxOf(false),
    );
    const red = sales.find((e) => e.type === 'REDEEMED')!;
    expect(red).toMatchObject({ amountPaise: null, amountHidden: true });
    expect(sales.find((e) => e.type === 'REJECTED')!.remark).toBeNull();
    expect(JSON.stringify(sales, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))).not.toMatch(/7700|duplicate outlet/);
    const failed = buildTrail(trailCard({ revealedAt: at(13), payoutStatus: 'FAILED', payoutFailureReason: 'Bad UPI' }), [], ctxOf(false));
    expect(failed.find((e) => e.type === 'PAYMENT_FAILED')!.reason).toBeNull();
    expect(failed.find((e) => e.type === 'SCRATCHED')!.amountPaise).toBe('7700');
    const ho = buildTrail(trailCard({ revealedAt: at(13), payoutStatus: 'FAILED', payoutFailureReason: 'Bad UPI' }), [], ctxOf(true));
    expect(ho.find((e) => e.type === 'PAYMENT_FAILED')!.reason).toBe('Bad UPI');
    expect(ho.find((e) => e.type === 'REDEEMED')!.amountPaise).toBe('7700');
  });
});

// ── service ───────────────────────────────────────────────────────────────────────────────────────────────────

const u = (role: string, extra: Partial<JwtPayload> = {}): JwtPayload => ({ sub: `u-${role}`, role, clientId: T, phone: '', name: role, ...extra });
const PEOPLE = [
  { id: 'su-N', reportingToId: null, deletedAt: null },
  { id: 'su-A', reportingToId: 'su-N', deletedAt: null },
  { id: 'su-S', reportingToId: 'su-A', deletedAt: null },
  { id: 'su-X', reportingToId: 'su-S', deletedAt: null },
  { id: 'su-R', reportingToId: 'su-S', deletedAt: new Date('2026-11-01') }, // removed rep (past holder)
  { id: 'su-B', reportingToId: 'su-N', deletedAt: null }, // another branch
].map((p) => ({ ...p, userId: `u-${p.id}`, isActive: true, employeeCode: `E-${p.id}`, user: { name: `Person ${p.id}` }, hierarchyLevel: { code: 'L', name: 'L' } }));
const ME: Record<string, string> = { 'u-SALES_HO': 'su-N', 'u-SALES_SO': 'su-S', 'u-SALES_ISR': 'su-X' };
const CAMPAIGN = { id: 'camp1', name: 'Diwali', code: 'DIW', cardPrefix: 'DIW', redemptionOn: true, startsAt: at(-1000), endsAt: at(100_000) };

const cardRow = (over: Record<string, any> = {}) => ({
  id: 'c1',
  cardNumber: 'DIW-AAAA1111',
  status: 'ISSUED',
  amountPaise: 7_700n,
  revealedAt: null,
  approvalStatus: 'PENDING',
  payoutStatus: 'NONE',
  createdAt: at(0),
  updatedAt: at(10),
  club: { id: 'club1', name: 'Gold' },
  holder: null,
  holderSalesUserId: null,
  clubId: 'club1',
  approvedAt: null,
  approvedById: null,
  approvalRemark: null,
  approvalSubRemark: null,
  utr: null,
  paidAt: null,
  payoutFailureReason: null,
  payoutUpdatedById: null,
  stockBatch: { createdAt: at(0), createdById: 'u-gifsy', source: 'FORM', fileName: null },
  redemption: {
    ref: 'SC-DIW-000001',
    createdAt: at(10),
    redeemedByUserId: 'u-su-X',
    redeemedBySalesUserId: 'su-X',
    firstOpenedAt: null,
    upiCapturedAt: null,
    outlet: { outletCode: '123456', name: 'Sharma Stores' },
  },
  exportLines: [],
  ...over,
});

function makePrisma(opts: { pageIds?: string[]; inScope?: boolean; card?: any; peopleMatch?: number; actionRows?: any[]; audits?: any[] } = {}) {
  const card = opts.card ?? cardRow();
  return {
    salesUser: {
      findFirst: jest.fn(async ({ where }: any) => {
        const id = ME[where.userId];
        if (!id || where.clientId !== T) return null;
        const p = PEOPLE.find((x) => x.id === id)!;
        return { id, employeeCode: p.employeeCode, user: p.user, hierarchyLevel: p.hierarchyLevel };
      }),
      findMany: jest.fn(async ({ where, take }: any) => {
        if (where.clientId !== T) return [];
        if (where.OR) return Array.from({ length: Math.min(opts.peopleMatch ?? 1, take ?? 1e9) }, (_, i) => ({ id: `match-${i}` }));
        if (where.userId?.in) return PEOPLE.filter((p) => where.userId.in.includes(p.userId));
        return where.id?.in ? PEOPLE.filter((p) => where.id.in.includes(p.id)) : PEOPLE;
      }),
    },
    scratchCampaign: { findFirst: jest.fn(async ({ where }: any) => (where.id === CAMPAIGN.id && where.clientId === T ? CAMPAIGN : null)) },
    scratchCard: {
      findMany: jest.fn(async ({ where }: any) => (where.clientId === T ? [card].filter((c) => where.id.in.includes(c.id)) : [])),
      findFirst: jest.fn(async ({ where }: any) => (where.clientId === T && where.id === card.id && where.campaignId === 'camp1' ? card : null)),
    },
    scratchAllocation: {
      findMany: jest.fn(async () => [
        { id: 'm1', kind: 'ALLOCATE', createdAt: at(1), actorUserId: 'u-ho', fromSalesUserId: null, toSalesUserId: 'su-R', hops: hopsOf([{ from: null, to: 'su-N' }, { from: 'su-N', to: 'su-A' }, { from: 'su-A', to: 'su-S' }, { from: 'su-S', to: 'su-R' }], 'ALLOCATE') },
        { id: 'm2', kind: 'RETRIEVE', createdAt: at(2), actorUserId: 'u-ho', fromSalesUserId: 'su-R', toSalesUserId: null, hops: hopsOf([{ from: 'su-R', to: 'su-S' }, { from: 'su-S', to: 'su-A' }, { from: 'su-A', to: 'su-N' }, { from: 'su-N', to: null }], 'RETRIEVE') },
      ]),
    },
    user: {
      findMany: jest.fn(async ({ where }: any) =>
        where.name
          ? []
          : [
              { id: 'u-ho', name: 'Hema', role: 'CLIENT_ADMIN', clientId: T },
              { id: 'u-gifsy', name: 'Gita', role: 'GIFSY_ADMIN', clientId: 'gifsy' },
              ...PEOPLE.map((x) => ({ id: x.userId, name: x.user.name, role: 'SALES_ASM', clientId: T })),
            ].filter((x) => !where.id?.in || where.id.in.includes(x.id)),
      ),
    },
    client: { findUnique: jest.fn(async () => ({ features: { scratchCards: true }, status: 'ACTIVE' })) },
    auditLog: { findMany: jest.fn(async () => opts.audits ?? []) },
    scratchRedemptionChange: { findMany: jest.fn(async () => (opts as { changes?: unknown[] }).changes ?? []) },
    scratchClub: { findMany: jest.fn(async ({ where }: any) => (where.clientId === T ? [{ id: 'club1', name: 'Gold' }] : [])) },
    $queryRaw: jest.fn(async (strings: TemplateStringsArray, ...vals: unknown[]) => {
      const sql = Prisma.sql(strings, ...vals);
      const text = sql.sql;
      if (text.includes('ORDER BY x.at DESC')) return opts.actionRows ?? [];
      if (text.includes('COUNT(*)')) return [{ n: (opts.pageIds ?? ['c1']).length }];
      if (text.includes('c.id = ')) return opts.inScope === false ? [] : [{ id: card.id }];
      return (opts.pageIds ?? ['c1']).map((id) => ({ id }));
    }),
  } as any;
}
const svcOf = (p = makePrisma()) => new ScratchCardHistoryService(p, new ScratchReportsService(p, { removedHolders: jest.fn() } as any));
const sqlOf = (p: any, i = 0) => { const [s, ...v] = p.$queryRaw.mock.calls[i]; return Prisma.sql(s, ...v); };

describe('ScratchCardHistoryService — who may open it', () => {
  it('a rep with nobody below them → 403 in plain words, nothing read', async () => {
    const p = makePrisma();
    const err = await svcOf(p).list(u('SALES_ISR'), 'camp1', {}).catch((e) => e);
    expect(err).toBeInstanceOf(ForbiddenException);
    expect(err.message).toBe(LONE_REP_MESSAGE);
    expect(p.$queryRaw).not.toHaveBeenCalled();
  });

  it('"Hide the tier" ON: a SALES_ISR is refused even with a team below them (card history is built on clubs)', async () => {
    const p = makePrisma() as any;
    p.client = { findUnique: jest.fn(async () => ({ features: { scratchCards: true, scratchHideTier: true } })) };
    // su-S has a team; give that login the ISR role to prove the tier rule, not the lone-rep rule, refuses it.
    const err = await svcOf(p).list({ ...u('SALES_SO'), role: 'SALES_ISR' }, 'camp1', {}).catch((e) => e);
    expect(err).toBeInstanceOf(ForbiddenException);
    expect(err.message).toBe('Card tiers are not shown on your login — ask your manager.');
    expect(p.$queryRaw).not.toHaveBeenCalled();
  });

  it('un-assumed Gifsy / unknown roles are refused by the viewer', async () => {
    await expect(svcOf().list(u('GIFSY_ADMIN'), 'camp1', {})).rejects.toBeInstanceOf(ForbiddenException);
    await expect(svcOf().list(u('GIFSY_STAFF', { assumed: true }), 'camp1', {})).rejects.toBeInstanceOf(ForbiddenException);
  });
});

describe('ScratchCardHistoryService — SALES scope (own team incl. removed reps + past holders)', () => {
  it('the search is limited to cards that touched the team: holder, stored path, redeemed by, or ANY hop from / to the team', async () => {
    const p = makePrisma();
    const out = await svcOf(p).list(u('SALES_SO'), 'camp1', {});
    const sql = sqlOf(p);
    expect(sql.sql).toContain('"holderSalesUserId" = ANY');
    expect(sql.sql).toContain('"allocPath" &&');
    expect(sql.sql).toContain('"redeemedBySalesUserId" = ANY');
    expect(sql.sql).toContain('scratch_allocation_hops');
    expect(sql.sql).toMatch(/h\."fromSalesUserId" = ANY\(.+\) OR h\."toSalesUserId" = ANY/);
    const team = sql.values.find((x) => Array.isArray(x)) as string[];
    expect(new Set(team)).toEqual(new Set(['su-S', 'su-X', 'su-R'])); // removed rep R included; manager A / other branch B not
    expect(out.scope).toBe('team');
  });

  it('a card outside the team → the same 404 as "no such card" (nothing about it leaks)', async () => {
    const p = makePrisma({ inScope: false });
    const err = await svcOf(p).detail(u('SALES_SO'), 'camp1', 'c1').catch((e) => e);
    expect(err).toBeInstanceOf(NotFoundException);
    expect(err.message).toBe(CARD_NOT_FOUND_MESSAGE);
    expect(p.scratchAllocation.findMany).not.toHaveBeenCalled();
  });

  it('a card retrieved AWAY from a (removed) team member still opens, with its full trail', async () => {
    const p = makePrisma({ card: cardRow({ status: 'IN_POOL', redemption: null, amountPaise: null, approvalStatus: null }) });
    const out = await svcOf(p).detail(u('SALES_SO'), 'camp1', 'c1');
    const scopeSql = sqlOf(p);
    expect(scopeSql.sql).toContain('scratch_allocation_hops');
    expect(out.trail.map((e) => e.type)).toEqual(['CREATED', 'ALLOCATED', 'RETRIEVED']);
    // managers ABOVE the viewer are outside their team — shown as "Outside your team", never by name
    expect(out.trail[1].route?.map((x) => (x ? (x.outside ? 'OUTSIDE' : x.id) : null))).toEqual([null, 'OUTSIDE', 'OUTSIDE', 'su-S', 'su-R']);
    expect(JSON.stringify(out.trail)).not.toMatch(/su-N|su-A/);
    expect(out.trail[1].to).toMatchObject({ id: 'su-R', removed: true });
    expect(out.trail[2]).toMatchObject({ from: { id: 'su-R' }, to: null, routeKnown: true, by: 'Hema (head office)' });
    expect(out.trail[0].by).toBe('Gifsy (Gita)');
    expect(out.card.stage).toBe('IN_POOL');
  });

  it('HO: brand-wide — no team filter in the SQL', async () => {
    const p = makePrisma();
    await svcOf(p).list(u('CLIENT_ADMIN'), 'camp1', {});
    expect(sqlOf(p).sql).not.toContain('scratch_allocation_hops');
  });
});

describe('ScratchCardHistoryService — masking', () => {
  it('SALES: an unrevealed amount never leaves the API (list + detail); HO / MIS / Gifsy see it', async () => {
    const sales = await svcOf().list(u('SALES_SO'), 'camp1', {});
    expect(sales.items[0]).toMatchObject({ amountPaise: null, amountHidden: true, stage: 'WITH_OUTLET', outlet: { code: '123456' }, ref: 'SC-DIW-000001' });
    const detail = await svcOf().detail(u('SALES_SO'), 'camp1', 'c1');
    expect(JSON.stringify(detail, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))).not.toContain('7700');
    for (const [role, extra] of [['CLIENT_ADMIN', {}], ['MIS_USER', {}], ['GIFSY_ADMIN', { assumed: true }]] as const) {
      const out = await svcOf().list(u(role, extra), 'camp1', {});
      expect(out.items[0].amountPaise).toBe('7700');
      expect(out.seesAmounts).toBe(true);
    }
  });

  it('SALES: once scratched the amount shows', async () => {
    const p = makePrisma({ card: cardRow({ revealedAt: at(12) }) });
    const out = await svcOf(p).list(u('SALES_SO'), 'camp1', {});
    expect(out.items[0]).toMatchObject({ amountPaise: '7700', amountHidden: false, stage: 'SCRATCHED' });
  });
});

describe('ScratchCardHistoryService — tenant isolation', () => {
  it("another tenant's campaign → 404; every read carries the JWT clientId", async () => {
    const p = makePrisma();
    await expect(svcOf(p).list(u('CLIENT_ADMIN', { clientId: 'other' }), 'camp1', {})).rejects.toBeInstanceOf(NotFoundException);
    const q = makePrisma();
    await svcOf(q).detail(u('CLIENT_ADMIN'), 'camp1', 'c1');
    expect(q.scratchCard.findFirst.mock.calls[0][0].where).toMatchObject({ id: 'c1', clientId: T, campaignId: 'camp1' });
    expect(q.scratchAllocation.findMany.mock.calls[0][0].where).toMatchObject({ clientId: T, campaignId: 'camp1', clubId: 'club1', cardIds: { has: 'c1' } });
    // names: only this tenant's users or Gifsy admins
    expect(q.user.findMany.mock.calls[0][0].where.OR).toEqual([{ clientId: T }, { role: 'GIFSY_ADMIN' }]);
    expect(q.salesUser.findMany.mock.calls.every((c: any) => c[0].where.clientId === T)).toBe(true);
    const listSql = makePrisma();
    await svcOf(listSql).list(u('CLIENT_ADMIN'), 'camp1', {});
    expect(sqlOf(listSql).values).toEqual(expect.arrayContaining([T, 'camp1']));
  });

  it("a card id of another campaign / tenant → 404", async () => {
    await expect(svcOf().detail(u('CLIENT_ADMIN'), 'camp1', 'nope')).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('ScratchCardHistoryService — search + paging', () => {
  it('text search covers card number, ref, outlet and the people it touched; filters + keyset cursor reach the SQL', async () => {
    const p = makePrisma();
    await svcOf(p).list(u('CLIENT_ADMIN'), 'camp1', { q: 'asha', clubId: 'club1', stage: 'HELD', cursor: 'DIW-AAAA0000', limit: 10 });
    const sql = sqlOf(p);
    expect(sql.sql).toContain('"cardNumber" ILIKE');
    expect(sql.sql).toContain('r.ref ILIKE');
    expect(sql.sql).toContain('o."outletCode" ILIKE');
    expect(sql.sql).toContain('scratch_allocation_hops'); // the matching person's cards
    expect(sql.sql).toContain('"cardNumber" > ');
    expect(sql.values).toEqual(expect.arrayContaining(['%asha%', 'club1', 'DIW-AAAA0000', 11]));
  });

  it('too many people match → 400 asking to type more (never silently cut)', async () => {
    const p = makePrisma({ peopleMatch: CARD_HISTORY_PEOPLE_MAX + 5 });
    await expect(svcOf(p).list(u('CLIENT_ADMIN'), 'camp1', { q: 'a' })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('nextCursor = the last card number when there is another page', async () => {
    const p = makePrisma({ pageIds: ['c1', 'c2'] });
    const out = await svcOf(p).list(u('CLIENT_ADMIN'), 'camp1', { limit: 1 });
    expect(out.items).toHaveLength(1);
    expect(out.nextCursor).toBe('DIW-AAAA1111');
    expect(out.total).toBe(2);
  });
});

// ── audit S1 + owner decision A ───────────────────────────────────────────────────────────────────────────────

describe('owner decision A — SALES never see what happened in another team', () => {
  // H was under SO1 (team = SO1 + X1 today), then moved under SO2. ASM A is above both.
  const team = new Set(['SO1', 'X1']);
  const k1Alloc = move('a1', 'ALLOCATE', 1, null, 'H', hopsOf([{ from: null, to: 'N' }, { from: 'N', to: 'A' }, { from: 'A', to: 'SO1' }, { from: 'SO1', to: 'H' }], 'ALLOCATE'));
  const k2Alloc = move('a2', 'ALLOCATE', 1, null, 'H', hopsOf([{ from: null, to: 'N' }, { from: 'N', to: 'A' }, { from: 'A', to: 'SO2' }, { from: 'SO2', to: 'H' }], 'ALLOCATE'));
  // ONE retrieval by A of both cards: two stored hop groups (H→SO1→A and H→SO2→A).
  const both = move('r1', 'RETRIEVE', 5, 'H', 'A', [
    ...hopsOf([{ from: 'H', to: 'SO1' }, { from: 'SO1', to: 'A' }], 'RETRIEVE'),
    ...hopsOf([{ from: 'H', to: 'SO2' }, { from: 'SO2', to: 'A' }], 'RETRIEVE').map((h) => ({ ...h, seq: h.seq + 2 })),
  ]);
  const bare = trailCard({ redemption: null, approvalStatus: null });

  it('moved-holder: the SO1 card shows its SO1 steps; the SO2 card in the SAME retrieval never leaks into SO1 (S1)', () => {
    const k1 = buildTrail(bare, [k1Alloc, both], ctxOf(false, team));
    expect(k1.map((e) => e.type)).toEqual(['CREATED', 'ALLOCATED', 'RETRIEVED']);
    expect(k1[2].route?.map((p) => (p ? (p.outside ? 'OUTSIDE' : p.id) : null))).toEqual(['OUTSIDE', 'SO1', 'OUTSIDE']);
    const k2 = buildTrail(bare, [k2Alloc, both], ctxOf(false, team));
    expect(k2.map((e) => e.type)).toEqual(['CREATED', 'OUTSIDE_TEAM']);
    expect(k2[1]).toMatchObject({ outsideKind: 'BEFORE', noTime: true });
    // B1: the step carries no time of its own — only the previous visible step's (card created at t0)
    expect(k2[1].at).toEqual(bare.stockBatch.createdAt);
    expect(JSON.stringify(k2)).not.toMatch(/SO2|"H"/);
  });

  it('once the card leaves the team: ONE "moved to another team" step (no outlet, amount, approval, payment); in-team steps show again if it comes back', () => {
    const redeemedElsewhere = trailCard({
      redemption: { ...trailCard().redemption!, redeemedBySalesUserId: 'B' },
      revealedAt: at(13),
      approvalStatus: 'APPROVED',
      approvedAt: at(20),
      payoutStatus: 'PAID',
      paidAt: at(29),
      utr: 'UTRX',
    });
    const t = buildTrail(
      redeemedElsewhere,
      [move('a1', 'ALLOCATE', 1, 'SO1', 'X1', hopsOf([{ from: 'SO1', to: 'X1' }], 'ALLOCATE')), move('r1', 'RETRIEVE', 2, 'X1', 'B', hopsOf([{ from: 'X1', to: 'B' }], 'RETRIEVE')), move('a2', 'ALLOCATE', 3, 'B', 'B2', hopsOf([{ from: 'B', to: 'B2' }], 'ALLOCATE'))],
      ctxOf(true, team),
    );
    expect(t.map((e) => e.type)).toEqual(['CREATED', 'ALLOCATED', 'RETRIEVED', 'OUTSIDE_TEAM']);
    expect(t[3]).toMatchObject({ outsideKind: 'OTHER_TEAM', noTime: true });
    // B1: NOT the time another team acted (minute 3) — the last visible step's (minute 2)
    expect(t[3].at).toEqual(at(2));
    expect(t[2].to).toMatchObject({ outside: true, name: 'Outside your team' });
    expect(JSON.stringify(t)).not.toMatch(/UTRX|Sharma|SC-DIW|"B2"|7700/);

    const back = buildTrail(
      bare,
      [
        move('a1', 'ALLOCATE', 1, 'SO1', 'X1', hopsOf([{ from: 'SO1', to: 'X1' }], 'ALLOCATE')),
        move('r1', 'RETRIEVE', 2, 'X1', 'B', hopsOf([{ from: 'X1', to: 'B' }], 'RETRIEVE')),
        move('a2', 'ALLOCATE', 3, 'B', 'B2', hopsOf([{ from: 'B', to: 'B2' }], 'ALLOCATE')),
        move('r2', 'RETRIEVE', 4, 'B2', 'B', hopsOf([{ from: 'B2', to: 'B' }], 'RETRIEVE')),
        move('a3', 'ALLOCATE', 5, 'SO1', 'X1', hopsOf([{ from: 'SO1', to: 'X1' }], 'ALLOCATE')),
      ],
      ctxOf(false, team),
    );
    expect(back.map((e) => e.type)).toEqual(['CREATED', 'ALLOCATED', 'RETRIEVED', 'OUTSIDE_TEAM', 'ALLOCATED']);
  });

  it('HO / Gifsy / MIS (team = null): nothing is folded or masked', () => {
    const t = buildTrail(bare, [k2Alloc, both], ctxOf(true, null));
    expect(t.map((e) => e.type)).toEqual(['CREATED', 'ALLOCATED', 'RETRIEVED']);
    expect(t[2].route?.map((p) => p?.id ?? null)).toEqual(['H', 'SO2', 'A']);
  });

  it('list row of a card now with another team: "With another team" and nothing else', async () => {
    const p = makePrisma({ card: cardRow({ redemption: { ...cardRow().redemption, redeemedBySalesUserId: 'su-B' }, revealedAt: at(12), approvalStatus: 'APPROVED' }) });
    const out = await svcOf(p).list(u('SALES_SO'), 'camp1', {});
    expect(out.items[0]).toMatchObject({ stage: 'OTHER_TEAM', otherTeam: true, holder: null, outlet: null, ref: null, amountPaise: null, status: null, lastChangedAt: null });
    expect(JSON.stringify(out.items[0], (_k, v) => (typeof v === 'bigint' ? v.toString() : v))).not.toMatch(/Sharma|SC-DIW|7700|APPROVED/);
    const ho = await svcOf(p).list(u('CLIENT_ADMIN'), 'camp1', {});
    expect(ho.items[0]).toMatchObject({ stage: 'APPROVED', otherTeam: false, ref: 'SC-DIW-000001' });
  });

  it('S1 in SQL: a RETRIEVE counts only through its holder / receiver; an ALLOCATE through any hop', async () => {
    const p = makePrisma();
    await svcOf(p).list(u('SALES_SO'), 'camp1', {});
    const text = sqlOf(p).sql.replace(/\s+/g, ' ');
    expect(text).toContain(`a."fromSalesUserId" = ANY`);
    expect(text).toContain(`a."toSalesUserId" = ANY`);
    expect(text).toMatch(/a\.kind = 'ALLOCATE' AND EXISTS \( SELECT 1 FROM scratch_allocation_hops h/);
  });

  it('SALES stage filter only matches cards with the team now; SALES ref / outlet search only their own redemptions', async () => {
    const p = makePrisma();
    await svcOf(p).list(u('SALES_SO'), 'camp1', { stage: 'PAID', q: 'Sharma' });
    const text = sqlOf(p).sql.replace(/\s+/g, ' ');
    expect(text).toMatch(/c\.status = 'IN_POOL' OR \(c\.status = 'HELD' AND c\."holderSalesUserId" = ANY/);
    expect(text).toMatch(/o\.name ILIKE \?\) AND r\."redeemedBySalesUserId" = ANY/);
  });
});

describe('search details (audit)', () => {
  it('a card-number search never runs the people search (cannot hit the people cap)', async () => {
    const p = makePrisma({ peopleMatch: CARD_HISTORY_PEOPLE_MAX + 5 });
    await svcOf(p).list(u('CLIENT_ADMIN'), 'camp1', { q: 'DIW-A' });
    await svcOf(p).list(u('CLIENT_ADMIN'), 'camp1', { q: 'diw-aaaa1111' });
    expect(p.salesUser.findMany.mock.calls.some((c: any) => c[0].where.OR)).toBe(false);
  });

  it('total is counted on the first page only', async () => {
    const p = makePrisma();
    const next = await svcOf(p).list(u('CLIENT_ADMIN'), 'camp1', { cursor: 'DIW-AAAA0000' });
    expect(next.total).toBeNull();
    expect(p.$queryRaw.mock.calls.some((c: any) => Prisma.sql(c[0], ...c.slice(1)).sql.includes('COUNT(*)'))).toBe(false);
  });

  it('amountHidden follows maskCards: SALES + unrevealed ⇒ hidden even before a value is drawn', async () => {
    const p = makePrisma({ card: cardRow({ status: 'HELD', holderSalesUserId: 'su-X', holder: PEOPLE[3], redemption: null, amountPaise: null }) });
    const out = await svcOf(p).list(u('SALES_SO'), 'camp1', {});
    expect(out.items[0]).toMatchObject({ stage: 'HELD', amountPaise: null, amountHidden: true, holder: { id: 'su-X', levelLabel: 'L' } });
  });
});

// ── All actions (owner decision B) ────────────────────────────────────────────────────────────────────────────

const actionRow = (over: Record<string, any> = {}) => ({
  at: at(30), k: 'M:m1:c1', type: 'ALLOCATED', cardId: 'c1', cardNumber: 'DIW-AAAA1111', clubId: 'club1',
  fromId: 'su-A', toId: 'su-X', actorId: 'u-ho', outletCode: null, outletName: null, ref: null, seq: null, utr: null, ...over,
});

describe('GET …/card-history/actions', () => {
  it('HO: every branch, newest first, keyset cursor; rows carry the old columns', async () => {
    const rows = [actionRow(), actionRow({ at: at(20), k: 'R:c1', type: 'REDEEMED', fromId: 'su-X', toId: null, actorId: 'u-su-X', outletCode: '123456', outletName: 'Sharma Stores', ref: 'SC-DIW-000001' })];
    const p = makePrisma({ actionRows: rows });
    const out = await svcOf(p).actions(u('CLIENT_ADMIN'), 'camp1', { limit: 1 });
    const text = sqlOf(p).sql;
    for (const k of ["'CREATED'", 'scratch_allocations a', "'REDEEMED'", "'SCRATCHED'", 'c."approvalStatus"::text AS type', "'PAYMENT_FILE'", 'l."outcomeAt" AS at']) expect(text).toContain(k);
    expect(text).toContain('ORDER BY x.at DESC, x.k DESC');
    expect(out.items).toHaveLength(1);
    expect(out.items[0]).toMatchObject({
      type: 'ALLOCATED',
      card: { cardNumber: 'DIW-AAAA1111' },
      club: { name: 'Gold' },
      from: { kind: 'PERSON', person: { id: 'su-A' } },
      to: { kind: 'PERSON', person: { id: 'su-X' } },
      by: 'Hema (head office)',
    });
    expect(out.nextCursor).toBeTruthy();
    const p2 = makePrisma({ actionRows: [] });
    await svcOf(p2).actions(u('CLIENT_ADMIN'), 'camp1', { cursor: out.nextCursor! });
    const s2 = sqlOf(p2);
    // S2: every part pages itself — index range on its own time column + its own ORDER BY … LIMIT
    expect(s2.sql).toContain(`a."createdAt" <= ? AND (a."createdAt" < ? OR ('M:' || a.id || ':' || c.id)::text < ?)`);
    expect(s2.sql).toMatch(/ORDER BY a\."createdAt" DESC, \('M:' \|\| a\.id \|\| ':' \|\| c\.id\)::text DESC LIMIT \?/);
    expect((s2.sql.match(/LIMIT \?/g) ?? []).length).toBeGreaterThanOrEqual(8);
    expect(s2.values).toEqual(expect.arrayContaining([at(30), 'M:m1:c1']));
  });

  it('SALES: no "card created" branch; every branch limited to the team; people outside shown as "Outside your team"', async () => {
    const p = makePrisma({ actionRows: [actionRow({ fromId: 'su-A', toId: 'su-X', actorId: 'u-su-A' })] });
    const out = await svcOf(p).actions(u('SALES_SO'), 'camp1', {});
    const s = sqlOf(p);
    expect(s.sql).not.toContain("'CREATED'::text AS type");
    expect(s.sql).toMatch(/a\.kind = 'ALLOCATE' AND EXISTS/);
    expect((s.sql.match(/r\."redeemedBySalesUserId" = ANY/g) ?? []).length).toBeGreaterThanOrEqual(5);
    const team = s.values.find((x) => Array.isArray(x)) as string[];
    expect(new Set(team)).toEqual(new Set(['su-S', 'su-X', 'su-R']));
    expect(out.items[0].from).toEqual({ kind: 'PERSON', person: expect.objectContaining({ outside: true, name: 'Outside your team', id: '' }) });
    expect(out.items[0].to).toMatchObject({ kind: 'PERSON', person: { id: 'su-X' } });
    expect(out.items[0].by).toBe('Outside your team');
    expect(out.types).not.toContain('CREATED');
    expect(JSON.stringify(out)).not.toContain('su-A');
  });

  it('a type filter builds only that branch; dates are whole IST days; a bad cursor / reversed dates → 400', async () => {
    const p = makePrisma();
    await svcOf(p).actions(u('CLIENT_ADMIN'), 'camp1', { type: 'PAID', from: '2026-12-01', to: '2026-12-02' });
    const s = sqlOf(p);
    expect(s.sql).not.toContain('scratch_allocations');
    expect(s.sql).not.toContain("'REDEEMED'");
    expect(s.values).toEqual(expect.arrayContaining([new Date('2026-11-30T18:30:00.000Z'), new Date('2026-12-02T18:29:59.999Z')]));
    await expect(svcOf().actions(u('CLIENT_ADMIN'), 'camp1', { cursor: 'nonsense' })).rejects.toBeInstanceOf(BadRequestException);
    await expect(svcOf().actions(u('CLIENT_ADMIN'), 'camp1', { from: '2026-12-05', to: '2026-12-01' })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('SALES asking only for "card created" gets an empty feed without a query; lone rep → 403; other tenant → 404', async () => {
    const p = makePrisma();
    const out = await svcOf(p).actions(u('SALES_SO'), 'camp1', { type: 'CREATED' });
    expect(out.items).toEqual([]);
    expect(p.$queryRaw).not.toHaveBeenCalled();
    await expect(svcOf().actions(u('SALES_ISR'), 'camp1', {})).rejects.toBeInstanceOf(ForbiddenException);
    await expect(svcOf().actions(u('CLIENT_ADMIN', { clientId: 'other' }), 'camp1', {})).rejects.toBeInstanceOf(NotFoundException);
  });

  it('person filter: the people it touched OR who performed it', async () => {
    const p = makePrisma();
    await svcOf(p).actions(u('CLIENT_ADMIN'), 'camp1', { person: 'Ravi' });
    const text = sqlOf(p).sql;
    expect(text).toContain('a."actorUserId" = ANY');
    expect(text).toContain('b."createdById" = ANY');
  });
});

// ── round-2 audit ─────────────────────────────────────────────────────────────────────────────────────────────

describe('S1 — the full payout history (bank return, failed → paid correction)', () => {
  const audit = (min: number, source: string, nv: any, ov: any = {}) => ({
    createdAt: at(min), actorId: 'u-gifsy', oldValues: ov, newValues: nv, metadata: { clientId: T, source, exportCode: 'PAY-DIW-3' },
  });
  const paid = audit(30, 'payout-import', { payoutStatus: 'PAID', utr: 'UTR1', paidDay: '2026-12-01' }, { payoutStatus: 'EXPORTED' });
  const returned = audit(40, 'payout-import:bank-return', { payoutStatus: 'FAILED', utr: null, reason: 'Account closed', bankReturn: true }, { payoutStatus: 'PAID', utr: 'UTR1', returnedUtr: 'UTR1' });
  const failed = audit(50, 'payout-import', { payoutStatus: 'FAILED', reason: 'Bad UPI' }, { payoutStatus: 'EXPORTED' });
  const corrected = audit(60, 'payout-import:failed-to-paid-correction', { payoutStatus: 'PAID', utr: 'UTR2', paidDay: '2026-12-02', correctionReason: 'Bank confirmed' });

  it('payoutHistoryOf reads each audit row; other sources are ignored', () => {
    expect(payoutHistoryOf(paid)).toMatchObject({ kind: 'PAY', utr: 'UTR1', paidDay: '2026-12-01', file: 'PAY-DIW-3' });
    expect(payoutHistoryOf(returned)).toMatchObject({ kind: 'RETURN', utr: 'UTR1', reason: 'Account closed' });
    expect(payoutHistoryOf(failed)).toMatchObject({ kind: 'FAIL', utr: null, reason: 'Bad UPI' });
    expect(payoutHistoryOf(corrected)).toMatchObject({ kind: 'CORRECT', utr: 'UTR2', reason: 'Bank confirmed' });
    expect(payoutHistoryOf({ ...paid, metadata: { source: 'approval' } })).toBeNull();
  });

  it('the trail keeps every step: paid → returned by the bank → failed → corrected to paid (HO sees reasons, SALES do not)', () => {
    const history = [paid, returned, failed, corrected].map((a) => payoutHistoryOf(a)!);
    const card = trailCard({
      revealedAt: at(13), approvalStatus: 'APPROVED', approvedAt: at(20), payoutStatus: 'PAID', utr: 'UTR2',
      // the membership now shows only the LATEST outcome — the history must not depend on it
      exportLines: [{ createdAt: at(25), outcome: 'PAID', outcomeAt: at(60), utr: 'UTR2', export: { seq: 3, createdById: 'u-gifsy' } }],
      payoutHistory: history,
    });
    const ho = buildTrail(card, [], ctxOf(true));
    expect(ho.map((e) => e.type).slice(-5)).toEqual(['PAYMENT_FILE', 'PAID', 'PAYMENT_RETURNED', 'PAYMENT_FAILED', 'PAYMENT_CORRECTED']);
    expect(ho.find((e) => e.type === 'PAYMENT_RETURNED')).toMatchObject({ utr: 'UTR1', reason: 'Account closed', by: 'U-u-gifsy' });
    expect(ho.find((e) => e.type === 'PAYMENT_CORRECTED')).toMatchObject({ utr: 'UTR2', paidOn: '2026-12-02' });
    const sales = buildTrail({ ...card, redemption: { ...card.redemption!, redeemedBySalesUserId: 'X' } }, [], ctxOf(false, new Set(['X'])));
    expect(sales.find((e) => e.type === 'PAYMENT_RETURNED')!.reason).toBeNull();
    expect(JSON.stringify(sales)).not.toMatch(/Account closed|Bad UPI|Bank confirmed/);
  });

  it('the service reads the card\'s payout audit rows (tenant-checked) and puts them in the trail', async () => {
    const p = makePrisma({ audits: [paid, returned], card: cardRow({ revealedAt: at(13), approvalStatus: 'APPROVED', approvedAt: at(20), payoutStatus: 'FAILED' }) });
    const out = await svcOf(p).detail(u('CLIENT_ADMIN'), 'camp1', 'c1');
    expect(p.auditLog.findMany.mock.calls[0][0].where).toMatchObject({ entityType: 'ScratchCard', entityId: 'c1', metadata: { path: ['clientId'], equals: T } });
    expect(out.trail.map((e) => e.type)).toEqual(expect.arrayContaining(['PAID', 'PAYMENT_RETURNED']));
    expect(out.trail.find((e) => e.type === 'PAID')!.by).toBe('Gifsy (Gita)');
  });

  it('the feed reads payout steps from the audit rows (+ legacy memberships without any), returned UTR included', async () => {
    const p = makePrisma({ actionRows: [actionRow({ k: 'A:a1', type: 'PAYMENT_RETURNED', fromId: 'su-X', toId: null, actorId: 'u-gifsy', outletCode: '123456', outletName: 'Sharma', ref: 'SC-1', utr: 'UTR1', file: 'PAY-DIW-3' })] });
    const out = await svcOf(p).actions(u('CLIENT_ADMIN'), 'camp1', {});
    const text = sqlOf(p).sql;
    expect(text).toContain(`JOIN audit_logs a ON a."entityType" = 'ScratchCard' AND a."entityId" = c.id`);
    expect(text).toContain(`a."oldValues"->>'returnedUtr'`);
    expect(text).toMatch(/NOT EXISTS \(SELECT 1 FROM audit_logs x/);
    expect(out.items[0]).toMatchObject({ type: 'PAYMENT_RETURNED', utr: 'UTR1', from: { kind: 'FILE', file: 'PAY-DIW-3' }, to: { kind: 'OUTLET', code: '123456' }, by: 'Gifsy (Gita)' });
  });
});

describe('round-2 audit — wording, masking, dates', () => {
  it('N6: only real calendar days', async () => {
    expect(isRealDay('2026-12-01')).toBe(true);
    expect(isRealDay('2026-13-01')).toBe(false);
    expect(isRealDay('2026-02-31')).toBe(false);
    await expect(svcOf().actions(u('CLIENT_ADMIN'), 'camp1', { from: '2026-02-31' })).rejects.toThrow(/not a real date/);
  });

  it('S4: a hidden run among the managers above the viewer reads "Outside your team" (MANAGERS), not another team', () => {
    const t = buildTrail(
      trailCard({ redemption: null, approvalStatus: null }),
      [
        move('a1', 'ALLOCATE', 1, 'SO1', 'X1', hopsOf([{ from: 'SO1', to: 'X1' }], 'ALLOCATE')),
        move('r1', 'RETRIEVE', 2, 'X1', 'A', hopsOf([{ from: 'X1', to: 'SO1' }, { from: 'SO1', to: 'A' }], 'RETRIEVE')),
        move('r2', 'RETRIEVE', 3, 'A', 'N', hopsOf([{ from: 'A', to: 'N' }], 'RETRIEVE')),
      ],
      { ...ctxOf(false, new Set(['SO1', 'X1'])), above: new Set(['A', 'N']) },
    );
    expect(t.map((e) => e.type)).toEqual(['CREATED', 'ALLOCATED', 'RETRIEVED', 'OUTSIDE_TEAM']);
    expect(t[3]).toMatchObject({ outsideKind: 'MANAGERS', noTime: true });
  });

  it('S4 row: a card held by a manager above the viewer is "WITH_MANAGERS"; N1: a SALES pool row has no time', async () => {
    const withA = makePrisma({ card: cardRow({ status: 'HELD', holderSalesUserId: 'su-A', holder: PEOPLE[1], redemption: null }) });
    expect((await svcOf(withA).list(u('SALES_SO'), 'camp1', {})).items[0]).toMatchObject({ stage: 'WITH_MANAGERS', holder: null });
    const pool = makePrisma({ card: cardRow({ status: 'IN_POOL', redemption: null, amountPaise: null, approvalStatus: null }) });
    expect((await svcOf(pool).list(u('SALES_SO'), 'camp1', {})).items[0]).toMatchObject({ stage: 'IN_POOL', lastChangedAt: null });
    expect((await svcOf(pool).list(u('CLIENT_ADMIN'), 'camp1', {})).items[0].lastChangedAt).toEqual(at(10));
  });

  it('N8: SALES never see the upload file name of the batch', () => {
    const card = trailCard({ stockBatch: { createdAt: at(0), createdById: 'u', source: 'EXCEL', fileName: 'secret-cards.xlsx' } });
    expect(buildTrail(card, [], ctxOf(false))[0].batch).toEqual({ source: 'EXCEL', fileName: null });
    expect(buildTrail(card, [], ctxOf(true))[0].batch).toEqual({ source: 'EXCEL', fileName: 'secret-cards.xlsx' });
  });

  it('N2: a performer with a sales-team record outside the team is masked whatever their login role is now', async () => {
    const p = makePrisma({ actionRows: [actionRow({ actorId: 'u-su-B' })] });
    // su-B (another branch) now logs in as CLIENT_ADMIN — still masked for a SALES viewer
    p.user.findMany = jest.fn(async () => [{ id: 'u-su-B', name: 'Person su-B', role: 'CLIENT_ADMIN', clientId: T }]);
    const out = await svcOf(p).actions(u('SALES_SO'), 'camp1', {});
    expect(out.items[0].by).toBe('Outside your team');
  });
});
