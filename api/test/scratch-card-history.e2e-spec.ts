/**
 * Card History × REAL Postgres (old app CardHistory.tsx; api/src/scratch/history). Executes every raw SQL path of the
 * Cards list (scope, stage, text + person search, paging), the one-card trail and the All-actions feed (every part of
 * the UNION, keyset cursor across pages, person filter) on the migrated schema — incl. the 20261207120000 indexes.
 * Real allocation / retrieval movements come from ScratchAllocationService (so the hops are exactly what production
 * writes); the payout history is two payout-import audit rows (paid, then returned by the bank).
 *
 * HOW TO RUN (never against a shared DB — the harness refuses non-localhost hosts and never reads DATABASE_URL):
 *   WRE_PG_EMBEDDED=pglite npx jest --config ./test/jest-e2e.json scratch-card-history --maxWorkers=1
 *   (or WRE_PG_ADMIN_URL=postgresql://…@localhost:55432/postgres …; or `npm run test:db -- scratch-card-history`).
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { NotFoundException } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { PrismaService } from '../src/prisma/prisma.service';
import { ScratchAllocationService } from '../src/scratch/allocation/scratch-allocation.service';
import { ScratchReportsService } from '../src/scratch/reports/scratch-reports.service';
import { ScratchCardHistoryService } from '../src/scratch/history/card-history.service';
import type { JwtPayload } from '../src/common/decorators/current-user.decorator';
import { DisposableDb, disposableMode, startDisposableDb } from './support/disposable-postgres';

jest.setTimeout(240_000);

const MODE = disposableMode();
const d = MODE ? describe : describe.skip;
const rid = () => randomBytes(4).toString('hex');

d(`Card history × real Postgres [${MODE ?? 'skipped'}]`, () => {
  let db: DisposableDb;
  let prisma: PrismaClient;
  let svc: ScratchCardHistoryService;
  let alloc: ScratchAllocationService;

  beforeAll(async () => {
    db = await startDisposableDb({ poolSize: 10 });
    prisma = db.prisma();
    const ps = prisma as unknown as PrismaService;
    alloc = new ScratchAllocationService(ps);
    svc = new ScratchCardHistoryService(ps, new ScratchReportsService(ps, alloc));
    console.log(`[card-history] ${db.mode} database ${db.databaseName}: ${db.migrationsApplied} migrations applied`);
  });
  afterAll(async () => {
    if (db) await db.dispose();
  });

  /**
   * N(NSM) → Z(ZNM) → A(ASM) → S(SO) → X(XSR); Z2(ZNM, sibling) → Y(XSR). Six pool cards c0…c5.
   * HO allocates 3 → X (c0 c1 c2); takes c0 back to the pool; allocates 2 → Y (c0 c3). X redeems c1 (scratched,
   * approved, paid, then returned by the bank).
   */
  async function world() {
    const t = `t${rid()}`;
    await prisma.client.create({
      data: {
        id: t, internalName: t, status: 'ACTIVE', onboardedAt: new Date(),
        branding: {}, features: { scratchCards: true }, approvalHierarchy: {}, notifications: {}, invoicing: {}, wallet: {},
      },
    });
    const lvl: Record<string, string> = {};
    for (const [i, code] of ['XSR', 'SO', 'ASM', 'ZNM', 'NSM'].entries()) {
      lvl[code] = (await prisma.salesHierarchyLevel.create({ data: { clientId: t, code, name: code, level: i + 1 } })).id;
    }
    const ids: Record<string, string> = {};
    const jwt: Record<string, JwtPayload> = {};
    const mk = async (key: string, parent: string | null, role: string, code: string) => {
      const userId = `u_${key}_${rid()}`;
      await prisma.user.create({ data: { id: userId, clientId: t, phone: `9${rid()}`, name: `Person ${key}`, role: role as never, status: 'ACTIVE' } });
      const su = await prisma.salesUser.create({
        data: { clientId: t, userId, hierarchyLevelId: lvl[code], employeeCode: `E-${key}`, reportingToId: parent ? ids[parent] : null },
      });
      ids[key] = su.id;
      jwt[key] = { sub: userId, role, clientId: t, phone: '', name: key };
    };
    await mk('N', null, 'SALES_HO', 'NSM');
    await mk('Z', 'N', 'SALES_STATE_HEAD', 'ZNM');
    await mk('A', 'Z', 'SALES_ASM', 'ASM');
    await mk('S', 'A', 'SALES_SO', 'SO');
    await mk('X', 'S', 'SALES_ISR', 'XSR');
    await mk('Z2', 'N', 'SALES_STATE_HEAD', 'ZNM');
    await mk('Y', 'Z2', 'SALES_ISR', 'XSR');
    const adminId = `u_admin_${rid()}`;
    await prisma.user.create({ data: { id: adminId, clientId: t, phone: `8${rid()}`, name: 'Hema', role: 'CLIENT_ADMIN', status: 'ACTIVE' } });
    const admin: JwtPayload = { sub: adminId, role: 'CLIENT_ADMIN', clientId: t, phone: '', name: 'Hema' };
    const campaign = await prisma.scratchCampaign.create({
      data: {
        clientId: t, code: 'DIW', name: 'Diwali', cardPrefix: 'PL', createdById: adminId, redemptionOn: true,
        startsAt: new Date(Date.now() - 86_400_000), endsAt: new Date(Date.now() + 86_400_000),
      },
    });
    const club = await prisma.scratchClub.create({ data: { clientId: t, campaignId: campaign.id, name: 'Gold', sortOrder: 1, minCases: 1, capPerOutlet: 6, hasCards: true } });
    const batch = await prisma.scratchStockBatch.create({
      data: { clientId: t, campaignId: campaign.id, source: 'EXCEL', fileName: 'cards.xlsx', lines: [], cardCount: 6, totalPaise: 0n, createdById: adminId },
    });
    const num = (i: number) => `PL-AAAA000${i}`;
    for (let i = 0; i < 6; i++) {
      await prisma.scratchCard.create({ data: { clientId: t, campaignId: campaign.id, clubId: club.id, stockBatchId: batch.id, cardNumber: num(i) } });
    }
    const cards = Object.fromEntries((await prisma.scratchCard.findMany({ where: { clientId: t } })).map((c) => [c.cardNumber, c.id]));
    const c = (i: number) => cards[num(i)];

    await alloc.allocate(admin, campaign.id, { idempotencyKey: randomUUID(), clubId: club.id, toSalesUserId: ids.X, count: 3 });
    await alloc.retrieve(admin, campaign.id, { idempotencyKey: randomUUID(), clubId: club.id, fromSalesUserId: ids.X, count: 1 });
    await alloc.allocate(admin, campaign.id, { idempotencyKey: randomUUID(), clubId: club.id, toSalesUserId: ids.Y, count: 2 });

    // X redeems c1: scratched, approved, in a payment file, paid, then returned by the bank.
    const outlet = await prisma.scratchOutlet.create({ data: { clientId: t, campaignId: campaign.id, outletCode: '1000001', outletCodeKey: '1000001', name: 'Sharma Stores', inList: true, nameSource: 'UPLOAD' } });
    const red = await prisma.scratchRedemption.create({
      data: {
        clientId: t, campaignId: campaign.id, outletId: outlet.id, clubId: club.id, ref: 'SC-DIW-000001',
        redeemedByUserId: jwt.X.sub, redeemedBySalesUserId: ids.X, zoneKey: ids.Z, outletMobile: '9876500001',
        casesBefore: 0, casesAfter: 10, cardCount: 1, totalAmountPaise: 5_000n,
        otpCodeId: `otp-${rid()}`, idempotencyKey: `k-${rid()}`, linkTokenHash: `h-${rid()}`, linkIssuedAt: new Date(), outletProgress: 'SCRATCHED',
      },
    });
    const now = Date.now();
    await prisma.scratchCard.update({
      where: { id: c(1) },
      data: {
        status: 'ISSUED', holderSalesUserId: null, redemptionId: red.id, slot: 1, amountPaise: 5_000n, drawnAt: new Date(now + 1_000),
        revealedAt: new Date(now + 2_000), approvalStatus: 'APPROVED', approvedAt: new Date(now + 3_000), approvedById: adminId,
        payoutStatus: 'FAILED', payoutFailureReason: 'Account closed',
      },
    });
    const exp = await prisma.scratchPayoutExport.create({
      data: { clientId: t, campaignId: campaign.id, seq: 1, cardCount: 1, totalPaise: 5_000n, createdById: adminId, fileName: 'PAY-DIW-1.xlsx', fileSha256: 'x', status: 'RECONCILED' },
    });
    await prisma.scratchPayoutExportCard.create({
      data: { clientId: t, exportId: exp.id, cardId: c(1), amountPaise: 5_000n, upiSnapshot: 'a@upi', outcome: 'FAILED', outcomeAt: new Date(now + 5_000), utr: 'UTR1', createdAt: new Date(now + 4_000) },
    });
    const meta = (source: string) => ({ clientId: t, campaignId: campaign.id, source, exportCode: 'PAY-DIW-1', cardNumber: num(1) });
    await prisma.auditLog.create({
      data: { actorId: adminId, action: 'UPDATE', entityType: 'ScratchCard', entityId: c(1), createdAt: new Date(now + 4_500),
        oldValues: { payoutStatus: 'EXPORTED' }, newValues: { payoutStatus: 'PAID', utr: 'UTR1', paidDay: '2026-12-01' }, metadata: meta('payout-import') },
    });
    await prisma.auditLog.create({
      data: { actorId: adminId, action: 'UPDATE', entityType: 'ScratchCard', entityId: c(1), createdAt: new Date(now + 5_000),
        oldValues: { payoutStatus: 'PAID', utr: 'UTR1', returnedUtr: 'UTR1' }, newValues: { payoutStatus: 'FAILED', reason: 'Account closed', bankReturn: true }, metadata: meta('payout-import:bank-return') },
    });
    return { t, ids, jwt, admin, campaignId: campaign.id, c, num };
  }

  it('the 20261207120000 indexes exist on the migrated schema', async () => {
    const rows = await prisma.$queryRaw<{ indexname: string }[]>`SELECT indexname FROM pg_indexes WHERE indexname LIKE '%campaignId_createdAt_idx' OR indexname LIKE 'scratch_payout_export_cards_exportId_%' OR indexname LIKE 'scratch_cards_campaignId_%At_idx'`;
    const names = rows.map((r) => r.indexname);
    for (const n of [
      'scratch_cards_campaignId_revealedAt_idx', 'scratch_cards_campaignId_approvedAt_idx', 'scratch_allocations_campaignId_createdAt_idx',
      'scratch_stock_batches_campaignId_createdAt_idx', 'scratch_payout_export_cards_exportId_createdAt_idx', 'scratch_payout_export_cards_exportId_outcomeAt_idx',
    ]) expect(names).toContain(n);
  });

  it('HO: every card, stage + text + person search, keyset paging', async () => {
    const w = await world();
    const all = await svc.list(w.admin, w.campaignId, {});
    expect(all.total).toBe(6);
    expect(all.items.map((i) => i.cardNumber)).toEqual([0, 1, 2, 3, 4, 5].map(w.num));
    expect(all.items.find((i) => i.cardNumber === w.num(1))).toMatchObject({ stage: 'PAYMENT_FAILED', ref: 'SC-DIW-000001', amountPaise: '5000' });
    expect((await svc.list(w.admin, w.campaignId, { stage: 'HELD' })).items.map((i) => i.cardNumber)).toEqual([w.num(0), w.num(2), w.num(3)]);
    expect((await svc.list(w.admin, w.campaignId, { q: 'pl-aaaa0004' })).items.map((i) => i.cardNumber)).toEqual([w.num(4)]);
    expect((await svc.list(w.admin, w.campaignId, { q: 'Sharma' })).items.map((i) => i.cardNumber)).toEqual([w.num(1)]);
    // person search: everything that touched Y (c0, c3)
    expect((await svc.list(w.admin, w.campaignId, { q: 'Person Y' })).items.map((i) => i.cardNumber)).toEqual([w.num(0), w.num(3)]);
    const p1 = await svc.list(w.admin, w.campaignId, { limit: 4 });
    expect(p1.nextCursor).toBe(w.num(3));
    const p2 = await svc.list(w.admin, w.campaignId, { limit: 4, cursor: p1.nextCursor! });
    expect(p2.items.map((i) => i.cardNumber)).toEqual([w.num(4), w.num(5)]);
    expect(p2.total).toBeNull();
  });

  it('SALES (SO): own team incl. a card taken back and moved to another team (shown as such); a sibling-team card is 404', async () => {
    const w = await world();
    const so = await svc.list(w.jwt.S, w.campaignId, {});
    expect(so.items.map((i) => i.cardNumber)).toEqual([w.num(0), w.num(1), w.num(2)]);
    expect(so.items[0]).toMatchObject({ stage: 'OTHER_TEAM', holder: null, lastChangedAt: null });
    expect(so.items[2]).toMatchObject({ stage: 'HELD', holder: { name: 'Person X' } });
    await expect(svc.detail(w.jwt.S, w.campaignId, w.c(3))).rejects.toBeInstanceOf(NotFoundException);
    const c0 = await svc.detail(w.jwt.S, w.campaignId, w.c(0));
    expect(c0.trail.map((e) => e.type)).toEqual(['CREATED', 'ALLOCATED', 'RETRIEVED', 'OUTSIDE_TEAM']);
    expect(c0.trail[3]).toMatchObject({ outsideKind: 'OTHER_TEAM', noTime: true });
    expect(c0.trail[0].batch).toEqual({ source: 'EXCEL', fileName: null });
    expect(JSON.stringify(c0)).not.toMatch(/Person Y|Person Z2|Person N|Person A"/);
    // the stage filter never reports another team's card
    expect((await svc.list(w.jwt.S, w.campaignId, { stage: 'HELD' })).items.map((i) => i.cardNumber)).toEqual([w.num(2)]);
    // a lone rep is refused
    await expect(svc.list(w.jwt.X, w.campaignId, {})).rejects.toThrow(/nobody below you/);
  });

  it('trail: the full payout history (paid, then returned by the bank) from the audit rows', async () => {
    const w = await world();
    const ho = await svc.detail(w.admin, w.campaignId, w.c(1));
    const types = ho.trail.map((e) => e.type);
    expect(types).toEqual(['CREATED', 'ALLOCATED', 'REDEEMED', 'SCRATCHED', 'APPROVED', 'PAYMENT_FILE', 'PAID', 'PAYMENT_RETURNED']);
    expect(ho.trail.find((e) => e.type === 'PAYMENT_RETURNED')).toMatchObject({ utr: 'UTR1', reason: 'Account closed', by: 'Hema (head office)' });
    const so = await svc.detail(w.jwt.S, w.campaignId, w.c(1));
    expect(so.trail.find((e) => e.type === 'PAYMENT_RETURNED')!.reason).toBeNull();
  });

  it('feed: every part runs; newest first across cursor pages with no gaps or repeats; SALES + person filters', async () => {
    const w = await world();
    const seen: Array<{ key: string; at: Date; type: string }> = [];
    let cursor: string | undefined;
    for (let i = 0; i < 20; i++) {
      const page = await svc.actions(w.admin, w.campaignId, { limit: 3, cursor });
      seen.push(...page.items.map((x) => ({ key: x.key, at: x.at, type: x.type })));
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
    expect(new Set(seen.map((s) => s.key)).size).toBe(seen.length);
    for (let i = 1; i < seen.length; i++) expect(seen[i - 1].at.getTime()).toBeGreaterThanOrEqual(seen[i].at.getTime());
    const count = (t: string) => seen.filter((s) => s.type === t).length;
    expect({
      CREATED: count('CREATED'), ALLOCATED: count('ALLOCATED'), RETRIEVED: count('RETRIEVED'), REDEEMED: count('REDEEMED'), SCRATCHED: count('SCRATCHED'),
      APPROVED: count('APPROVED'), PAYMENT_FILE: count('PAYMENT_FILE'), PAID: count('PAID'), PAYMENT_RETURNED: count('PAYMENT_RETURNED'), PAYMENT_FAILED: count('PAYMENT_FAILED'),
    }).toEqual({ CREATED: 6, ALLOCATED: 5, RETRIEVED: 1, REDEEMED: 1, SCRATCHED: 1, APPROVED: 1, PAYMENT_FILE: 1, PAID: 1, PAYMENT_RETURNED: 1, PAYMENT_FAILED: 0 });

    const returned = (await svc.actions(w.admin, w.campaignId, { type: 'PAYMENT_RETURNED' })).items;
    expect(returned).toHaveLength(1);
    expect(returned[0]).toMatchObject({ utr: 'UTR1', from: { kind: 'FILE', file: 'PAY-DIW-1' }, to: { kind: 'OUTLET', code: '1000001' }, by: 'Hema (head office)' });

    const so = (await svc.actions(w.jwt.S, w.campaignId, { limit: 100 })).items;
    expect(so.some((x) => x.type === 'CREATED')).toBe(false);
    expect(so.some((x) => x.card.cardNumber === w.num(3))).toBe(false); // Y only
    expect(so.filter((x) => x.type === 'ALLOCATED').map((x) => x.card.cardNumber).sort()).toEqual([w.num(0), w.num(1), w.num(2)]);
    expect(JSON.stringify(so)).not.toMatch(/Person Y|Person Z2/);

    const y = (await svc.actions(w.admin, w.campaignId, { person: 'Person Y', limit: 100 })).items;
    expect(y.map((x) => `${x.type}:${x.card.cardNumber}`).sort()).toEqual([`ALLOCATED:${w.num(0)}`, `ALLOCATED:${w.num(3)}`]);

    const dated = await svc.actions(w.admin, w.campaignId, { from: '2000-01-01', to: '2000-01-02' });
    expect(dated.items).toEqual([]);
  });
});
