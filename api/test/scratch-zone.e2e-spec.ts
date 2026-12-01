/**
 * Scratch draw ZONE × REAL Postgres (SCRATCH-CARD-MODULE-DESIGN.md §3.2 — zone = the nearest ZNM at/above the rep).
 *
 * HOW TO RUN (never against a shared DB — the harness refuses non-localhost hosts and never reads DATABASE_URL):
 *   WRE_PG_ADMIN_URL=postgresql://…@localhost:<port>/postgres npx jest --config ./test/jest-e2e.json scratch-zone --maxWorkers=1
 * Neither WRE_PG_ADMIN_URL nor WRE_PG_EMBEDDED set → skipped.
 *
 * Proves on the real schema:
 *  - a full redemption whose ASM is SOFT-DELETED stores zoneKey = the ZNM above (the bounded recursive query walks
 *    through removed managers); one whose ZNM is soft-deleted stores that (vacant) ZNM's id, and the reports label
 *    it by the employee code alone;
 *  - the recursive query is tenant-scoped (a manager / a hierarchy level of ANOTHER tenant never counts) and
 *    hop-bounded exactly (ZNM 20 managers up ⇒ found; 21 ⇒ broken, TOO_DEEP);
 *  - draw and Zones view AGREE — every active person's drawn key (resolveZoneKey) is tallied, never hardcoded;
 *  - a broken chain (loop / foreign manager / too deep) is logged loudly and listed separately in the Zones view;
 *  - a replay returns the cards' STORED zone key, never a freshly resolved one.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { PrismaService } from '../src/prisma/prisma.service';
import { ScratchCardsService } from '../src/scratch/draw/cards.service';
import { ScratchDrawService } from '../src/scratch/draw/draw.service';
import { ScratchMessengerService } from '../src/scratch/redeem/scratch-messenger.service';
import { ScratchRedeemService } from '../src/scratch/redeem/scratch-redeem.service';
import { ScratchAllocationService } from '../src/scratch/allocation/scratch-allocation.service';
import { ScratchReportsService } from '../src/scratch/reports/scratch-reports.service';
import { HIERARCHY_MAX_HOPS } from '../src/sales/sales-hierarchy-access.helper';
import type { JwtPayload } from '../src/common/decorators/current-user.decorator';
import { DisposableDb, disposableMode, startDisposableDb } from './support/disposable-postgres';

jest.setTimeout(300_000);

const MODE = disposableMode();
const d = MODE ? describe : describe.skip;
const rid = () => randomBytes(4).toString('hex');

d(`Scratch draw zone × real Postgres [${MODE ?? 'skipped'}]`, () => {
  let db: DisposableDb;
  let prisma: PrismaClient;
  let redeem: ScratchRedeemService;
  let draw: ScratchDrawService;
  let reports: ScratchReportsService;
  const T = `scz${rid()}`;
  const OTHER = `${T}b`;
  let campaignId: string;
  let clubId: string;
  let admin: JwtPayload;
  const su: Record<string, string> = {};
  const jwt: Record<string, JwtPayload> = {};
  let mobileSeq = 0;
  const nextMobile = () => `9${String(810000000 + ++mobileSeq).padStart(9, '0')}`;

  beforeAll(async () => {
    db = await startDisposableDb({ poolSize: 10 });
    prisma = db.prisma({ poolSize: 10 });
    const ps = prisma as unknown as PrismaService;
    const notifications = { sendTrackedWhatsappTemplate: jest.fn(async () => ({ receiptId: null, requestId: `wa-${rid()}`, error: null })) };
    const msg91 = { isWhatsappConfigured: () => true, sendOtp: jest.fn(async () => ({ requestId: null })), sendSms: jest.fn(async () => ({ requestId: `sms-${rid()}` })) };
    draw = new ScratchDrawService();
    redeem = new ScratchRedeemService(ps, msg91 as never, draw, new ScratchMessengerService(ps, notifications as never, msg91 as never));
    reports = new ScratchReportsService(ps, new ScratchAllocationService(ps));

    for (const t of [T, OTHER]) {
      await prisma.client.create({
        data: {
          id: t, internalName: t, status: 'ACTIVE', onboardedAt: new Date(),
          features: { scratchCards: true }, branding: {}, approvalHierarchy: {}, notifications: {}, invoicing: {}, wallet: {},
        },
      });
    }
    const lvl: Record<string, string> = {};
    for (const [i, code] of ['XSR', 'SO', 'ASM', 'RSM', 'ZNM', 'NSM'].entries()) {
      lvl[code] = (await prisma.salesHierarchyLevel.create({ data: { clientId: T, code, name: code, level: i + 1 } })).id;
    }
    const otherZnmLevel = (await prisma.salesHierarchyLevel.create({ data: { clientId: OTHER, code: 'ZNM', name: 'ZNM', level: 5 } })).id;

    const mk = async (key: string, parent: string | null, code: string, opts: { tenant?: string; levelId?: string; role?: string } = {}) => {
      const tenant = opts.tenant ?? T;
      const role = opts.role ?? 'SALES_ISR';
      const userId = `u_${key}_${rid()}`;
      await prisma.user.create({ data: { id: userId, clientId: tenant, phone: `7${rid()}`, name: `Person ${key}`, role: role as never, status: 'ACTIVE' } });
      const row = await prisma.salesUser.create({
        data: { clientId: tenant, userId, hierarchyLevelId: opts.levelId ?? lvl[code], employeeCode: `E-${key}`, reportingToId: parent ? su[parent] : null },
      });
      su[key] = row.id;
      jwt[key] = { sub: userId, role, clientId: tenant, phone: '', name: key };
    };
    await mk('N', null, 'NSM', { role: 'SALES_HO' });
    await mk('Z1', 'N', 'ZNM', { role: 'SALES_STATE_HEAD' });
    await mk('A1', 'Z1', 'ASM', { role: 'SALES_ASM' }); // soft-deleted below
    await mk('X1', 'A1', 'XSR');
    await mk('Z2', 'N', 'ZNM', { role: 'SALES_STATE_HEAD' }); // soft-deleted below (vacant ZNM)
    await mk('X2', 'Z2', 'XSR');
    await mk('L', 'N', 'XSR'); // genuinely no ZNM above
    // Another tenant's manager — must never be followed (DANGLING).
    await mk('FZ', null, 'ZNM', { tenant: OTHER, levelId: otherZnmLevel, role: 'SALES_STATE_HEAD' });
    await mk('X3', 'FZ', 'XSR');
    // A person whose level row belongs to ANOTHER tenant (code 'ZNM' there) is NOT a zone here.
    await mk('FL', 'N', 'XSR', { levelId: otherZnmLevel, role: 'SALES_STATE_HEAD' });
    await mk('X5', 'FL', 'XSR');
    // A reporting loop P ↔ Q with a rep under it.
    await mk('P', null, 'ASM', { role: 'SALES_ASM' });
    await mk('Q', 'P', 'SO', { role: 'SALES_SO' });
    await prisma.salesUser.update({ where: { id: su.P }, data: { reportingToId: su.Q } });
    await mk('X4', 'Q', 'XSR');
    // A straight chain D0 (rep) → D1 → … → D21 (ZNM): D0 is 21 managers below the ZNM ⇒ TOO_DEEP; D1 is exactly 20 ⇒ found.
    await mk(`D${HIERARCHY_MAX_HOPS + 1}`, null, 'ZNM', { role: 'SALES_STATE_HEAD' });
    for (let i = HIERARCHY_MAX_HOPS; i >= 0; i--) await mk(`D${i}`, `D${i + 1}`, 'SO', { role: 'SALES_SO' });

    await prisma.salesUser.update({ where: { id: su.A1 }, data: { deletedAt: new Date(), isActive: false } });
    await prisma.salesUser.update({ where: { id: su.Z2 }, data: { deletedAt: new Date(), isActive: false } });

    const adminUser = await prisma.user.create({ data: { clientId: T, phone: `6${rid()}`, name: 'HO', role: 'CLIENT_ADMIN', status: 'ACTIVE' } });
    admin = { sub: adminUser.id, role: 'CLIENT_ADMIN', clientId: T, phone: '', name: 'HO' };
    const c = await prisma.scratchCampaign.create({
      data: {
        clientId: T, code: 'ZN25', name: 'Zones', startsAt: new Date(Date.now() - 86_400_000), endsAt: new Date(Date.now() + 30 * 86_400_000),
        redemptionOn: true, cardPrefix: 'ZN', outletIdPattern: '\\d{5,10}', createdById: adminUser.id,
        settings: {
          otp: { msg91TemplateId: 'otp-scratch' },
          productLabel: 'P',
          whatsapp: {
            link: { templateName: 'sc_link', bodyVars: ['outletName', 'link'] },
            linkResend: { templateName: 'sc_link_again', bodyVars: ['link'] },
            amountRevealed: { templateName: 'sc_amount', bodyVars: ['totalAmount'] },
          },
          sms: { link: { dltTemplateId: 'dlt1', registeredUrlPrefix: 'http://localhost:3000/sc/', vars: { var1: 'link' } } },
        },
      },
    });
    campaignId = c.id;
    clubId = (await prisma.scratchClub.create({ data: { clientId: T, campaignId, name: 'Silver', sortOrder: 1, minCases: 10, capPerOutlet: 3 } })).id;
    await prisma.scratchBand.create({ data: { clientId: T, clubId, minCases: 10, cards: 1 } });
    await new ScratchCardsService(prisma as unknown as PrismaService).createFromForm(
      { sub: adminUser.id, clientId: T, role: 'GIFSY_ADMIN', assumed: true } as never,
      campaignId,
      { lines: [{ clubId, amountRupees: 10, count: 20 }, { clubId, amountRupees: 50, count: 10 }] },
    );
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await prisma?.$disconnect();
    await db?.dispose();
  });

  const give = async (holder: string, n: number) => {
    const ids = await prisma.scratchCard.findMany({ where: { campaignId, clubId, status: 'IN_POOL' }, take: n, select: { id: true } });
    await prisma.scratchCard.updateMany({ where: { id: { in: ids.map((x) => x.id) } }, data: { status: 'HELD', holderSalesUserId: holder, allocPath: [holder], allocFromPool: true } });
  };
  const submit = async (who: string, outletCode: string) => {
    await give(su[who], 1);
    const mobile = nextMobile();
    const otp = await prisma.otpCode.create({
      data: {
        userId: jwt[who].sub, phone: mobile, code: '000000', purpose: 'SCRATCH_OUTLET', referenceId: `${campaignId}:${outletCode}`,
        expiresAt: new Date(Date.now() + 600_000), verifiedAt: new Date(), attempts: 1,
      },
    });
    const res = await redeem.redeem(jwt[who], campaignId, { idempotencyKey: randomUUID(), outletCode, mobile, cumulativeCases: '10', otpRef: otp.id }, 'http://localhost:3000');
    return prisma.scratchRedemption.findUniqueOrThrow({ where: { id: res.redemption.id }, include: { cards: true } });
  };

  it('rep under a SOFT-DELETED ASM ⇒ stored zone = the ZNM above (redemption + every card); labelled "Name · CODE"', async () => {
    const r = await submit('X1', '1100001');
    expect(r.zoneKey).toBe(su.Z1);
    expect(r.cards.length).toBe(1);
    expect(r.cards.every((c) => c.zoneKey === su.Z1)).toBe(true);
    const row = (await reports.redemptions(admin, campaignId, {})).items.find((i) => i.id === r.id)!;
    expect(row.zoneLabel).toBe('Person Z1 · E-Z1');
  });

  it('rep under a SOFT-DELETED (vacant) ZNM ⇒ stored zone = that ZNM id; the reports label is the code only', async () => {
    const r = await submit('X2', '1100002');
    expect(r.zoneKey).toBe(su.Z2);
    expect(r.cards.every((c) => c.zoneKey === su.Z2)).toBe(true);
    const row = (await reports.redemptions(admin, campaignId, {})).items.find((i) => i.id === r.id)!;
    expect(row.zoneLabel).toBe('E-Z2');
    const z = await reports.zones(admin, campaignId);
    expect(z.zones.find((x) => x.zoneKey === su.Z2)).toMatchObject({ zoneLabel: 'E-Z2', redemptions: 1, cards: 1 });
  });

  it('the recursive query is tenant-scoped and hop-bounded exactly', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      // Foreign-tenant manager ⇒ never followed: broken (DANGLING), logged naming the rep and the edge.
      await expect(draw.resolveZoneKey(prisma as never, T, su.X3)).resolves.toBe('UNZONED');
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(`sales user ${su.X3} (tenant ${T}) — DANGLING at ${su.X3} → ${su.FZ}`));
      // A level row of another tenant (code ZNM there) is not a zone here ⇒ X5 walks on to the NSM: no zone, not broken.
      warn.mockClear();
      await expect(draw.resolveZoneKey(prisma as never, T, su.X5)).resolves.toBe('UNZONED');
      expect(warn).not.toHaveBeenCalled();
      // The rep's id from ANOTHER tenant ⇒ nothing read (DANGLING on the rep itself).
      await expect(draw.resolveZoneKey(prisma as never, OTHER, su.X1)).resolves.toBe('UNZONED');
      // Loop ⇒ CYCLE.
      warn.mockClear();
      await expect(draw.resolveZoneKey(prisma as never, T, su.X4)).resolves.toBe('UNZONED');
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('CYCLE'));
      // Exactly MAX_HOPS managers up ⇒ found; one more ⇒ TOO_DEEP.
      await expect(draw.resolveZoneKey(prisma as never, T, su.D1)).resolves.toBe(su[`D${HIERARCHY_MAX_HOPS + 1}`]);
      warn.mockClear();
      await expect(draw.resolveZoneKey(prisma as never, T, su.D0)).resolves.toBe('UNZONED');
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(`TOO_DEEP at ${su[`D${HIERARCHY_MAX_HOPS}`]} → ${su[`D${HIERARCHY_MAX_HOPS + 1}`]}`));
    } finally {
      warn.mockRestore();
    }
  });

  it('draw and Zones view AGREE for every active person (keys come from the draw, never hardcoded); broken chains listed apart', async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    // Redemptions through the real draw for a few more reps, incl. a broken-chain rep (stored as UNZONED).
    await submit('L', '1100003');
    await submit('X4', '1100004');
    await submit('D1', '1100005');

    const people = await prisma.salesUser.findMany({ where: { clientId: T, deletedAt: null, isActive: true }, select: { id: true } });
    const drawn = new Map<string, string>();
    for (const p of people) drawn.set(p.id, await draw.resolveZoneKey(prisma as never, T, p.id));
    const z = await reports.zones(admin, campaignId);

    // People per zone: the draw's tally equals the Zones view's.
    const tally = new Map<string, number>();
    for (const k of drawn.values()) if (k !== 'UNZONED') tally.set(k, (tally.get(k) ?? 0) + 1);
    expect(new Map(z.zones.filter((r) => r.salesUsers > 0).map((r) => [r.zoneKey, r.salesUsers]))).toEqual(tally);
    // Everyone the draw puts in "no zone" is either genuinely un-zoned or listed as a broken chain — nobody vanishes.
    const unzonedByDraw = [...drawn.values()].filter((k) => k === 'UNZONED').length;
    expect(z.unzoned.salesUsers + z.brokenChains.total).toBe(unzonedByDraw);
    // Broken chains, by reason: X3 (foreign manager), P / Q / X4 (loop), D0 (too deep) — and nobody else.
    expect(Object.fromEntries(z.brokenChains.items.map((b) => [b.salesUserId, b.reason]))).toEqual({
      [su.X3]: 'DANGLING',
      [su.P]: 'CYCLE',
      [su.Q]: 'CYCLE',
      [su.X4]: 'CYCLE',
      [su.D0]: 'TOO_DEEP',
    });
    expect(z.brokenChains.items.find((b) => b.salesUserId === su.X3)!.detail).toBe("Person X3 · E-X3 reports to someone who is not in this company's hierarchy");

    // Redemptions per zone: every stored key (written by the real draw) is what the Zones view counts.
    const stored = await prisma.scratchRedemption.groupBy({ by: ['zoneKey'], where: { clientId: T, campaignId }, _count: { _all: true } });
    for (const s of stored) {
      if (s.zoneKey === 'UNZONED') expect(z.unzoned.redemptions).toBe(s._count._all);
      else expect(z.zones.find((r) => r.zoneKey === s.zoneKey)?.redemptions).toBe(s._count._all);
    }
    // And each redemption's stored key = what the draw resolves for its rep now (hierarchy unchanged since).
    const reds = await prisma.scratchRedemption.findMany({ where: { clientId: T, campaignId }, select: { zoneKey: true, redeemedBySalesUserId: true } });
    for (const r of reds) expect(r.zoneKey).toBe(await draw.resolveZoneKey(prisma as never, T, r.redeemedBySalesUserId!));
    expect(z.zoneLevelLabel).toBe('ZNM');
  });

  it('replay returns the cards’ STORED zone key, never the freshly resolved one', async () => {
    const r = await prisma.scratchRedemption.findFirstOrThrow({ where: { clientId: T, campaignId, redeemedBySalesUserId: su.X1 }, include: { cards: true } });
    const out = await prisma.$transaction((tx) =>
      draw.assignValuesToCards(tx, { clientId: T, campaignId, clubId, zoneKey: 'SOMETHING-ELSE', cardIds: r.cards.map((c) => c.id) }),
    );
    expect(out.replay).toBe(true);
    expect(out.zoneKey).toBe(su.Z1);
  });
});
