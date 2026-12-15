/**
 * WP-W7 — ScratchReportsService with a mocked Prisma: masking proof (SALES never receive an unrevealed amount — list,
 * export and dashboard; HO / Gifsy / MIS do), scope (SALES = me + downline incl. removed reps; others = brand),
 * Excel only for ZNM / NSM SALES (OQ-19) + HO / Gifsy / MIS, loud export cap, tenant isolation, /me nav per role,
 * and the controller role matrix (MIS GET-only; no GIFSY_STAFF; ScratchFeatureGuard on every route).
 * The SQL aggregates are exercised against real Postgres in the local runtime check (see the W7 report).
 */
import { ForbiddenException, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { GUARDS_METADATA, METHOD_METADATA } from '@nestjs/common/constants';
import { RequestMethod } from '@nestjs/common';
import { Global, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ScratchReportsService, SCRATCH_EXPORT_MAX_REDEMPTIONS } from './scratch-reports.service';
import { ScratchMeController, ScratchReportsController } from './scratch-reports.controller';
import { ScratchReportsModule } from './scratch-reports.module';
import { ScratchFeatureGuard } from '../scratch-feature.guard';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';
import { PrismaService } from '../../prisma/prisma.service';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';

/* eslint-disable @typescript-eslint/no-explicit-any */

const T = 'pladisindia';
const NOW = Date.now();
const u = (role: string, extra: Partial<JwtPayload> = {}): JwtPayload => ({ sub: `u-${role}`, role, clientId: T, phone: '', name: role, ...extra });
const CAMPAIGN = { id: 'camp1', name: 'Diwali', code: 'DIW', redemptionOn: true, startsAt: new Date(NOW - 86_400_000), endsAt: new Date(NOW + 86_400_000) };

// Hierarchy: Z (ZNM, me for ZNM tests) → A (ASM) → X (XSR, live) + R (XSR, REMOVED). N (NSM) above Z.
const EDGES = [
  { id: 'su-N', reportingToId: null, userId: 'u-N', isActive: true, deletedAt: null },
  { id: 'su-Z', reportingToId: 'su-N', userId: 'u-Z', isActive: true, deletedAt: null },
  { id: 'su-A', reportingToId: 'su-Z', userId: 'u-A', isActive: true, deletedAt: null },
  { id: 'su-X', reportingToId: 'su-A', userId: 'u-X', isActive: true, deletedAt: null },
  { id: 'su-R', reportingToId: 'su-A', userId: 'u-R', isActive: false, deletedAt: new Date(NOW - 1000) },
];
const LEVEL: Record<string, string> = { 'su-N': 'NSM', 'su-Z': 'ZNM', 'su-A': 'ASM', 'su-X': 'XSR' };
/** login → salesUser id */
const ME: Record<string, string> = { 'u-SALES_HO': 'su-N', 'u-SALES_STATE_HEAD': 'su-Z', 'u-SALES_ASM': 'su-A', 'u-SALES_ISR': 'su-X' };

const redemptionRow = (over: Record<string, any> = {}) => ({
  id: 'r1',
  ref: 'SC-DIW-000001',
  createdAt: new Date(NOW - 60_000),
  cardCount: 2,
  casesBefore: '0',
  casesAfter: '12.5',
  outletMobile: '9876543210',
  outletProgress: 'SCRATCHING',
  firstOpenedAt: new Date(NOW - 50_000),
  upiCapturedAt: new Date(NOW - 40_000),
  scratchCompletedAt: null,
  linkIssuedAt: new Date(NOW - 60_000),
  linkSendCount: 1,
  linkTokenHash: 'h-cur',
  zoneKey: 'NORTH',
  redeemedBySalesUser: { id: 'su-R', employeeCode: 'E9', deletedAt: new Date(NOW - 1000), user: { name: 'Removed Rep' }, hierarchyLevel: { code: 'XSR', name: 'XSR' } },
  outlet: { outletCode: '123456', name: 'Sharma Stores', inList: false },
  club: { id: 'club1', name: 'Gold' },
  cards: [
    { id: 'c1', cardNumber: 'PL-AAAAAAAA', slot: 1, amountPaise: 5_000n, revealedAt: new Date(NOW - 30_000), approvalStatus: 'PENDING', payoutStatus: 'NONE' },
    { id: 'c2', cardNumber: 'PL-BBBBBBBB', slot: 2, amountPaise: 777_700n, revealedAt: null, approvalStatus: 'PENDING', payoutStatus: 'NONE' },
  ],
  messages: [
    { kind: 'LINK', bodyVarsRef: { linkTokenHash: 'h-cur' }, channel: 'WHATSAPP', status: 'SENT', error: null, createdAt: new Date(NOW - 60_000), sentAt: new Date(NOW - 59_000), attemptedAt: new Date(NOW - 60_000) },
    { kind: 'LINK', bodyVarsRef: { linkTokenHash: 'h-cur' }, channel: 'SMS', status: 'FAILED', error: 'DLT refused', createdAt: new Date(NOW - 60_000), sentAt: null, attemptedAt: new Date(NOW - 60_000) },
  ],
  ...over,
});

function makePrisma(opts: { count?: number; rows?: any[]; staff?: any[] } = {}) {
  const p: any = {
    user: { findMany: jest.fn(async () => opts.staff ?? []), findFirst: jest.fn(async () => null) },
    scratchApproverGrant: { findFirst: jest.fn(async () => null) },
    salesUser: {
      findFirst: jest.fn(async ({ where }: any) => {
        const id = ME[where.userId];
        if (!id || where.clientId !== T) return null;
        return { id, employeeCode: `E-${id}`, user: { name: id }, hierarchyLevel: { code: LEVEL[id], name: LEVEL[id] } };
      }),
      findMany: jest.fn(async ({ where }: any) => (where.clientId === T ? EDGES.map((e) => ({ ...e, zone: null })) : [])),
    },
    // Gifsy hand-over lookup (receiptsFor): no ROTATE tokens unless a test says so.
    scratchLinkToken: { findMany: jest.fn(async () => []) },
    scratchCampaign: {
      findFirst: jest.fn(async ({ where }: any) => (where.id === CAMPAIGN.id && where.clientId === T ? CAMPAIGN : null)),
      findMany: jest.fn(async () => [{ ...CAMPAIGN, clubs: [{ id: 'club1', name: 'Gold', sortOrder: 1 }] }]),
    },
    client: { findUnique: jest.fn(async () => ({ features: { scratchCards: true }, status: 'ACTIVE' })) },
    scratchClub: { findMany: jest.fn(async () => [{ id: 'club1', name: 'Gold', sortOrder: 1 }]) },
    scratchCard: { groupBy: jest.fn(async () => [{ campaignId: 'camp1', clubId: 'club1', _count: { _all: 3 } }]) },
    scratchRedemption: {
      findMany: jest.fn(async () => opts.rows ?? [redemptionRow()]),
      findFirst: jest.fn(async () => ({ id: 'r1' })),
      count: jest.fn(async () => opts.count ?? 1),
      groupBy: jest.fn(async () => [{ outletProgress: 'SCRATCHING', _count: { _all: 1 }, _sum: { cardCount: 2 } }]),
      aggregate: jest.fn(async () => ({ _count: { _all: 0 }, _sum: { cardCount: null } })),
    },
    scratchOutlet: { count: jest.fn(async () => 1) },
    scratchMessage: { count: jest.fn(async () => 0) },
    auditLog: { create: jest.fn(async () => ({})) },
    $queryRaw: jest.fn(async () => []),
  };
  return p;
}

/** No hops / redemptions unless a test says so (summary insights read the Allocate tree's balances through this). */
const noBalances = () => jest.fn(async () => ({ people: [], edges: [], balances: new Map() }));
const allocation = (total = 0) => ({ removedHoldersInternal: jest.fn(async () => ({ total, byClub: [], rows: [] })), distributionBalances: noBalances() });
const svcOf = (p = makePrisma()) => new ScratchReportsService(p, allocation() as any);

describe('masking proof (D1′ scope) — transactions list', () => {
  it.each(['SALES_ISR', 'SALES_ASM', 'SALES_STATE_HEAD', 'SALES_HO'])('%s never receives the unrevealed amount', async (role) => {
    const p = makePrisma();
    const out = await svcOf(p).redemptions(u(role), 'camp1', {});
    const json = JSON.stringify(out);
    expect(json).not.toContain('777700');
    expect(out.seesAmounts).toBe(false);
    const row = out.items[0];
    expect(row.cards[0]).toMatchObject({ amountPaise: '5000', revealed: true, amountHidden: false });
    expect(row.cards[1]).toMatchObject({ amountPaise: null, revealed: false, amountHidden: true });
    expect(row.totalAmountPaise).toBeNull();
    expect(row.revealedAmountPaise).toBe('5000');
    // the redemption total column is never even selected
    expect(p.scratchRedemption.findMany.mock.calls[0][0].select.totalAmountPaise).toBeUndefined();
  });

  it.each(['SALES_ISR', 'SALES_ASM', 'SALES_STATE_HEAD', 'SALES_HO'])(
    '%s never receives WhatsApp / SMS delivery status — list and export (owner 2026-12-07)',
    async (role) => {
      const p = makePrisma();
      const out = await svcOf(p).redemptions(u(role), 'camp1', {});
      expect(out.items[0].delivery).toBeNull();
      expect(out.items[0].deliveryProblem).toBeNull();
      expect(JSON.stringify(out)).not.toMatch(/DLT refused|"status":"(SENT|FAILED)"|WHATSAPP|"SMS"/);
      // the dashboard deep link `?delivery=problem` is refused for SALES — never silently ignored
      await expect(svcOf(makePrisma()).redemptions(u(role), 'camp1', { delivery: 'problem' })).rejects.toThrow('Delivery status is shown to head office, Gifsy and MIS only.');
    },
  );

  it('SALES (ZNM) export: no delivery in any row', async () => {
    const out = await svcOf(makePrisma()).exportRedemptions(u('SALES_STATE_HEAD'), 'camp1', {});
    expect(out.items.every((r: any) => r.delivery === null && r.deliveryProblem === null)).toBe(true);
    expect(JSON.stringify(out)).not.toContain('DLT refused');
  });

  it.each([['CLIENT_ADMIN', {}], ['MIS_USER', {}], ['GIFSY_ADMIN', { assumed: true }]] as const)('%s sees every amount and the total', async (role, extra) => {
    const out = await svcOf().redemptions(u(role, extra), 'camp1', {});
    expect(out.seesAmounts).toBe(true);
    expect(out.items[0].cards.map((c: any) => c.amountPaise)).toEqual(['5000', '777700']);
    expect(out.items[0].totalAmountPaise).toBe('782700');
  });

  it('rows carry the loud bits: not-in-list, removed redeemer, per-channel delivery with the failure', async () => {
    const row = (await svcOf().redemptions(u('CLIENT_ADMIN'), 'camp1', {})).items[0];
    expect(row.inList).toBe(false);
    expect(row.redeemedBy).toMatchObject({ name: 'Removed Rep', removed: true });
    expect(row.deliveryProblem).toBe(true);
    expect(row.delivery!.find((d: any) => d.channel === 'SMS')).toMatchObject({ status: 'FAILED', error: 'DLT refused', problem: true });
  });

  it('delivery status comes from the delivery receipts — ONE batched, tenant-scoped read for the whole page (§10A)', async () => {
    const msg = (channel: string, receiptId: string) => ({
      kind: 'LINK', bodyVarsRef: { linkTokenHash: 'h-cur' }, channel, status: 'SENT', error: null, createdAt: new Date(NOW - 60_000), sentAt: new Date(NOW - 59_000), attemptedAt: new Date(NOW - 60_000), receiptId,
    });
    const rows = [
      redemptionRow({ id: 'r1', messages: [msg('WHATSAPP', 'rc-w1'), msg('SMS', 'rc-s1')] }),
      redemptionRow({ id: 'r2', messages: [msg('WHATSAPP', 'rc-w2')] }),
    ];
    const p = makePrisma({ rows });
    p.messageDeliveryReceipt = {
      findMany: jest.fn(async () => [
        { id: 'rc-w1', status: 'READ', failureReason: null },
        { id: 'rc-s1', status: 'FAILED', failureReason: 'Number blocked' },
        { id: 'rc-w2', status: 'SENT', failureReason: null },
      ]),
    };
    const out = await svcOf(p).redemptions(u('CLIENT_ADMIN'), 'camp1', {});
    expect(p.messageDeliveryReceipt.findMany).toHaveBeenCalledTimes(1);
    expect(p.messageDeliveryReceipt.findMany.mock.calls[0][0].where).toEqual({ clientId: T, id: { in: ['rc-w1', 'rc-s1', 'rc-w2'] } });
    const [a, b] = out.items;
    expect(a.delivery).toEqual([
      expect.objectContaining({ channel: 'WHATSAPP', status: 'READ', problem: false }),
      expect.objectContaining({ channel: 'SMS', status: 'FAILED', error: 'Not delivered: Number blocked', deliveryFailed: true, problem: true }),
    ]);
    expect(a.deliveryProblem).toBe(true);
    expect(b.delivery![0]).toMatchObject({ status: 'SENT', problem: false });
    expect(b.deliveryProblem).toBe(false);
  });

  it('the "delivery problem" filter also catches a link accepted by MSG91 but reported NOT delivered (receipt joined, tenant-scoped)', async () => {
    const p = makePrisma();
    await svcOf(p).redemptions(u('CLIENT_ADMIN'), 'camp1', { delivery: 'problem' });
    const call = p.$queryRaw.mock.calls.find((c: any[]) => c[0].join('?').includes('DISTINCT ON'));
    const sql = call[0].join('?');
    expect(sql).toContain('LEFT JOIN message_delivery_receipts d ON d.id = m."receiptId" AND d."clientId" = ?');
    expect(sql).toContain(`t.status = 'SENT' AND t."receiptStatus" = 'FAILED'`);
    expect(call.slice(1)).toContain(T);
  });

  it('current link only (owner 2026-12-07 — resend on one channel): the row ignores the other channel’s OLD-link message', async () => {
    const old = { kind: 'LINK', bodyVarsRef: { linkTokenHash: 'h-old' }, channel: 'WHATSAPP', status: 'SENT', error: null, createdAt: new Date(NOW - 600_000), sentAt: new Date(NOW - 599_000), attemptedAt: null, receiptId: null };
    const fresh = { kind: 'LINK_RESEND', bodyVarsRef: { linkTokenHash: 'h-cur' }, channel: 'SMS', status: 'SENT', error: null, createdAt: new Date(NOW - 5_000), sentAt: new Date(NOW - 4_000), attemptedAt: null, receiptId: null };
    const p = makePrisma({ rows: [redemptionRow({ messages: [fresh, old] })] });
    const row = (await svcOf(p).redemptions(u('CLIENT_ADMIN'), 'camp1', {})).items[0];
    expect(row.delivery).toEqual([expect.objectContaining({ channel: 'SMS', status: 'SENT_UNTRACKED', problem: false })]);
    expect(JSON.stringify(row)).not.toMatch(/h-cur|h-old|linkTokenHash|bodyVarsRef/); // the hash never leaves the server
  });

  it('the "delivery problem" filter (and the missing-channel check) look only at messages of the CURRENT link', async () => {
    const p = makePrisma();
    await svcOf(p).redemptions(u('CLIENT_ADMIN'), 'camp1', { delivery: 'problem' });
    const sql = p.$queryRaw.mock.calls.find((c: any[]) => c[0].join('?').includes('DISTINCT ON'))[0].join('?');
    expect(sql).toContain('JOIN scratch_redemptions r ON r.id = m."redemptionId" AND r."clientId" = ?');
    expect(sql).toContain(`AND m."bodyVarsRef"->>'linkTokenHash' = r."linkTokenHash"`);
  });

  it('the "delivery problem" filter also catches a link with NO delivery report after 24 h (same rule as the row)', async () => {
    const p = makePrisma();
    await svcOf(p).redemptions(u('CLIENT_ADMIN'), 'camp1', { delivery: 'problem' });
    const call = p.$queryRaw.mock.calls.find((c: any[]) => c[0].join('?').includes('DISTINCT ON'));
    const sql = call[0].join('?');
    expect(sql).toContain(`t.status = 'SENT' AND t."receiptStatus" IN ('QUEUED', 'SENT') AND t."sentOrCreatedAt" <= ?`);
    expect(sql).toContain(`COALESCE(m."sentAt", m."createdAt")`);
    const cutoff = call.slice(1).find((x: unknown) => x instanceof Date && Math.abs(Date.now() - 24 * 3_600_000 - x.getTime()) < 60_000);
    expect(cutoff).toBeDefined();
    // Persisted delivery failures (status FAILED on the scratch row) are caught by the plain status clause.
    expect(sql).toContain(`t.status IN ('FAILED', 'NOT_CONFIGURED', 'INVALID_RECIPIENT')`);
  });

  it('§10A: a FAILED receipt seen by the list is persisted onto the ScratchMessage (one guarded, tenant-scoped write)', async () => {
    const rows = [
      redemptionRow({
        id: 'r1',
        messages: [{ id: 'm-s1', kind: 'LINK', bodyVarsRef: { linkTokenHash: 'h-cur' }, channel: 'SMS', status: 'SENT', error: null, createdAt: new Date(NOW - 60_000), sentAt: new Date(NOW - 59_000), attemptedAt: null, receiptId: 'rc-s1' }],
      }),
    ];
    const p = makePrisma({ rows });
    p.messageDeliveryReceipt = { findMany: jest.fn(async () => [{ id: 'rc-s1', status: 'FAILED', failureReason: 'Number blocked' }]) };
    p.scratchMessage.updateMany = jest.fn(async () => ({ count: 1 }));
    const out = await svcOf(p).redemptions(u('CLIENT_ADMIN'), 'camp1', {});
    expect(p.scratchMessage.updateMany).toHaveBeenCalledWith({
      where: { clientId: T, id: { in: ['m-s1'] }, status: 'SENT' },
      data: { status: 'FAILED', error: 'Not delivered: Number blocked' },
    });
    expect(out.items[0].delivery![0]).toMatchObject({ status: 'FAILED', deliveryFailed: true, problem: true });
  });

  // Owner decision 2026-11-30 (plan §2): staff screens + exports show the outlet mobile IN FULL to every staff role.
  it.each([['SALES_ISR', {}], ['SALES_HO', {}], ['CLIENT_ADMIN', {}], ['MIS_USER', {}], ['GIFSY_ADMIN', { assumed: true }]] as const)(
    '%s sees the outlet mobile in full (list + export)',
    async (role, extra) => {
      const row = (await svcOf().redemptions(u(role, extra), 'camp1', {})).items[0];
      expect(row.outletMobile).toBe('9876543210');
      expect((row as any).maskedMobile).toBeUndefined();
      if (role !== 'SALES_ISR') {
        const ex = (await svcOf().exportRedemptions(u(role, extra), 'camp1', {})).items[0];
        expect(ex.outletMobile).toBe('9876543210');
      }
    },
  );
});

describe('scope + filters', () => {
  it('SALES default scope = me + everyone below me INCLUDING removed reps', async () => {
    const p = makePrisma();
    await svcOf(p).redemptions(u('SALES_ASM'), 'camp1', {});
    const where = p.scratchRedemption.findMany.mock.calls[0][0].where;
    const scope = where.AND.find((w: any) => w.redeemedBySalesUserId)?.redeemedBySalesUserId.in;
    expect(new Set(scope)).toEqual(new Set(['su-A', 'su-X', 'su-R']));
    expect(where.AND[0]).toEqual({ clientId: T, campaignId: 'camp1', deletedAt: null });
  });
  it('SALES scope=mine is only me; scope=all is refused', async () => {
    const p = makePrisma();
    await svcOf(p).redemptions(u('SALES_ASM'), 'camp1', { scope: 'mine' });
    expect(p.scratchRedemption.findMany.mock.calls[0][0].where.AND[1]).toEqual({ redeemedBySalesUserId: { in: ['su-A'] } });
    await expect(svcOf().redemptions(u('SALES_ASM'), 'camp1', { scope: 'all' })).rejects.toBeInstanceOf(ForbiddenException);
  });
  it('HO / MIS see the brand — no rep filter; scope=team refused', async () => {
    const p = makePrisma();
    await svcOf(p).redemptions(u('MIS_USER'), 'camp1', {});
    expect(p.scratchRedemption.findMany.mock.calls[0][0].where.AND).toEqual([{ clientId: T, campaignId: 'camp1', deletedAt: null }]);
    await expect(svcOf().redemptions(u('CLIENT_ADMIN'), 'camp1', { scope: 'team' })).rejects.toBeInstanceOf(ForbiddenException);
  });
  it('a SALES user filtering on someone outside their team is refused', async () => {
    await expect(svcOf().redemptions(u('SALES_ASM'), 'camp1', { redeemedBy: 'su-N' })).rejects.toThrow(/not in your team/);
  });
  it('unknown progress values are refused loudly', async () => {
    await expect(svcOf().redemptions(u('CLIENT_ADMIN'), 'camp1', { progress: 'LINK_SENT,BOGUS' })).rejects.toThrow(/BOGUS/);
  });
  it('another tenant’s campaign is a 404; un-assumed Gifsy and GIFSY_STAFF are refused', async () => {
    await expect(svcOf().redemptions(u('CLIENT_ADMIN', { clientId: 'deoleo' }), 'camp1', {})).rejects.toBeInstanceOf(NotFoundException);
    await expect(svcOf().redemptions(u('GIFSY_ADMIN', { assumed: false }), 'camp1', {})).rejects.toBeInstanceOf(ForbiddenException);
    await expect(svcOf().redemptions(u('GIFSY_STAFF', { assumed: true }), 'camp1', {})).rejects.toBeInstanceOf(ForbiddenException);
  });
  it('resend: MIS never; closed campaign never (with the reason); Gifsy may also rotate', async () => {
    const mis = (await svcOf().redemptions(u('MIS_USER'), 'camp1', {})).items[0];
    expect(mis).toMatchObject({ canResend: false, canRotateLink: false });
    expect(mis.resendBlockedReason).toMatch(/View only/);
    const g = (await svcOf().redemptions(u('GIFSY_ADMIN', { assumed: true }), 'camp1', {})).items[0];
    expect(g).toMatchObject({ canResend: true, canRotateLink: true });
    const p = makePrisma();
    p.scratchCampaign.findFirst = jest.fn(async () => ({ ...CAMPAIGN, redemptionOn: false }));
    const closed = (await svcOf(p).redemptions(u('SALES_ASM'), 'camp1', {})).items[0];
    expect(closed.canResend).toBe(false);
    expect(closed.resendBlockedReason).toMatch(/switched off/);
  });
});

describe('Excel export (OQ-19: SALES only at ZNM / NSM; masked)', () => {
  it.each(['SALES_ISR', 'SALES_ASM'])('%s is refused (403)', async (role) => {
    await expect(svcOf().exportRedemptions(u(role), 'camp1', {})).rejects.toBeInstanceOf(ForbiddenException);
  });
  it.each(['SALES_STATE_HEAD', 'SALES_HO'])('%s (ZNM / NSM) gets the rows — still masked — and the download is audited', async (role) => {
    const p = makePrisma();
    const out = await svcOf(p).exportRedemptions(u(role), 'camp1', {});
    expect(JSON.stringify(out)).not.toContain('777700');
    expect(out.items[0].cards[1].amountHidden).toBe(true);
    expect(p.auditLog.create.mock.calls[0][0].data).toMatchObject({ action: 'EXPORT', entityType: 'ScratchRedemptionExport', entityId: 'camp1' });
    expect(p.auditLog.create.mock.calls[0][0].data.metadata).toMatchObject({ clientId: T, amountsMasked: true });
  });
  it('HO / MIS get amounts', async () => {
    const out = await svcOf().exportRedemptions(u('MIS_USER'), 'camp1', {});
    expect(out.items[0].cards[1].amountPaise).toBe('777700');
  });
  it('over the cap ⇒ 422 with the count (never a silently short file)', async () => {
    const p = makePrisma({ count: SCRATCH_EXPORT_MAX_REDEMPTIONS + 1 });
    await expect(svcOf(p).exportRedemptions(u('CLIENT_ADMIN'), 'camp1', {})).rejects.toBeInstanceOf(UnprocessableEntityException);
    expect(p.scratchRedemption.findMany).not.toHaveBeenCalled();
  });
});

describe('GET /me', () => {
  it('SALES with a team: Allocate + Redeem, no Setup; held per club; export only for ZNM', async () => {
    const z = await svcOf().me(u('SALES_STATE_HEAD'));
    expect(z.nav).toEqual({ dashboard: true, allocate: true, redeem: true, transactions: true, setup: false, reports: true, unclaimed: true, approvals: false, cardHistory: true });
    expect(z).toMatchObject({ kind: 'SALES', seesAmounts: false, canExport: true, readOnly: false });
    expect(z.sales).toMatchObject({ levelCode: 'ZNM', hasTeam: true });
    expect(z.campaigns[0]).toMatchObject({ id: 'camp1', live: true, liveState: 'LIVE' });
    expect(z.campaigns[0].clubs[0]).toEqual({ id: 'club1', name: 'Gold', sortOrder: 1, held: 3 });
  });
  it('a rep with nobody below: no Allocate; ASM export refused', async () => {
    const x = await svcOf().me(u('SALES_ISR'));
    expect(x.nav.allocate).toBe(false);
    expect(x.nav.reports).toBe(false); // OQ-19: no Excel for an ISR ⇒ no Reports menu
    expect(x.nav.unclaimed).toBe(true);
    expect(x.nav.cardHistory).toBe(false); // nobody below ⇒ no Card history item (no dead end)
    expect(x.sales?.hasTeam).toBe(false);
    expect((await svcOf().me(u('SALES_ASM'))).canExport).toBe(false);
  });
  it('HO / Gifsy / MIS', async () => {
    expect((await svcOf().me(u('CLIENT_ADMIN'))).nav).toEqual({ dashboard: true, allocate: true, redeem: false, transactions: true, setup: false, reports: true, unclaimed: true, approvals: true, cardHistory: true });
    expect((await svcOf().me(u('GIFSY_ADMIN', { assumed: true }))).nav).toMatchObject({ setup: true, approvals: true });
    const mis = await svcOf().me(u('MIS_USER'));
    expect(mis).toMatchObject({ readOnly: true, seesAmounts: true, canExport: true });
    expect(mis.nav).toEqual({ dashboard: true, allocate: false, redeem: false, transactions: true, setup: false, reports: true, unclaimed: true, approvals: false, cardHistory: true });
    expect(mis.campaigns[0].clubs[0]).toEqual({ id: 'club1', name: 'Gold', sortOrder: 1 });
  });
  it('a SALES login with no profile is refused loudly', async () => {
    await expect(svcOf().me(u('SALES_SO'))).rejects.toThrow(/profile was not found/);
  });
  it('MIS with a live approver grant (owner 2026-12-07): Approvals only — still read-only everywhere else', async () => {
    const p = makePrisma();
    p.scratchApproverGrant.findFirst.mockImplementation(async ({ where }: any) =>
      where.clientId === T && where.userId === 'u-MIS_USER' && where.revokedAt === null ? { id: 'g1' } : null,
    );
    p.user.findFirst.mockImplementation(async ({ where }: any) =>
      where.id === 'u-MIS_USER' ? { id: 'u-MIS_USER', clientId: T, role: 'MIS_USER', status: 'ACTIVE', deletedAt: null } : null,
    );
    const mis = await svcOf(p).me(u('MIS_USER'));
    expect(mis.nav).toEqual({ dashboard: true, allocate: false, redeem: false, transactions: true, setup: false, reports: true, unclaimed: true, approvals: true, cardHistory: true });
    expect(mis.readOnly).toBe(true);
    // the grant is looked up for THIS tenant + THIS user only
    expect(p.scratchApproverGrant.findFirst.mock.calls[0][0].where).toEqual({ clientId: T, userId: 'u-MIS_USER', revokedAt: null });
    // another tenant's MIS user with the same id gets nothing
    expect((await svcOf(p).me(u('MIS_USER', { clientId: 'other' }))).nav.approvals).toBe(false);
    // the user was DEACTIVATED since: no Approvals, and the grant is turned off automatically (audited) — never revived
    p.user.findFirst.mockImplementation(async () => ({ id: 'u-MIS_USER', clientId: T, role: 'MIS_USER', status: 'INACTIVE', deletedAt: null }));
    p.$queryRaw.mockResolvedValueOnce([{ id: 'g1' }]);
    expect((await svcOf(p).me(u('MIS_USER'))).nav.approvals).toBe(false);
    expect(p.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ actorId: null, entityType: 'ScratchApproverGrant', metadata: { clientId: T, automatic: true, reason: 'USER_DEACTIVATED' } }),
    });
    // SALES / HO never consult the grant table
    p.scratchApproverGrant.findFirst.mockClear();
    await svcOf(p).me(u('CLIENT_ADMIN'));
    expect(p.scratchApproverGrant.findFirst).not.toHaveBeenCalled();
  });
});

describe('dashboard', () => {
  it('LINK message counters are about the CURRENT link only (other kinds unaffected)', async () => {
    const p = makePrisma();
    p.$queryRaw = jest.fn(async () => []);
    await new ScratchReportsService(p, allocation(0) as any).dashboard(u('CLIENT_ADMIN'), 'camp1');
    const call = p.$queryRaw.mock.calls.find((c: any[]) => c[0].join('?').includes("THEN 'LINK' ELSE"));
    expect(call).toBeDefined();
    expect(call[0].join('?')).toContain(`AND (m.kind::text NOT IN ('LINK', 'LINK_RESEND') OR m."bodyVarsRef"->>'linkTokenHash' = r."linkTokenHash")`);
  });

  it('SALES: no created / pool / issued value / UNZONED / OTP figures; removed-holders tile from W4', async () => {
    const p = makePrisma();
    p.$queryRaw = jest.fn(async () => []);
    const alloc = allocation(4);
    const d = await new ScratchReportsService(p, alloc as any).dashboard(u('SALES_ASM'), 'camp1');
    expect(d.clubs[0]).toMatchObject({ created: null, inPool: null, issuedValuePaise: null });
    expect(d.zones).toBeNull();
    // owner 2026-12-07: no WhatsApp / SMS delivery status for the sales team — no message counters at all, and the
    // message queries never run for them
    expect(d.messages).toBeNull();
    expect(p.$queryRaw.mock.calls.some((c: any[]) => c[0].join('?').includes('scratch_messages'))).toBe(false);
    expect(JSON.stringify(d)).not.toMatch(/deliveryFailed|noReport|byChannel/);
    expect(d.removedHolders.total).toBe(4);
    expect(alloc.removedHoldersInternal).toHaveBeenCalledWith(expect.objectContaining({ role: 'SALES_ASM' }), 'camp1');
    expect(d.notInList).toEqual({ redemptions: 1, outlets: 1 });
    expect(d.redemptions).toMatchObject({ total: 1, pendingLinks: 1 });
  });
  it('HO: per-club stock + values, UNZONED + forced off-ratio, message counters + waiting', async () => {
    const p = makePrisma();
    p.$queryRaw = jest.fn(async (strings: TemplateStringsArray) => {
      const sql = strings.join('?');
      if (sql.includes('AS created')) return [{ clubId: 'club1', created: 10, inPool: 4, held: 3, issued: 3, revealed: 1, issuedPaise: '30000', revealedPaise: '5000' }];
      if (sql.includes('DISTINCT ON')) return [
        { kind: 'LINK', bodyVarsRef: { linkTokenHash: 'h-cur' }, channel: 'SMS', status: 'FAILED', createdAt: new Date(NOW) },
        { kind: 'LINK', bodyVarsRef: { linkTokenHash: 'h-cur' }, channel: 'WHATSAPP', status: 'QUEUED', createdAt: new Date(NOW - 600_000) },
      ];
      if (sql.includes('BOOL_OR')) return [{ pending: 2, approved: 0, settled: 0, paid: 0, approvalNotified: false, creditedNotified: false }];
      if (sql.includes('audit_logs')) return [{ n: 2 }];
      return [];
    });
    p.scratchRedemption.aggregate = jest.fn(async () => ({ _count: { _all: 5 }, _sum: { cardCount: 9 } }));
    const d = await svcOf(p).dashboard(u('CLIENT_ADMIN'), 'camp1');
    expect(d.clubs[0]).toMatchObject({ created: 10, inPool: 4, held: 3, issued: 3, revealed: 1, issuedValuePaise: '30000' });
    expect(d.zones).toEqual({ unzonedRedemptions: 5, unzonedCards: 9, forcedOffRatio: 2, zoneLevelLabel: 'ZNM' });
    // Bajaj renames the ZNM rung "ZH" — the copy follows the tenant's label, never a hardcoded "ZNM".
    p.scratchCampaign.findFirst = jest.fn(async () => CAMPAIGN); // the same campaign, seen from the bajaj tenant
    const b = await svcOf(p).dashboard(u('CLIENT_ADMIN', { clientId: 'bajaj' }), 'camp1');
    expect(b.zones?.zoneLevelLabel).toBe('ZH');
    expect(d.messages).toMatchObject({ failed: 1, neverSent: 1, waiting: { total: 1, approval: 1, approvalCards: 2 } });
    expect(d.messages!.otpFailed).toBe(0);
  });
  it('message counters use the delivery receipt (LEFT JOIN, tenant-scoped): delivered vs waiting vs NOT delivered', async () => {
    const p = makePrisma();
    p.$queryRaw = jest.fn(async (strings: TemplateStringsArray) => {
      const sql = strings.join('?');
      if (sql.includes('DISTINCT ON')) return [
        { kind: 'LINK', bodyVarsRef: { linkTokenHash: 'h-cur' }, channel: 'WHATSAPP', status: 'SENT', createdAt: new Date(NOW), receiptId: 'a', receiptStatus: 'DELIVERED' },
        { kind: 'LINK', bodyVarsRef: { linkTokenHash: 'h-cur' }, channel: 'SMS', status: 'SENT', createdAt: new Date(NOW), receiptId: 'b', receiptStatus: 'FAILED' },
        { kind: 'AMOUNT_REVEALED', channel: 'WHATSAPP', status: 'SENT', createdAt: new Date(NOW), receiptId: 'c', receiptStatus: 'SENT' },
      ];
      return [];
    });
    const d = await svcOf(p).dashboard(u('CLIENT_ADMIN'), 'camp1');
    expect(d.messages).toMatchObject({ delivered: 1, sent: 1, failed: 1, deliveryFailed: 1 });
    expect(d.messages!.byChannel.SMS).toMatchObject({ failed: 1, deliveryFailed: 1 });
    const sql = (p.$queryRaw.mock.calls.find((c: any[]) => c[0].join('?').includes('DISTINCT ON')) as any[])[0].join('?');
    expect(sql).toContain('LEFT JOIN message_delivery_receipts d ON d.id = m."receiptId" AND d."clientId" = ?');
  });
  it('§10A: persists a FAILED receipt onto the scratch row; link problems are split from the other kinds; no-report after 24 h is counted', async () => {
    const p = makePrisma();
    p.scratchMessage.updateMany = jest.fn(async () => ({ count: 1 }));
    const old = new Date(NOW - 25 * 3_600_000);
    p.$queryRaw = jest.fn(async (strings: TemplateStringsArray) => {
      const sql = strings.join('?');
      if (sql.includes('DISTINCT ON')) return [
        { id: 'm1', kind: 'LINK', bodyVarsRef: { linkTokenHash: 'h-cur' }, channel: 'SMS', status: 'SENT', error: null, createdAt: new Date(NOW), sentAt: new Date(NOW), receiptId: 'b', receiptStatus: 'FAILED', receiptFailureReason: 'Number blocked' },
        { id: 'm2', kind: 'LINK', bodyVarsRef: { linkTokenHash: 'h-cur' }, channel: 'WHATSAPP', status: 'SENT', error: null, createdAt: old, sentAt: old, receiptId: 'c', receiptStatus: 'SENT', receiptFailureReason: null },
        { id: 'm3', kind: 'APPROVED', channel: 'WHATSAPP', status: 'FAILED', error: 'Not delivered: x', createdAt: new Date(NOW), sentAt: null, receiptId: 'gone', receiptStatus: null, receiptFailureReason: null },
        { id: 'm4', kind: 'CREDITED', channel: 'WHATSAPP', status: 'SENT', error: null, createdAt: new Date(NOW), sentAt: new Date(NOW), receiptId: null, receiptStatus: null, receiptFailureReason: null },
      ];
      return [];
    });
    const d = await svcOf(p).dashboard(u('CLIENT_ADMIN'), 'camp1');
    expect(p.scratchMessage.updateMany).toHaveBeenCalledTimes(1);
    expect(p.scratchMessage.updateMany).toHaveBeenCalledWith({
      where: { clientId: T, id: { in: ['m1'] }, status: 'SENT' },
      data: { status: 'FAILED', error: 'Not delivered: Number blocked' },
    });
    expect(d.messages).toMatchObject({ failed: 2, deliveryFailed: 2, noReport: 1, untracked: 1 });
    expect(d.messages!.link).toMatchObject({ failed: 1, deliveryFailed: 1, noReport: 1 });
    expect(d.messages!.other).toMatchObject({ failed: 1, deliveryFailed: 1, untracked: 1 });
  });
});

describe('zones', () => {
  const person = (id: string, reportingToId: string | null, code: string, name: string, over: Record<string, unknown> = {}) => ({
    id, reportingToId, hierarchyLevel: { code, clientId: T }, employeeCode: `E-${id}`, isActive: true, deletedAt: null, user: { name }, zone: null, ...over,
  });

  it('SALES refused; HO gets one row per ZNM (label = name · code; vacant ZNM by code) + UNZONED users + draws', async () => {
    await expect(svcOf().zones(u('SALES_HO'), 'camp1')).rejects.toBeInstanceOf(ForbiddenException);
    const p = makePrisma();
    p.salesUser.findMany = jest.fn(async () => [
      person('su-N', null, 'NSM', 'Nat Head', { zone: 'ALL INDIA' }),
      person('su-Z', 'su-N', 'ZNM', 'North Head'),
      person('su-A', 'su-Z', 'ASM', 'Asm', { deletedAt: new Date(NOW - 1000), isActive: false }), // removed — walked through
      person('su-X', 'su-A', 'XSR', 'Rep X', { zone: 'EAST' }), // free-text zone ignored
      person('su-V', 'su-N', 'ZNM', 'Gone', { deletedAt: new Date(NOW - 1000), isActive: false }), // vacant ZNM
      person('su-Y', 'su-V', 'XSR', 'Rep Y'),
      person('su-L', 'su-N', 'XSR', 'Rep L', { zone: 'NORTH' }), // straight under the NSM ⇒ No zone
    ]);
    p.scratchRedemption.groupBy = jest.fn(async () => [
      { zoneKey: 'UNZONED', _count: { _all: 2 }, _sum: { cardCount: 3 } },
      { zoneKey: 'su-Z', _count: { _all: 4 }, _sum: { cardCount: 7 } },
      { zoneKey: 'su-V', _count: { _all: 1 }, _sum: { cardCount: 1 } },
    ]);
    const z = await svcOf(p).zones(u('CLIENT_ADMIN'), 'camp1');
    expect(p.salesUser.findMany.mock.calls[0][0].where).toEqual({ clientId: T }); // deleted rows included
    expect(z.zones).toEqual([
      { zoneKey: 'su-V', zoneLabel: 'E-su-V', salesUsers: 1, redemptions: 1, cards: 1 },
      { zoneKey: 'su-Z', zoneLabel: 'North Head · E-su-Z', salesUsers: 2, redemptions: 4, cards: 7 },
    ]);
    expect(z.unzoned).toEqual({ salesUsers: 2, redemptions: 2, cards: 3 }); // NSM + the rep under the NSM
    expect(z.brokenChains).toEqual({ total: 0, items: [], truncated: false });
    expect(z.zoneLevelLabel).toBe('ZNM');
  });

  it('people counted = ACTIVE, not removed (managers included); an inactive rep is not counted', async () => {
    const p = makePrisma();
    p.salesUser.findMany = jest.fn(async () => [
      person('su-Z', null, 'ZNM', 'North Head'),
      person('su-X', 'su-Z', 'XSR', 'Rep X'),
      person('su-I', 'su-Z', 'XSR', 'Inactive', { isActive: false }),
      person('su-D', 'su-Z', 'XSR', 'Removed', { deletedAt: new Date(NOW - 1000) }),
    ]);
    p.scratchRedemption.groupBy = jest.fn(async () => []);
    const z = await svcOf(p).zones(u('CLIENT_ADMIN'), 'camp1');
    expect(z.zones).toEqual([{ zoneKey: 'su-Z', zoneLabel: 'North Head · E-su-Z', salesUsers: 2, redemptions: 0, cards: 0 }]);
  });

  it('a BROKEN reporting chain is listed separately with the broken edge — not lumped into "no ZNM above"', async () => {
    const p = makePrisma();
    p.salesUser.findMany = jest.fn(async () => [
      person('su-N', null, 'NSM', 'Nat Head'),
      person('su-L', 'su-N', 'XSR', 'Rep L'), // genuinely no ZNM above
      person('su-G', 'ghost-elsewhere', 'SO', 'Orphan SO'), // manager not in this tenant
      person('su-H', 'su-G', 'XSR', 'Rep H'),
      person('su-P', 'su-Q', 'ASM', 'Loop P'),
      person('su-Q', 'su-P', 'SO', 'Loop Q'),
    ]);
    p.scratchRedemption.groupBy = jest.fn(async () => [{ zoneKey: 'UNZONED', _count: { _all: 3 }, _sum: { cardCount: 4 } }]);
    p.scratchCampaign.findFirst = jest.fn(async () => CAMPAIGN);
    const z = await svcOf(p).zones(u('CLIENT_ADMIN', { clientId: 'bajaj' }), 'camp1');
    expect(z.unzoned).toEqual({ salesUsers: 2, redemptions: 3, cards: 4 }); // N + L only
    expect(z.brokenChains.total).toBe(4);
    expect(z.brokenChains.items).toEqual([
      { salesUserId: 'su-P', person: 'Loop P · E-su-P', reason: 'CYCLE', detail: 'Reporting loop: Loop Q · E-su-Q reports to Loop P · E-su-P, who is below them' },
      { salesUserId: 'su-Q', person: 'Loop Q · E-su-Q', reason: 'CYCLE', detail: 'Reporting loop: Loop P · E-su-P reports to Loop Q · E-su-Q, who is below them' },
      { salesUserId: 'su-G', person: 'Orphan SO · E-su-G', reason: 'DANGLING', detail: "Orphan SO · E-su-G reports to someone who is not in this company's hierarchy" },
      { salesUserId: 'su-H', person: 'Rep H · E-su-H', reason: 'DANGLING', detail: "Orphan SO · E-su-G reports to someone who is not in this company's hierarchy" },
    ]);
    expect(z.zoneLevelLabel).toBe('ZH');
  });

  it('a stored key that is not a ZNM id (pre-ZNM free text) is still listed, labelled as-is', async () => {
    const p = makePrisma();
    p.salesUser.findMany = jest.fn(async () => [person('su-N', null, 'NSM', 'Nat Head')]);
    p.scratchRedemption.groupBy = jest.fn(async () => [{ zoneKey: 'NORTH', _count: { _all: 1 }, _sum: { cardCount: 2 } }]);
    const z = await svcOf(p).zones(u('CLIENT_ADMIN'), 'camp1');
    expect(z.zones).toEqual([{ zoneKey: 'NORTH', zoneLabel: 'NORTH', salesUsers: 0, redemptions: 1, cards: 2 }]);
  });
});

describe('redemption rows — zone label', () => {
  it('a ZNM-id zone key is labelled "Name · CODE"; UNZONED reads "No zone"', async () => {
    const p = makePrisma();
    const base = p.salesUser.findMany;
    p.salesUser.findMany = jest.fn(async (args: any) =>
      args?.where?.id?.in
        ? [{ id: 'su-Z', employeeCode: 'PLD-ZNM', isActive: true, deletedAt: null, user: { name: 'Test ZNM North' } }].filter((r) => args.where.id.in.includes(r.id))
        : base(args),
    );
    p.scratchRedemption.findMany = jest.fn(async () => [redemptionRow({ id: 'r1', zoneKey: 'su-Z' }), redemptionRow({ id: 'r2', zoneKey: 'UNZONED' })]);
    p.scratchRedemption.count = jest.fn(async () => 2);
    const list = await svcOf(p).redemptions(u('CLIENT_ADMIN'), 'camp1', {});
    expect(list.items.map((i: any) => [i.zoneKey, i.zoneLabel])).toEqual([
      ['su-Z', 'Test ZNM North · PLD-ZNM'],
      ['UNZONED', 'No zone'],
    ]);
  });
});

describe('controllers — role matrix + guards', () => {
  const roles = (proto: object, name: string): string[] => Reflect.getMetadata(ROLES_KEY, (proto as any)[name]) ?? [];
  const sales = ['SALES_HO', 'SALES_STATE_HEAD', 'SALES_ASM', 'SALES_SO', 'SALES_ISR'];
  it('every route is a GET (MIS read-only, OQ-10); readers = SALES + ZONAL_ADMIN + HO + Gifsy + MIS; zones = HO + Gifsy + MIS; never GIFSY_STAFF', () => {
    expect(roles(ScratchMeController.prototype, 'me')).toEqual([...sales, 'ZONAL_ADMIN', 'CLIENT_ADMIN', 'GIFSY_ADMIN', 'MIS_USER']);
    for (const m of ['dashboard', 'redemptions', 'exportRedemptions', 'redemptionHistory', 'unclaimed', 'unclaimedXlsx']) {
      expect(roles(ScratchReportsController.prototype, m)).toEqual([...sales, 'ZONAL_ADMIN', 'CLIENT_ADMIN', 'GIFSY_ADMIN', 'MIS_USER']);
    }
    expect(roles(ScratchReportsController.prototype, 'zones')).toEqual(['CLIENT_ADMIN', 'GIFSY_ADMIN', 'MIS_USER']);
    for (const [proto, names] of [
      [ScratchMeController.prototype, ['me']],
      [ScratchReportsController.prototype, ['dashboard', 'redemptions', 'exportRedemptions', 'redemptionHistory', 'unclaimed', 'unclaimedXlsx', 'zones']],
    ] as const) {
      for (const n of names) {
        expect(Reflect.getMetadata(METHOD_METADATA, (proto as any)[n])).toBe(RequestMethod.GET);
        expect(roles(proto, n)).not.toContain('GIFSY_STAFF');
      }
    }
  });
  it('both controllers sit behind ScratchFeatureGuard', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, ScratchMeController)).toContain(ScratchFeatureGuard);
    expect(Reflect.getMetadata(GUARDS_METADATA, ScratchReportsController)).toContain(ScratchFeatureGuard);
  });
  it('the module wires up (DI)', async () => {
    @Global()
    @Module({ providers: [{ provide: PrismaService, useValue: {} }], exports: [PrismaService] })
    class FakeGlobals {}
    const mod = await Test.createTestingModule({ imports: [FakeGlobals, ScratchReportsModule] }).compile();
    expect(mod.get(ScratchReportsService)).toBeInstanceOf(ScratchReportsService);
    await mod.close();
  });
});

describe('self-dealing flags (audit 2026-11-30) — HO / Gifsy / MIS only', () => {
  const risky = () => [
    redemptionRow({ id: 'r1', redeemedBySalesUserId: 'su-X', outletId: 'o1', outletMobile: '9000000002', upiIdSnapshot: null, outlet: { outletCode: '111111', name: 'A', inList: true, upiId: null } }),
    redemptionRow({ id: 'r2', redeemedBySalesUserId: 'su-X', outletId: 'o2', outletMobile: '9111111112', upiIdSnapshot: 'ok@ybl', outlet: { outletCode: '222222', name: 'B', inList: true, upiId: 'ok@ybl' } }),
  ];
  const staff = [{ phone: '+919000000002', name: 'Old SO', status: 'INACTIVE', deletedAt: null }];

  it('HO / MIS / Gifsy rows carry the flags (inactive staff phone ⇒ STAFF_MOBILE); clean rows carry []', async () => {
    for (const [role, extra] of [['CLIENT_ADMIN', {}], ['MIS_USER', {}], ['GIFSY_ADMIN', { assumed: true }]] as const) {
      const out = await svcOf(makePrisma({ rows: risky(), staff })).redemptions(u(role, extra), 'camp1', {});
      const byId = Object.fromEntries(out.items.map((r: any) => [r.id, r.flags]));
      expect(byId.r1).toEqual([{ code: 'STAFF_MOBILE', message: expect.stringMatching(/Old SO \(inactive/) }]);
      expect(byId.r2).toEqual([]);
    }
  });

  it('staff of EVERY status is loaded for flags, only staff roles', async () => {
    const p = makePrisma({ rows: risky(), staff });
    await svcOf(p).redemptions(u('CLIENT_ADMIN'), 'camp1', {});
    const where = p.user.findMany.mock.calls[0][0].where;
    expect(where).toEqual({ clientId: T, role: { in: expect.arrayContaining(['SALES_ISR', 'CLIENT_ADMIN']) } });
  });

  it('SALES never receive flags (null) and cannot filter by them', async () => {
    const p = makePrisma({ rows: risky(), staff });
    const out = await svcOf(p).redemptions(u('SALES_HO'), 'camp1', {});
    expect(out.items.every((r: any) => r.flags === null)).toBe(true);
    expect(p.user.findMany).not.toHaveBeenCalled();
    await expect(svcOf(makePrisma()).redemptions(u('SALES_HO'), 'camp1', { flagged: 'true' })).rejects.toThrow(ForbiddenException);
  });

  it('flagged=true narrows the list + export to the flagged ids', async () => {
    const p = makePrisma({ rows: risky(), staff });
    await svcOf(p).redemptions(u('CLIENT_ADMIN'), 'camp1', { flagged: 'true' });
    const listCall = p.scratchRedemption.findMany.mock.calls.find((c: any[]) => c[0].take !== undefined)[0];
    expect(JSON.stringify(listCall.where)).toContain('"id":{"in":["r1"]}');
    const e = makePrisma({ rows: risky(), staff });
    const out = await svcOf(e).exportRedemptions(u('MIS_USER'), 'camp1', { flagged: 'true' });
    expect((out.items as any[]).find((r) => r.id === 'r1').flags[0].code).toBe('STAFF_MOBILE');
  });

  it('dashboard "Needs attention": counts per rule + the rules as text for HO; null for SALES', async () => {
    const d = await svcOf(makePrisma({ rows: risky(), staff })).dashboard(u('CLIENT_ADMIN'), 'camp1');
    expect(d.needsAttention.selfDealing).toMatchObject({
      redemptions: 1,
      byRule: { STAFF_MOBILE: 1, STAFF_UPI: 0, REP_MANY_NEW_OUTLETS: 0, REP_SHARED_UPI_NAME: 0 },
      rules: expect.arrayContaining([expect.stringMatching(/phone of a staff member/)]),
    });
    const s2 = await svcOf(makePrisma({ rows: risky(), staff })).dashboard(u('SALES_HO'), 'camp1');
    expect(s2.needsAttention.selfDealing).toBeNull();
  });
});

// ── "Hide the tier from reps and outlets" (owner 2026-12-07, tenant-scoped) ──
describe('hide the tier (SALES_ISR + scratchHideTier ON)', () => {
  const withFeatures = (features: Record<string, unknown>) => {
    const p = makePrisma();
    p.client.findUnique = jest.fn(async () => ({ features: { scratchCards: true, ...features }, status: 'ACTIVE' }));
    return p;
  };
  const ON = { scratchHideTier: true };

  it('/me: ISR + ON ⇒ no clubs, one cards-in-hand total, tierHidden, no Allocate / Card history; SO and ISR (OFF) unchanged', async () => {
    const isr = await svcOf(withFeatures(ON)).me(u('SALES_ISR'));
    expect(isr.tierHidden).toBe(true);
    expect(isr.campaigns[0].clubs).toEqual([]);
    expect(isr.campaigns[0]).toMatchObject({ cardsInHand: 3 });
    expect(isr.nav).toMatchObject({ allocate: false, cardHistory: false });
    expect(JSON.stringify(isr)).not.toMatch(/Gold|club1/);
    const so = await svcOf(withFeatures(ON)).me(u('SALES_ASM'));
    expect(so.tierHidden).toBe(false);
    expect(so.campaigns[0].clubs).toEqual([expect.objectContaining({ name: 'Gold' })]);
    const off = await svcOf(withFeatures({})).me(u('SALES_ISR'));
    expect(off.tierHidden).toBe(false);
    expect(off.campaigns[0].clubs).toHaveLength(1);
  });

  it('transactions: ISR + ON ⇒ club null on every row; a club filter is refused (never silently ignored); HO unchanged', async () => {
    const out = await svcOf(withFeatures(ON)).redemptions(u('SALES_ISR'), 'camp1', {});
    expect(out.items[0].club).toBeNull();
    expect(JSON.stringify(out)).not.toMatch(/Gold|club1/);
    await expect(svcOf(withFeatures(ON)).redemptions(u('SALES_ISR'), 'camp1', { clubId: 'club1' })).rejects.toThrow('Card tiers are not shown on your login');
    const ho = await svcOf(withFeatures(ON)).redemptions(u('CLIENT_ADMIN'), 'camp1', { clubId: 'club1' });
    expect(ho.items[0].club).toEqual({ id: 'club1', name: 'Gold' });
  });

  it('dashboard: ISR + ON ⇒ ONE combined "All cards" row (sums), removed holders without clubs', async () => {
    const p = withFeatures(ON);
    p.$queryRaw = jest.fn(async () => []);
    p.scratchClub.findMany = jest.fn(async () => [{ id: 'club1', name: 'Gold', sortOrder: 1 }, { id: 'club2', name: 'Elite', sortOrder: 2 }]);
    const alloc = {
      distributionBalances: noBalances(),
      removedHoldersInternal: jest.fn(async () => ({
        total: 5,
        byClub: [{ clubId: 'club1', clubName: 'Gold', count: 2 }, { clubId: 'club2', clubName: 'Elite', count: 3 }],
        rows: [
          { salesUserId: 's', name: 'R', employeeCode: null, clubId: 'club1', clubName: 'Gold', count: 2 },
          { salesUserId: 's', name: 'R', employeeCode: null, clubId: 'club2', clubName: 'Elite', count: 3 },
        ],
      })),
    };
    const d = await new ScratchReportsService(p, alloc as any).dashboard(u('SALES_ISR'), 'camp1');
    expect(d.clubs).toEqual([expect.objectContaining({ id: 'ALL', name: 'All cards', created: null, inPool: null, issuedValuePaise: null })]);
    // ONE row per holder, clubs merged (audit 2026-12-08)
    expect(d.removedHolders).toMatchObject({ total: 5, byClub: [], rows: [expect.objectContaining({ salesUserId: 's', clubId: '', clubName: '', count: 5 })] });
    expect(d.removedHolders.rows).toHaveLength(1);
    expect(JSON.stringify(d)).not.toMatch(/Gold|Elite|club1|club2/);
    const so = await new ScratchReportsService(withFeatures(ON), allocation() as any).dashboard(u('SALES_ASM'), 'camp1');
    expect(so.clubs.map((c: any) => c.name)).toEqual(['Gold']);
  });
});

describe('"Outlet beats + ISR mapping" — transactions list + export (owner 2026-12-08)', () => {
  const mapped = (on: boolean) => {
    const p = makePrisma({ rows: [redemptionRow({ outlet: { outletCode: '', name: 'Ravi Kirana', inList: false, beatName: 'Andheri Mon', mappedSalesUserId: 'su-X' } })] });
    p.client.findUnique = jest.fn(async () => ({ features: { scratchCards: true, ...(on ? { scratchOutletMapping: true } : {}) }, status: 'ACTIVE' }));
    const edges = p.salesUser.findMany;
    p.salesUser.findMany = jest.fn(async (args: any) =>
      args.where.id?.in
        ? [{ id: 'su-X', employeeCode: 'ISR1', deletedAt: null, user: { name: 'Ravi' } }].filter((s) => args.where.clientId === T && args.where.id.in.includes(s.id))
        : edges(args),
    );
    return p;
  };

  it('ON: every row carries beatName + mappedIsr ("Name · CODE"), list + export say mappingEnabled; labels read tenant-scoped', async () => {
    const p = mapped(true);
    const out: any = await svcOf(p).redemptions(u('CLIENT_ADMIN'), 'camp1', {});
    expect(out.mappingEnabled).toBe(true);
    expect(out.items[0]).toMatchObject({ outletCode: '', beatName: 'Andheri Mon', mappedIsr: 'Ravi · ISR1' });
    const labelCall = p.salesUser.findMany.mock.calls.find((c: any) => c[0].where.id?.in)[0];
    expect(labelCall.where.clientId).toBe(T);
    const ex: any = await svcOf(mapped(true)).exportRedemptions(u('CLIENT_ADMIN'), 'camp1', {});
    expect(ex.mappingEnabled).toBe(true);
    expect(ex.items[0]).toMatchObject({ beatName: 'Andheri Mon', mappedIsr: 'Ravi · ISR1' });
  });

  it('ON: an unmapped outlet reads "Unmapped"', async () => {
    const p = mapped(true);
    p.scratchRedemption.findMany = jest.fn(async () => [redemptionRow({ outlet: { outletCode: '1', name: 'X', inList: true, beatName: null, mappedSalesUserId: null } })]);
    const out: any = await svcOf(p).redemptions(u('CLIENT_ADMIN'), 'camp1', {});
    expect(out.items[0]).toMatchObject({ beatName: null, mappedIsr: 'Unmapped' });
  });

  it('OFF: rows and the response are exactly as before (no beat / ISR fields)', async () => {
    const p = mapped(false);
    const out: any = await svcOf(p).redemptions(u('CLIENT_ADMIN'), 'camp1', {});
    expect(out).not.toHaveProperty('mappingEnabled');
    expect(out.items[0]).not.toHaveProperty('beatName');
    expect(out.items[0]).not.toHaveProperty('mappedIsr');
    expect(JSON.stringify(out)).not.toMatch(/Ravi · ISR1|Andheri Mon/);
  });
});

// ── Gifsy "Get link" hand-over (audit 2026-12-08): ONE rule everywhere — not a delivery problem, shown as handed over ──
describe('Gifsy hand-over (current link is a ROTATE token, no message carries it)', () => {
  it('transactions: linkHandedOver true, no delivery problem; the lookup is one tenant-scoped batch', async () => {
    const p = makePrisma({ rows: [redemptionRow({ linkTokenHash: 'h-rot', messages: [] })] });
    p.scratchLinkToken.findMany = jest.fn(async () => [{ hash: 'h-rot' }]);
    const out = await svcOf(p).redemptions(u('CLIENT_ADMIN'), 'camp1', {});
    expect(out.items[0]).toMatchObject({ linkHandedOver: true, delivery: [], deliveryProblem: false });
    expect(p.scratchLinkToken.findMany).toHaveBeenCalledWith({ where: { clientId: T, hash: { in: ['h-rot'] }, source: 'ROTATE' }, select: { hash: true } });
    const plain = await svcOf().redemptions(u('CLIENT_ADMIN'), 'camp1', {});
    expect(plain.items[0].linkHandedOver).toBe(false);
  });
});

describe('summary insights (owner 2026-12-09) — rates, people / zone tables, charts', () => {
  // Real Allocate-tree balances (computeBalances) over EDGES: pool→N→Z→A→X ×10, pool→N→Z→A→R (removed) ×4; X redeemed 6
  // (4 scratched), R redeemed 3 (3 scratched). Stored zone of every redemption: su-Z.
  const { computeBalances } = jest.requireActual('../allocation/allocation.rules');
  const hop = (path: (string | null)[], count: number) =>
    path.slice(1).map((to, i) => ({ clubId: 'club1', kind: 'ALLOCATE', from: path[i], to, count }));
  const balances = computeBalances({
    hops: [...hop([null, 'su-N', 'su-Z', 'su-A', 'su-X'], 10), ...hop([null, 'su-N', 'su-Z', 'su-A', 'su-R'], 4)],
    held: [{ salesUserId: 'su-X', clubId: 'club1', count: 4 }, { salesUserId: 'su-R', clubId: 'club1', count: 1 }],
    redeemed: [{ salesUserId: 'su-X', clubId: 'club1', count: 6 }, { salesUserId: 'su-R', clubId: 'club1', count: 3 }],
    edges: EDGES,
  });
  const people = EDGES.map((e, i) => ({
    id: e.id, name: e.id, employeeCode: `E-${e.id}`, reportingToId: e.reportingToId, isActive: e.isActive, removed: e.deletedAt != null,
    levelCode: LEVEL[e.id] ?? 'XSR', levelName: LEVEL[e.id] ?? 'XSR', level: i + 1,
  }));
  const alloc = () => ({
    removedHoldersInternal: jest.fn(async () => ({ total: 0, byClub: [], rows: [] })),
    distributionBalances: jest.fn(async () => ({ people, edges: EDGES, balances })),
  });
  const prismaWith = (features: Record<string, unknown> = {}) => {
    const p = makePrisma();
    p.client.findUnique = jest.fn(async () => ({ features: { scratchCards: true, ...features }, status: 'ACTIVE' }));
    p.$queryRaw = jest.fn(async (strings: TemplateStringsArray) => {
      const sql = strings.join('?');
      if (sql.includes('"revealedAt" IS NOT NULL') && sql.includes('GROUP BY 1, 2, 3')) return [
        { salesUserId: 'su-X', clubId: 'club1', zoneKey: 'su-Z', count: 4 },
        { salesUserId: 'su-R', clubId: 'club1', zoneKey: 'su-Z', count: 3 },
      ];
      if (sql.includes('to_char')) return [{ day: new Date(NOW + 330 * 60_000).toISOString().slice(0, 10), cards: 9, redemptions: 2 }];
      return [];
    });
    p.scratchRedemption.groupBy = jest.fn(async ({ by }: any) =>
      by.includes('zoneKey') ? [{ zoneKey: 'su-Z', _sum: { cardCount: 9 } }] : [{ outletProgress: 'SCRATCHING', _count: { _all: 1 }, _sum: { cardCount: 2 } }],
    );
    // Zone labels: one read of the stored ZNM ids only (zoneLabeller); the viewer reads the plain edges.
    p.salesUser.findMany = jest.fn(async ({ where }: any) => {
      if (where.clientId !== T) return [];
      if (where.id?.in) return EDGES.filter((e) => where.id.in.includes(e.id)).map((e) => ({ ...e, employeeCode: `E-${e.id}`, user: { name: `Name ${e.id}` } }));
      return EDGES;
    });
    return p;
  };
  const dash = async (role: string, features: Record<string, unknown> = {}) => {
    const p = prismaWith(features);
    const a = alloc();
    const d = await new ScratchReportsService(p, a as any).dashboard(u(role), 'camp1');
    return { d, p, a };
  };

  it('HO: brand rates (pool-allocated base), one row per top person, zone table, club chart, IST days', async () => {
    const { d, a, p } = await dash('CLIENT_ADMIN');
    expect(a.distributionBalances).toHaveBeenCalledWith(T, 'camp1');
    const i = d.insights;
    expect(i.basis).toBe('BRAND');
    expect(i.scope).toMatchObject({ received: 14, redeemed: 9, scratched: 7, redeemedRate: { count: 9, of: 14, pct: 64.3 }, scratchedRate: { count: 7, of: 9, pct: 77.8 } });
    expect(i.people).toMatchObject({ level: 'TOP', rows: [expect.objectContaining({ salesUserId: 'su-N', received: 14, redeemed: 9, scratched: 7 })] });
    expect(i.people!.rows).toHaveLength(1);
    // Zones: ONLY the zone stored on each redemption — redeemed / scratched / scratched %, no received, no hierarchy walk.
    expect(i.zones!.rows).toEqual([{ zoneKey: 'su-Z', zoneLabel: 'Name su-Z · E-su-Z', redeemed: 9, scratched: 7, scratchedRate: { count: 7, of: 9, pct: 77.8 } }]);
    expect(p.salesUser.findMany.mock.calls.some((c: any[]) => c[0].select?.hierarchyLevel)).toBe(false);
    expect(i.clubs).toEqual([{ id: 'club1', name: 'Gold', allocated: 14, redeemed: 9, scratched: 7 }]);
    expect(i.daily.days.length).toBeGreaterThanOrEqual(2);
    expect(i.daily.days[i.daily.days.length - 1]).toMatchObject({ cards: 9, redemptions: 2 });
    expect(JSON.stringify(i)).not.toMatch(/Paise|amount/i);
  });

  it('manager (ASM): own figures incl. the whole downline (removed rep too); one row per DIRECT report; no zones; days scoped to the team', async () => {
    const { d, p } = await dash('SALES_ASM');
    const i = d.insights;
    expect(i.basis).toBe('TEAM');
    expect(i.scope).toMatchObject({ received: 14, redeemed: 9, scratched: 7 });
    expect(i.people!.level).toBe('DIRECT');
    expect(i.people!.rows.map((r: any) => r.salesUserId).sort()).toEqual(['su-R', 'su-X']);
    expect(i.people!.rows.find((r: any) => r.salesUserId === 'su-R')).toMatchObject({ removed: true, received: 4, redeemed: 3, scratched: 3 });
    expect(i.zones).toBeNull();
    const dayCall = p.$queryRaw.mock.calls.find((c: any[]) => c[0].join('?').includes('to_char'));
    // The team filter is the dashboard's own scope fragment (Prisma.Sql): me + everyone below me, removed rep included.
    const scope = dayCall.slice(1).find((x: any) => x && typeof x.sql === 'string');
    expect(scope.sql).toContain('"redeemedBySalesUserId" = ANY(');
    expect(dayCall[0].join('?')).toContain('r."createdAt" >= ? AND r."createdAt" < ?');
    expect([...scope.values[0]].sort()).toEqual(['su-A', 'su-R', 'su-X']);
  });

  it('a manager above sees the same person totals the Allocate tree shows for them (ZNM → ASM row = 14 / 9)', async () => {
    const { d } = await dash('SALES_STATE_HEAD');
    expect(d.insights.people!.rows).toEqual([expect.objectContaining({ salesUserId: 'su-A', received: 14, redeemed: 9, scratched: 7 })]);
  });

  it('rep: own figures only, no table, no zones', async () => {
    const { d } = await dash('SALES_ISR');
    expect(d.insights.basis).toBe('SELF');
    expect(d.insights.people).toBeNull();
    expect(d.insights.zones).toBeNull();
    expect(d.insights.scope).toMatchObject({ received: 10, redeemed: 6, scratched: 4, redeemedRate: { pct: 60 } });
    expect(d.insights.clubs).toEqual([expect.objectContaining({ name: 'Gold', allocated: 10 })]);
  });

  it('MIS (read-only): the same brand view as HO — rates, top rows, zones, club chart', async () => {
    const { d } = await dash('MIS_USER');
    expect(d.kind).toBe('MIS');
    expect(d.insights.basis).toBe('BRAND');
    expect(d.insights.scope).toMatchObject({ received: 14, redeemed: 9, scratched: 7 });
    expect(d.insights.people).toMatchObject({ level: 'TOP', rows: [expect.objectContaining({ salesUserId: 'su-N', received: 14 })] });
    expect(d.insights.zones!.rows).toHaveLength(1);
    expect(d.insights.clubs).toEqual([expect.objectContaining({ name: 'Gold', allocated: 14 })]);
  });

  it('hide the tier: ISR + switch ON ⇒ the WHOLE dashboard response is club-free (real, non-empty balances); SO with the switch ON still gets clubs', async () => {
    const { d, a } = await dash('SALES_ISR', { scratchHideTier: true });
    expect(a.distributionBalances).toHaveBeenCalled();
    // the balances really carry club1 figures — they must not leave the server for this login
    expect(d.insights.scope).toMatchObject({ received: 10, redeemed: 6, scratched: 4 });
    expect(d.insights.clubs).toBeNull();
    expect(JSON.stringify(d)).not.toMatch(/Gold|club1/);
    const so = await dash('SALES_ASM', { scratchHideTier: true });
    expect(so.d.insights.clubs).toEqual([expect.objectContaining({ name: 'Gold' })]);
  });

  it('nothing allocated yet ⇒ rates have no base (pct null, shown "—")', async () => {
    const p = prismaWith();
    const a = { ...alloc(), distributionBalances: jest.fn(async () => ({ people, edges: EDGES, balances: new Map() })) };
    p.$queryRaw = jest.fn(async () => []);
    const d = await new ScratchReportsService(p, a as any).dashboard(u('CLIENT_ADMIN'), 'camp1');
    expect(d.insights.scope).toMatchObject({ received: 0, redeemedRate: { pct: null }, scratchedRate: { pct: null } });
    expect(d.insights.daily.days.every((x: any) => x.cards === 0)).toBe(true);
  });
});
