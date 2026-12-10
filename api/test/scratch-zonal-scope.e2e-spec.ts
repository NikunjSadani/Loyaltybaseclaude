/**
 * ZTMSE phase 1 (owner 2026-12-10) — what a zonal admin (role ZONAL_ADMIN, Pladis "ZTMSE") can SEE × REAL Postgres.
 * Proves on the migrated schema + the real raw SQL that a ZTMSE sees ONLY its zone (the ZNM + everyone below, removed
 * people included) — never the NSM's other zone, never another ZTMSE's stock — on:
 *   Transactions (list + Excel), Unclaimed (list, view only: no Resend), Card history (Cards list, one card's trail,
 *   All-actions feed) and the redemption-history Excel; and that it is REFUSED (403) on redeem (OTP / quote / submit)
 *   and approvals. The card moves are real ScratchAllocationService calls (HO pool gives, the ZTMSE's own give and
 *   take-back), so the hops are exactly what production writes.
 *
 * HOW TO RUN (never against a shared DB — the harness refuses non-localhost hosts and never reads DATABASE_URL):
 *   WRE_PG_EMBEDDED=pglite node api/node_modules/jest/bin/jest.js --config api/test/jest-e2e.json scratch-zonal-scope --runInBand
 *   (or WRE_PG_ADMIN_URL=postgresql://…@localhost:55432/postgres …same…). Neither set → skipped.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import * as XLSX from 'xlsx';
import { PrismaService } from '../src/prisma/prisma.service';
import { ScratchAllocationService } from '../src/scratch/allocation/scratch-allocation.service';
import { ScratchReportsService } from '../src/scratch/reports/scratch-reports.service';
import { ScratchHistoryService } from '../src/scratch/reports/scratch-history.service';
import { ScratchCardHistoryService } from '../src/scratch/history/card-history.service';
import { ScratchRedeemService } from '../src/scratch/redeem/scratch-redeem.service';
import { ScratchApprovalsService } from '../src/scratch/approvals/scratch-approvals.service';
import type { JwtPayload } from '../src/common/decorators/current-user.decorator';
import { DisposableDb, disposableMode, startDisposableDb } from './support/disposable-postgres';

jest.setTimeout(240_000);

const MODE = disposableMode();
const d = MODE ? describe : describe.skip;
const rid = () => randomBytes(4).toString('hex');
const sheet = (buf: Buffer, name: string) => XLSX.utils.sheet_to_json<Record<string, unknown>>(XLSX.read(buf, { type: 'buffer' }).Sheets[name]);
const REFUSAL = 'A ZTMSE gives and takes back cards in their zone but cannot redeem — give the cards to a rep.';

d(`ZTMSE zone-only visibility × real Postgres [${MODE ?? 'skipped'}]`, () => {
  let db: DisposableDb;
  let prisma: PrismaClient;
  let alloc: ScratchAllocationService;
  let reports: ScratchReportsService;
  let history: ScratchHistoryService;
  let cardHistory: ScratchCardHistoryService;

  beforeAll(async () => {
    db = await startDisposableDb({ poolSize: 10 });
    prisma = db.prisma();
    const ps = prisma as unknown as PrismaService;
    alloc = new ScratchAllocationService(ps);
    reports = new ScratchReportsService(ps, alloc);
    history = new ScratchHistoryService(ps, reports);
    cardHistory = new ScratchCardHistoryService(ps, reports);
    console.log(`[zonal-scope] ${db.mode} database ${db.databaseName}: ${db.migrationsApplied} migrations applied`);
  });
  afterAll(async () => {
    if (db) await db.dispose();
  });

  /**
   * N(NSM) → Z1(ZNM) → A1(ASM) → X1(XSR) + R1(XSR, removed after redeeming) ; N → Z2(ZNM) → Y2(XSR).
   * T1 = ZTMSE zone Z1 (reports to N) ; T2 = ZTMSE zone Z2 (reports to N) ; T0 = ZTMSE with no zone.
   * Pool 14 cards. HO gives: 4 → X1, 1 → R1, 3 → Y2, 3 → T1, 2 → T2. T1 gives 1 → X1, then takes 1 back from X1.
   * Redemptions (all unclaimed — LINK_SENT): X1 ×2 cards, R1 ×1 (then R1 is removed), Y2 ×2.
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
    for (const [code, name, level] of [['XSR', 'XSR', 1], ['ASM', 'ASM', 3], ['ZNM', 'ZNM', 5], ['NSM', 'NSM', 6], ['ZONAL', 'ZTMSE', 50]] as const) {
      lvl[code] = (await prisma.salesHierarchyLevel.create({ data: { clientId: t, code, name, level } })).id;
    }
    const ids: Record<string, string> = {};
    const jwt: Record<string, JwtPayload> = {};
    const mk = async (key: string, parent: string | null, role: string, code: string, zone?: string) => {
      const userId = `u_${key}_${rid()}`;
      await prisma.user.create({ data: { id: userId, clientId: t, phone: `9${rid()}`, name: `Person ${key}`, role: role as never, status: 'ACTIVE' } });
      const su = await prisma.salesUser.create({
        data: {
          clientId: t, userId, hierarchyLevelId: lvl[code], employeeCode: `E-${key}`, reportingToId: parent ? ids[parent] : null,
          ...(zone ? { zoneZnmId: ids[zone] } : {}),
        },
      });
      ids[key] = su.id;
      jwt[key] = { sub: userId, role, clientId: t, phone: '', name: key };
    };
    await mk('N', null, 'SALES_HO', 'NSM');
    await mk('Z1', 'N', 'SALES_STATE_HEAD', 'ZNM');
    await mk('A1', 'Z1', 'SALES_ASM', 'ASM');
    await mk('X1', 'A1', 'SALES_ISR', 'XSR');
    await mk('R1', 'A1', 'SALES_ISR', 'XSR');
    await mk('Z2', 'N', 'SALES_STATE_HEAD', 'ZNM');
    await mk('Y2', 'Z2', 'SALES_ISR', 'XSR');
    await mk('T1', 'N', 'ZONAL_ADMIN', 'ZONAL', 'Z1');
    await mk('T2', 'N', 'ZONAL_ADMIN', 'ZONAL', 'Z2');
    await mk('T0', null, 'ZONAL_ADMIN', 'ZONAL');
    const adminId = `u_admin_${rid()}`;
    await prisma.user.create({ data: { id: adminId, clientId: t, phone: `8${rid()}`, name: 'Hema', role: 'CLIENT_ADMIN', status: 'ACTIVE' } });
    const admin: JwtPayload = { sub: adminId, role: 'CLIENT_ADMIN', clientId: t, phone: '', name: 'Hema' };
    const campaign = await prisma.scratchCampaign.create({
      data: {
        clientId: t, code: 'DIW', name: 'Diwali', cardPrefix: 'PL', createdById: adminId, redemptionOn: true,
        startsAt: new Date(Date.now() - 86_400_000), endsAt: new Date(Date.now() + 86_400_000),
        settings: { otp: { msg91TemplateId: 'otp-scratch' } },
      },
    });
    const club = await prisma.scratchClub.create({ data: { clientId: t, campaignId: campaign.id, name: 'Gold', sortOrder: 1, minCases: 1, capPerOutlet: 6, hasCards: true } });
    const batch = await prisma.scratchStockBatch.create({
      data: { clientId: t, campaignId: campaign.id, source: 'EXCEL', fileName: 'cards.xlsx', lines: [], cardCount: 14, totalPaise: 0n, createdById: adminId },
    });
    for (let i = 0; i < 14; i++) {
      await prisma.scratchCard.create({ data: { clientId: t, campaignId: campaign.id, clubId: club.id, stockBatchId: batch.id, cardNumber: `PL-AAAA${String(i).padStart(4, '0')}` } });
    }
    const give = (who: JwtPayload, to: string, count: number) =>
      alloc.allocate(who, campaign.id, { idempotencyKey: randomUUID(), clubId: club.id, toSalesUserId: ids[to], count });
    await give(admin, 'X1', 4);
    await give(admin, 'R1', 1);
    await give(admin, 'Y2', 3);
    await give(admin, 'T1', 3);
    await give(admin, 'T2', 2);
    await give(jwt.T1, 'X1', 1); // the ZTMSE's own give into its zone (passes THROUGH Z1 and A1)
    await alloc.retrieve(jwt.T1, campaign.id, { idempotencyKey: randomUUID(), clubId: club.id, fromSalesUserId: ids.X1, count: 1 });

    const held = async (key: string) =>
      (await prisma.scratchCard.findMany({ where: { clientId: t, holderSalesUserId: ids[key], status: 'HELD' }, orderBy: { cardNumber: 'asc' } })).map((c) => c.id);
    let seq = 0;
    const redeem = async (key: string, cardIds: string[], zone: string) => {
      seq++;
      const outlet = await prisma.scratchOutlet.create({
        data: { clientId: t, campaignId: campaign.id, outletCode: `100000${seq}`, outletCodeKey: `100000${seq}`, name: `Shop ${key}`, inList: true, nameSource: 'UPLOAD' },
      });
      const red = await prisma.scratchRedemption.create({
        data: {
          clientId: t, campaignId: campaign.id, outletId: outlet.id, clubId: club.id, ref: `SC-DIW-${String(seq).padStart(6, '0')}`,
          redeemedByUserId: jwt[key].sub, redeemedBySalesUserId: ids[key], zoneKey: ids[zone], outletMobile: `98765000${String(seq).padStart(2, '0')}`,
          casesBefore: 0, casesAfter: 10, cardCount: cardIds.length, totalAmountPaise: 5_000n * BigInt(cardIds.length),
          otpCodeId: `otp-${rid()}`, idempotencyKey: `k-${rid()}`, linkTokenHash: `h-${rid()}`, linkIssuedAt: new Date(), outletProgress: 'LINK_SENT',
        },
      });
      for (const [i, id] of cardIds.entries()) {
        await prisma.scratchCard.update({ where: { id }, data: { status: 'ISSUED', holderSalesUserId: null, redemptionId: red.id, slot: i + 1, amountPaise: 5_000n, drawnAt: new Date() } });
      }
      return { ref: red.ref, cardIds };
    };
    const rX1 = await redeem('X1', (await held('X1')).slice(0, 2), 'Z1');
    const rR1 = await redeem('R1', await held('R1'), 'Z1');
    const rY2 = await redeem('Y2', (await held('Y2')).slice(0, 2), 'Z2');
    await prisma.salesUser.update({ where: { id: ids.R1 }, data: { deletedAt: new Date(), isActive: false } });
    return { t, ids, jwt, admin, campaignId: campaign.id, clubId: club.id, rX1, rR1, rY2, held };
  }

  it('Transactions, Unclaimed, Card history and both Excels show ONLY the zone; redeem + approvals are refused', async () => {
    const w = await world();
    const T1 = w.jwt.T1;
    const zoneRefs = [w.rX1.ref, w.rR1.ref].sort();

    // ── /me: zone block, no Redeem / Approvals ─────────────────────────────────────────────────────────────────
    const me = await reports.me(T1);
    expect(me.nav).toMatchObject({ redeem: false, approvals: false, allocate: true, reports: true, cardHistory: true });
    expect(me.sales).toMatchObject({ levelCode: 'ZONAL', levelName: 'ZTMSE', zonal: { znmId: w.ids.Z1, zoneStatus: 'OK', label: 'ZTMSE' } });

    // ── Transactions: the zone's redemptions (removed rep R1 included), never Y2's (the NSM's other zone) ──────
    const tx = await reports.redemptions(T1, w.campaignId, {});
    expect(tx.items.map((r) => r.ref).sort()).toEqual(zoneRefs);
    expect(tx.total).toBe(2);
    expect(JSON.stringify(tx)).not.toContain(w.rY2.ref);
    await expect(reports.redemptions(T1, w.campaignId, { redeemedBy: w.ids.Y2 })).rejects.toThrow(ForbiddenException);
    const txXlsx = await reports.exportRedemptions(T1, w.campaignId, {});
    expect(txXlsx.items.map((r) => r.ref).sort()).toEqual(zoneRefs);
    // The NSM (sanity) sees both zones.
    expect((await reports.redemptions(w.jwt.N, w.campaignId, {})).items.map((r) => r.ref).sort()).toEqual([...zoneRefs, w.rY2.ref].sort());

    // ── Unclaimed: same scope, view only ────────────────────────────────────────────────────────────────────────
    const un = await history.unclaimed(T1, w.campaignId, {});
    expect(un.items.map((r) => r.ref).sort()).toEqual(zoneRefs);
    expect(un.readOnly).toBe(true);
    for (const r of un.items) expect(r).toMatchObject({ canResend: false, canRotateLink: false, delivery: null });
    const unX = sheet((await history.unclaimedXlsx(T1, w.campaignId, {})).buffer, 'Unclaimed links');
    expect(JSON.stringify(unX)).not.toContain(w.rY2.ref);

    // ── History Excel: one row per card, zone only; About says "Your zone" ──────────────────────────────────────
    const hx = await history.historyXlsx(T1, w.campaignId, {});
    const rows = sheet(hx.buffer, 'Card history');
    expect([...new Set(rows.map((r) => r['Redemption ref']))].sort()).toEqual(zoneRefs);
    expect(rows).toHaveLength(3);
    const about = sheet(hx.buffer, 'About');
    expect(String(about.find((r) => r.Item === 'Scope')?.Value)).toMatch(/^Your zone \(Person Z1\)/);

    // ── Card history: the zone's cards + the ZTMSE's own; never Y2's / T2's ─────────────────────────────────────
    const outsideCards = new Set([...w.rY2.cardIds, ...(await w.held('Y2')), ...(await w.held('T2'))]);
    const insideCards = new Set([...w.rX1.cardIds, ...w.rR1.cardIds, ...(await w.held('X1')), ...(await w.held('T1'))]);
    const list = await cardHistory.list(T1, w.campaignId, { limit: 100 });
    const listed = new Set(list.items.map((r) => r.id));
    for (const id of insideCards) expect(listed.has(id)).toBe(true);
    for (const id of outsideCards) expect(listed.has(id)).toBe(false);
    for (const id of outsideCards) await expect(cardHistory.detail(T1, w.campaignId, id)).rejects.toThrow(NotFoundException);

    // The card the ZTMSE took back: its trail says who took it back (the client's name for the level).
    const back = await prisma.scratchAllocation.findFirst({ where: { clientId: w.t, kind: 'RETRIEVE' } });
    const card = await cardHistory.detail(T1, w.campaignId, back!.cardIds[0]);
    const step = card.trail.find((e) => e.type === 'RETRIEVED')!;
    expect(step.to).toMatchObject({ id: w.ids.T1, levelCode: 'ZONAL', levelLabel: 'ZTMSE' });
    expect(step.from).toMatchObject({ id: w.ids.X1 });
    expect(step.by).toBe('Person T1 (E-T1) · ZTMSE');

    const feed = await cardHistory.actions(T1, w.campaignId, { limit: 200 });
    expect(feed.items.length).toBeGreaterThan(0);
    for (const it of feed.items) expect(outsideCards.has(it.card.id)).toBe(false);
    expect(JSON.stringify(feed)).not.toMatch(/Person (Y2|T2|Z2)/);

    // ── No zone: only itself — card history says so ─────────────────────────────────────────────────────────────
    expect((await reports.redemptions(w.jwt.T0, w.campaignId, {})).items).toEqual([]);
    await expect(cardHistory.list(w.jwt.T0, w.campaignId, {})).rejects.toThrow(/Your zone is not set/);

    // ── Redeem: refused at every step (nothing sent, nothing written) ───────────────────────────────────────────
    const msg91 = { isWhatsappConfigured: () => true, sendOtp: jest.fn() };
    const redeemSvc = new ScratchRedeemService(prisma as unknown as PrismaService, msg91 as never, {} as never, {} as never);
    const before = await prisma.otpCode.count();
    await expect(redeemSvc.sendOtp(T1, w.campaignId, { outletCode: '1000001', mobile: '9876500001' })).rejects.toThrow(REFUSAL);
    await expect(redeemSvc.quote(T1, w.campaignId, { outletCode: '1000001', mobile: '9876500001', cumulativeCases: '20' } as never)).rejects.toThrow(REFUSAL);
    await expect(
      redeemSvc.redeem(T1, w.campaignId, { outletCode: '1000001', mobile: '9876500001', cumulativeCases: '20', otp: '123456', idempotencyKey: randomUUID() } as never),
    ).rejects.toThrow(REFUSAL);
    await expect(redeemSvc.resend(T1, (await prisma.scratchRedemption.findFirst({ where: { clientId: w.t } }))!.id, { channels: ['WHATSAPP'] } as never)).rejects.toThrow(REFUSAL);
    expect(msg91.sendOtp).not.toHaveBeenCalled();
    expect(await prisma.otpCode.count()).toBe(before);
    expect(await prisma.scratchRedemption.count({ where: { clientId: w.t } })).toBe(3);

    // ── Approvals: refused ──────────────────────────────────────────────────────────────────────────────────────
    const approvals = new ScratchApprovalsService(prisma as unknown as PrismaService, {} as never);
    await expect(approvals.list(T1, w.campaignId, {} as never)).rejects.toThrow(ForbiddenException);
    await expect(approvals.decideOne(T1, w.rX1.cardIds[0], 'APPROVED', undefined)).rejects.toThrow(ForbiddenException);
  });
});
