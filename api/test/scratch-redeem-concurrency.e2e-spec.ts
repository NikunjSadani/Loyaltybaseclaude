/**
 * WP-W5 — outlet redemption × REAL Postgres (SCRATCH-CARD-MODULE-DESIGN.md §4.3, §4.5, §6, §9.2).
 *
 * HOW TO RUN (never against a shared DB — the harness refuses non-localhost hosts and never reads DATABASE_URL):
 *   WRE_PG_ADMIN_URL=postgresql://…@localhost:<port>/postgres npx jest --config ./test/jest-e2e.json scratch-redeem --maxWorkers=1
 * Neither WRE_PG_ADMIN_URL nor WRE_PG_EMBEDDED set → skipped. Concurrency cases need the real server mode.
 *
 * Proves: the submit transaction (advisory locks on outlet + mobile, idempotency re-check after the locks, P2002
 * replay, OTP single use, M4, binding, caps) under real concurrency: two reps on one outlet can't exceed the cap; a
 * double submit with the same key gives ONE redemption; parallel redemptions keep the pool totals exact; the outbox
 * rows carry the link-token hash and end in a final status (never silently QUEUED); resend rotates the link.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { ConflictException, ForbiddenException, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { PrismaService } from '../src/prisma/prisma.service';
import { ScratchCardsService } from '../src/scratch/draw/cards.service';
import { ScratchDrawService } from '../src/scratch/draw/draw.service';
import { ScratchMessengerService } from '../src/scratch/redeem/scratch-messenger.service';
import { ScratchRedeemService } from '../src/scratch/redeem/scratch-redeem.service';
import { hashLinkToken } from '../src/scratch/public/link-token';
import { ScratchPublicService } from '../src/scratch/public/scratch-public.service';
import { SCRATCH_MAX_LINK_RESENDS_PER_DAY } from '../src/scratch/redeem/redeem.rules';
import { effectiveDelivery, loadReceiptStates, persistDeliveryFailures } from '../src/scratch/redeem/scratch-delivery-status';
import { newBlankIdOutletKey, outletKeysFor, pendingNewOutletKey } from '../src/scratch/outlets/outlet-mapping';
import type { JwtPayload } from '../src/common/decorators/current-user.decorator';
import { DisposableDb, disposableMode, serverOnly, startDisposableDb } from './support/disposable-postgres';

jest.setTimeout(300_000);

const MODE = disposableMode();
const d = MODE ? describe : describe.skip;
const itServer = serverOnly(MODE, 'a true race / storm needs parallel sessions — PGlite runs one serialised session, so it would prove nothing');
const rid = () => randomBytes(4).toString('hex');

d(`Scratch redemption × real Postgres (W5) [${MODE ?? 'skipped'}]`, () => {
  let db: DisposableDb;
  let prisma: PrismaClient;
  let svc: ScratchRedeemService;
  let sentLinks: string[];
  let sendSmsMock: jest.Mock;
  const T = `scr${rid()}`;
  let campaignId: string;
  let clubA: string;
  let clubB: string;
  const rep: Record<'r1' | 'r2' | 'mgr', JwtPayload> = {} as never;
  const su: Record<'r1' | 'r2' | 'mgr', string> = {} as never;
  let otherTenantRep: JwtPayload;
  let mobileSeq = 0;
  const nextMobile = () => `9${String(800000000 + ++mobileSeq).padStart(9, '0')}`;

  const settings = {
    otp: { msg91TemplateId: 'otp-scratch' },
    productLabel: 'Pladis',
    whatsapp: {
      link: { templateName: 'sc_link', bodyVars: ['outletName', 'link'] },
      linkResend: { templateName: 'sc_link_again', bodyVars: ['link'] },
      amountRevealed: { templateName: 'sc_amount', bodyVars: ['totalAmount'] },
    },
    sms: { link: { dltTemplateId: 'dlt1', registeredUrlPrefix: 'http://localhost:3000/sc/', vars: { var1: 'link' } } },
  };

  beforeAll(async () => {
    db = await startDisposableDb({ poolSize: 30 });
    prisma = db.prisma({ poolSize: 30 });
    sentLinks = [];
    const notifications = {
      sendTrackedWhatsappTemplate: jest.fn(async (p: { bodyValues: string[] }) => {
        sentLinks.push(p.bodyValues[p.bodyValues.length - 1]);
        return { receiptId: null, requestId: `wa-${rid()}`, error: null };
      }),
    };
    const msg91 = {
      isWhatsappConfigured: () => true,
      sendOtp: jest.fn(async () => ({ requestId: null })),
      sendSms: jest.fn(async () => ({ requestId: `sms-${rid()}` })),
    };
    sendSmsMock = msg91.sendSms;
    const messenger = new ScratchMessengerService(prisma as unknown as PrismaService, notifications as never, msg91 as never);
    svc = new ScratchRedeemService(prisma as unknown as PrismaService, msg91 as never, new ScratchDrawService(), messenger);

    for (const t of [T, `${T}b`]) {
      await prisma.client.create({
        data: {
          id: t, internalName: t, status: 'ACTIVE', onboardedAt: new Date(), branding: {},
          features: { scratchCards: true }, approvalHierarchy: {}, notifications: {}, invoicing: {}, wallet: {},
        },
      });
    }
    // Zone = the ZNM above the rep (owner 2026-12-01) — `SalesUser.zone` is set on reps to prove it is IGNORED.
    const level = await prisma.salesHierarchyLevel.create({ data: { clientId: T, code: 'XSR', name: 'Rep', level: 1 } });
    const znmLevel = await prisma.salesHierarchyLevel.create({ data: { clientId: T, code: 'ZNM', name: 'Zonal head', level: 5 } });
    const mk = async (key: 'r1' | 'r2' | 'mgr', parent: string | null, zone: string | null, role = 'SALES_ISR') => {
      const userId = `u_${key}_${rid()}`;
      await prisma.user.create({ data: { id: userId, clientId: T, phone: `7${rid()}`, name: key, role: role as never, status: 'ACTIVE' } });
      const row = await prisma.salesUser.create({
        data: { clientId: T, userId, hierarchyLevelId: key === 'mgr' ? znmLevel.id : level.id, employeeCode: `E-${key}`, reportingToId: parent, zone },
      });
      su[key] = row.id;
      rep[key] = { sub: userId, role, clientId: T, phone: '', name: key };
    };
    await mk('mgr', null, null, 'SALES_ASM');
    await mk('r1', su.mgr, 'EAST');
    await mk('r2', null, 'NORTH'); // no ZNM above ⇒ UNZONED despite the free-text zone
    otherTenantRep = { ...rep.r1, clientId: `${T}b` };

    const admin = await prisma.user.create({ data: { clientId: T, phone: `6${rid()}`, name: 'Gifsy', role: 'GIFSY_ADMIN' } });
    const c = await prisma.scratchCampaign.create({
      data: {
        clientId: T, code: 'PL25', name: 'Pilot', startsAt: new Date(Date.now() - 86_400_000), endsAt: new Date(Date.now() + 30 * 86_400_000),
        redemptionOn: true, cardPrefix: 'PL', outletIdPattern: '\\d{5,10}', createdById: admin.id, settings,
      },
    });
    campaignId = c.id;
    const a = await prisma.scratchClub.create({ data: { clientId: T, campaignId, name: 'Silver', sortOrder: 1, minCases: 10, capPerOutlet: 3 } });
    const b = await prisma.scratchClub.create({ data: { clientId: T, campaignId, name: 'Gold', sortOrder: 2, minCases: 100, capPerOutlet: 6 } });
    clubA = a.id;
    clubB = b.id;
    await prisma.scratchBand.createMany({
      data: [
        { clientId: T, clubId: clubA, minCases: 10, cards: 1 },
        { clientId: T, clubId: clubA, minCases: 20, cards: 2 },
        { clientId: T, clubId: clubA, minCases: 30, cards: 3 },
        { clientId: T, clubId: clubB, minCases: 100, cards: 6 },
      ],
    });
    const cards = new ScratchCardsService(prisma as unknown as PrismaService);
    await cards.createFromForm({ sub: admin.id, clientId: T, role: 'GIFSY_ADMIN', assumed: true } as never, campaignId, {
      lines: [
        { clubId: clubA, amountRupees: 10, count: 50 },
        { clubId: clubA, amountRupees: 50, count: 20 },
        { clubId: clubA, amountRupees: 100, count: 10 },
        { clubId: clubB, amountRupees: 500, count: 6 },
      ],
    });
    // Allocation is W4's job — here the reps are simply given HELD stock.
    const give = async (holder: string, clubId: string, n: number) => {
      const ids = await prisma.scratchCard.findMany({ where: { campaignId, clubId, status: 'IN_POOL' }, take: n, select: { id: true } });
      await prisma.scratchCard.updateMany({ where: { id: { in: ids.map((x) => x.id) } }, data: { status: 'HELD', holderSalesUserId: holder, allocPath: [holder], allocFromPool: true } });
    };
    await give(su.r1, clubA, 35);
    await give(su.r2, clubA, 35);
  });

  afterAll(async () => {
    await prisma?.$disconnect();
    await db?.dispose();
  });

  /** A verified outlet OTP for (rep, mobile, outlet) — what verify-otp leaves behind. */
  const verifiedOtp = async (who: JwtPayload, mobile: string, outletCode: string) =>
    (
      await prisma.otpCode.create({
        data: {
          userId: who.sub, phone: mobile, code: '000000', purpose: 'SCRATCH_OUTLET', referenceId: `${campaignId}:${outletCode.toUpperCase()}`,
          expiresAt: new Date(Date.now() + 600_000), verifiedAt: new Date(), attempts: 1,
        },
      })
    ).id;

  const submit = async (who: JwtPayload, outletCode: string, mobile: string, cases: string, key = randomUUID(), otpRef?: string) =>
    svc.redeem(who, campaignId, { idempotencyKey: key, outletCode, mobile, cumulativeCases: cases, otpRef: otpRef ?? (await verifiedOtp(who, mobile, outletCode)) }, 'http://localhost:3000');

  const poolInvariant = async () => {
    const [issued, denoms, tallies, reds] = await Promise.all([
      prisma.scratchCard.findMany({ where: { campaignId, status: 'ISSUED' }, select: { clubId: true, amountPaise: true, redemptionId: true, slot: true } }),
      prisma.scratchDenomination.findMany({ where: { campaignId } }),
      prisma.scratchZoneDraw.findMany({ where: { campaignId } }),
      prisma.scratchRedemption.findMany({ where: { campaignId }, select: { id: true, cardCount: true, totalAmountPaise: true, outletId: true } }),
    ]);
    for (const dn of denoms) {
      const n = issued.filter((c) => c.clubId === dn.clubId && c.amountPaise === dn.amountPaise).length;
      expect(dn.drawnCount).toBe(n);
      expect(dn.drawnCount).toBeLessThanOrEqual(dn.totalCount);
      expect(tallies.filter((t) => t.clubId === dn.clubId && t.amountPaise === dn.amountPaise).reduce((s, t) => s + t.count, 0)).toBe(n);
    }
    for (const r of reds) {
      const mine = issued.filter((c) => c.redemptionId === r.id);
      expect(mine).toHaveLength(r.cardCount);
      expect(mine.map((c) => c.slot).sort()).toEqual(Array.from({ length: r.cardCount }, (_, i) => i + 1));
      expect(mine.reduce((s, c) => s + (c.amountPaise ?? 0n), 0n)).toBe(r.totalAmountPaise);
    }
    const outlets = await prisma.scratchOutlet.findMany({ where: { campaignId }, select: { id: true, cardsIssued: true } });
    for (const o of outlets) expect(o.cardsIssued).toBe(reds.filter((r) => r.outletId === o.id).reduce((s, r) => s + r.cardCount, 0));
  };

  it('happy path: unknown outlet created "not in list", cards issued with values, link sent, no amount to the rep', async () => {
    const mobile = nextMobile();
    const res = await submit(rep.r1, '100001', mobile, '25');
    expect(res.replayed).toBe(false);
    expect(res.redemption).toMatchObject({ outletCode: '100001', inList: false, cardCount: 2, casesBefore: '0', casesAfter: '25', ref: 'SC-PL25-000001' });
    // SALES reply (owner 2026-12-07): only the channels the link went to — no delivery status, no per-channel outcome.
    expect(res).toMatchObject({ deliveryHidden: true, channels: ['WHATSAPP', 'SMS'] });
    expect(res.redemption.delivery).toBeNull();
    expect(res).not.toHaveProperty('messages');
    expect(res).not.toHaveProperty('allSent');
    expect(JSON.stringify(res, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))).not.toMatch(/amount/i); // D1′: no amount to SALES

    const red = await prisma.scratchRedemption.findFirstOrThrow({ where: { id: res.redemption.id }, include: { cards: true, messages: true, outlet: true } });
    expect(red.cards.every((c) => c.status === 'ISSUED' && c.amountPaise != null && c.approvalStatus === 'PENDING' && c.zoneKey === su.mgr)).toBe(true);
    expect(red.zoneKey).toBe(su.mgr); // r1's zone = the ZNM above them (its SalesUser id)
    expect(red.outlet).toMatchObject({ boundMobile: mobile, cardsIssued: 2, clubId: clubA, inList: false });
    expect(red.messages).toHaveLength(2);
    for (const m of red.messages) {
      expect(m.status).toBe('SENT');
      expect((m.bodyVarsRef as Record<string, unknown>).linkTokenHash).toBe(red.linkTokenHash);
    }
    // The link sent = prefix + a token whose hash is the stored one; the token itself is stored nowhere.
    const link = sentLinks[sentLinks.length - 1];
    expect(link.startsWith('http://localhost:3000/sc/')).toBe(true);
    expect(hashLinkToken(link.split('/sc/')[1])).toBe(red.linkTokenHash);
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { entityType: 'ScratchRedemption', entityId: red.id, action: 'CREATE' } });
    expect(audit.metadata).toMatchObject({ forcedOffRatio: expect.any(Number), zoneKey: su.mgr });
    await poolInvariant();
  });

  itServer('two reps on one listed outlet can never exceed the cap', async () => {
    const mobile = nextMobile();
    await prisma.scratchOutlet.create({
      data: { clientId: T, campaignId, outletCode: '200002', outletCodeKey: '200002', name: 'Listed', nameSource: 'UPLOAD', inList: true, uploadMobile: mobile },
    });
    const attempts = await Promise.allSettled(
      Array.from({ length: 6 }, (_, i) => submit(i % 2 ? rep.r2 : rep.r1, '200002', mobile, '35')),
    );
    const ok = attempts.filter((a) => a.status === 'fulfilled');
    expect(ok).toHaveLength(1);
    for (const a of attempts) if (a.status === 'rejected') expect(a.reason).toBeInstanceOf(UnprocessableEntityException);
    const o = await prisma.scratchOutlet.findFirstOrThrow({ where: { campaignId, outletCodeKey: '200002' } });
    expect(o.cardsIssued).toBe(3);
    expect(o.name).toBe('Listed'); // UPLOAD name locked
    expect(await prisma.scratchCard.count({ where: { campaignId, status: 'ISSUED', redemption: { outletId: o.id } } })).toBe(3);
    await poolInvariant();
  });

  itServer('double submit with the same key (two tabs) ⇒ ONE redemption, the other replays', async () => {
    const mobile = nextMobile();
    const otp = await verifiedOtp(rep.r1, mobile, '300003');
    const key = randomUUID();
    const [a, b] = await Promise.all([submit(rep.r1, '300003', mobile, '10', key, otp), submit(rep.r1, '300003', mobile, '10', key, otp)]);
    expect(a.redemption.id).toBe(b.redemption.id);
    expect([a.replayed, b.replayed].sort()).toEqual([false, true]);
    const c = await submit(rep.r1, '300003', mobile, '10', key, otp);
    expect(c).toMatchObject({ replayed: true, redemption: { id: a.redemption.id } });
    expect(await prisma.scratchRedemption.count({ where: { campaignId, outlet: { outletCodeKey: '300003' } } })).toBe(1);
  });

  itServer('parallel redemptions on many outlets keep the pool totals exact', async () => {
    const jobs = Array.from({ length: 12 }, (_, i) => submit(i % 2 ? rep.r2 : rep.r1, String(400000 + i), nextMobile(), String(10 + (i % 3) * 10)));
    const res = await Promise.allSettled(jobs);
    const failed = res.filter((r) => r.status === 'rejected');
    expect(failed).toEqual([]);
    await poolInvariant();
    const refs = await prisma.scratchRedemption.findMany({ where: { campaignId }, select: { ref: true } });
    expect(new Set(refs.map((r) => r.ref)).size).toBe(refs.length);
    // Zone = the ZNM above the rep: r1 (under the ZNM) and r2 (no ZNM above, free-text zone ignored) tally separately.
    const byRep = await prisma.scratchRedemption.findMany({
      where: { campaignId, redeemedBySalesUserId: { in: [su.r1, su.r2] } },
      select: { redeemedBySalesUserId: true, zoneKey: true },
    });
    for (const r of byRep) expect(r.zoneKey).toBe(r.redeemedBySalesUserId === su.r1 ? su.mgr : 'UNZONED');
    const zoneKeys = new Set((await prisma.scratchZoneDraw.findMany({ where: { campaignId }, select: { zoneKey: true } })).map((t) => t.zoneKey));
    expect(zoneKeys).toEqual(new Set([su.mgr, 'UNZONED']));
  });

  it('a used OTP cannot redeem again (single use)', async () => {
    const mobile = nextMobile();
    const otp = await verifiedOtp(rep.r1, mobile, '500005');
    await submit(rep.r1, '500005', mobile, '10', randomUUID(), otp);
    await expect(submit(rep.r1, '500005', mobile, '20', randomUUID(), otp)).rejects.toThrow(/already used/);
  });

  it('an OTP verified by another rep is refused', async () => {
    const mobile = nextMobile();
    const otp = await verifiedOtp(rep.r2, mobile, '500006');
    await expect(submit(rep.r1, '500006', mobile, '10', randomUUID(), otp)).rejects.toThrow(/not verified/);
  });

  it('M4: a listed mobile must be used; binding: one mobile per outlet', async () => {
    const listed = nextMobile();
    await prisma.scratchOutlet.create({
      data: { clientId: T, campaignId, outletCode: '600006', outletCodeKey: '600006', inList: true, nameSource: 'NONE', uploadMobile: listed },
    });
    await expect(submit(rep.r1, '600006', nextMobile(), '10')).rejects.toThrow(new RegExp(`registered mobile is ${listed}`)); // in FULL to staff (owner 2026-11-30, F-e)
    // That listed mobile can't be bound to a different outlet either.
    await expect(submit(rep.r1, '600007', listed, '10')).rejects.toThrow(/registered mobile of outlet 600006/);
    const m = nextMobile();
    await submit(rep.r1, '600008', m, '10');
    await expect(submit(rep.r1, '600009', m, '10')).rejects.toThrow(/already linked to outlet 600008/);
    await expect(submit(rep.r1, '600008', nextMobile(), '20')).rejects.toThrow(/already linked to mobile/);
  });

  it('cases can’t go down; one club per outlet; outlet-ID format for new outlets', async () => {
    const m = nextMobile();
    await submit(rep.r1, '700007', m, '20');
    await expect(submit(rep.r1, '700007', m, '15')).rejects.toThrow(/can't go down/);
    await expect(submit(rep.r1, '700007', m, '150')).rejects.toThrow(/already in Silver/);
    await expect(submit(rep.r1, 'AB-1', nextMobile(), '10')).rejects.toThrow(UnprocessableEntityException);
  });

  it('a rep without cards of that club is refused and nothing is written (OQ-3, no pool redemption)', async () => {
    const before = await prisma.scratchRedemption.count({ where: { campaignId } });
    await expect(submit(rep.r1, '800008', nextMobile(), '120')).rejects.toThrow(/you hold only 0/);
    expect(await prisma.scratchRedemption.count({ where: { campaignId } })).toBe(before);
    expect(await prisma.scratchOutlet.count({ where: { campaignId, outletCodeKey: '800008' } })).toBe(0);
  });

  it('resend: new link, old stops, publicAttempts KEPT (lifetime lock — audit 2026-11-30), stale QUEUED closed; upline may resend; others may not', async () => {
    const m = nextMobile();
    const r = await submit(rep.r1, '900009', m, '10');
    const before = await prisma.scratchRedemption.findFirstOrThrow({ where: { id: r.redemption.id } });
    await prisma.scratchRedemption.update({ where: { id: before.id }, data: { publicAttempts: 7 } });
    const stale = await prisma.scratchMessage.create({
      data: { clientId: T, campaignId, redemptionId: before.id, kind: 'LINK', channel: 'SMS', phoneMasked: 'x', phoneHash: 'y', bodyVarsRef: {}, status: 'QUEUED' },
    });
    await expect(svc.resend(rep.r2, before.id, {})).rejects.toThrow(ForbiddenException); // not the redeemer's upline
    await expect(svc.resend(otherTenantRep, before.id, {})).rejects.toThrow(NotFoundException);
    const res = await svc.resend(rep.mgr, before.id, { channels: ['WHATSAPP'] }, 'http://localhost:3000');
    // SALES (the ASM): only the channel — no delivery outcome (owner 2026-12-07). The outcome is on the DB row.
    expect(res).toMatchObject({ deliveryHidden: true, channels: ['WHATSAPP'] });
    expect(res).not.toHaveProperty('messages');
    const resent = await prisma.scratchMessage.findMany({ where: { redemptionId: before.id, kind: 'LINK_RESEND' } });
    expect(resent).toHaveLength(1);
    expect(resent[0]).toMatchObject({ channel: 'WHATSAPP', status: 'SENT' });
    const after = await prisma.scratchRedemption.findFirstOrThrow({ where: { id: before.id } });
    expect(after.linkTokenHash).not.toBe(before.linkTokenHash);
    expect(after.publicAttempts).toBe(7); // owner: the UPI wrong-attempt lock is NOT reset by a resend
    expect(after.linkSendCount).toBe(2);
    expect(hashLinkToken(sentLinks[sentLinks.length - 1].split('/sc/')[1])).toBe(after.linkTokenHash);
    expect(await prisma.scratchMessage.findUniqueOrThrow({ where: { id: stale.id } })).toMatchObject({ status: 'FAILED', error: expect.stringMatching(/replaced/) });
  });

  it('switched-off campaign refuses submit and resend', async () => {
    const m = nextMobile();
    const r = await submit(rep.r1, '910001', m, '10');
    await prisma.scratchCampaign.update({ where: { id: campaignId }, data: { redemptionOn: false } });
    try {
      await expect(submit(rep.r1, '910002', nextMobile(), '10')).rejects.toThrow(ConflictException);
      await expect(svc.resend(rep.r1, r.redemption.id, {})).rejects.toThrow(/switched off/);
    } finally {
      await prisma.scratchCampaign.update({ where: { id: campaignId }, data: { redemptionOn: true } });
    }
  });

  // ── security audit 2026-11-30 ──────────────────────────────────────────────────────────────────────────────────

  const linkOf = (n = 1) => sentLinks[sentLinks.length - n].split('/sc/')[1];

  it('link-token history: REDEEM + RESEND rows (hash only); the old link resolves REPLACED through the INDEXED table', async () => {
    const r = await submit(rep.r1, '920001', nextMobile(), '10');
    const firstToken = linkOf();
    const red0 = await prisma.scratchRedemption.findFirstOrThrow({ where: { id: r.redemption.id } });
    expect(hashLinkToken(firstToken)).toBe(red0.linkTokenHash);
    expect(await prisma.scratchLinkToken.findMany({ where: { redemptionId: red0.id }, select: { hash: true, source: true, clientId: true } })).toEqual([
      { hash: red0.linkTokenHash, source: 'REDEEM', clientId: T },
    ]);
    await svc.resend(rep.r1, red0.id, { channels: ['WHATSAPP'] }, 'http://localhost:3000');
    const red1 = await prisma.scratchRedemption.findFirstOrThrow({ where: { id: red0.id } });
    const rows = await prisma.scratchLinkToken.findMany({ where: { redemptionId: red0.id }, orderBy: { createdAt: 'asc' } });
    expect(rows.map((x) => [x.hash, x.source])).toEqual([[red0.linkTokenHash, 'REDEEM'], [red1.linkTokenHash, 'RESEND']]);
    // No token (only hashes) anywhere in the history table.
    expect(JSON.stringify(rows)).not.toContain(firstToken);

    const pub = new ScratchPublicService(prisma as unknown as PrismaService);
    expect(await pub.view(firstToken, T)).toMatchObject({ state: 'REPLACED' });
    expect(await pub.view(linkOf(), T)).toMatchObject({ state: 'OK' });
    await expect(pub.view(firstToken, `${T}b`)).rejects.toThrow(NotFoundException); // never on another tenant's host
  });

  it(`resend cap: ${SCRATCH_MAX_LINK_RESENDS_PER_DAY} per redemption per IST day ⇒ loud 429; Gifsy's hand-issued link is exempt and resets the lock`, async () => {
    const r = await submit(rep.r1, '920002', nextMobile(), '10');
    for (let i = 0; i < SCRATCH_MAX_LINK_RESENDS_PER_DAY; i++) await svc.resend(rep.r1, r.redemption.id, { channels: ['WHATSAPP'] }, 'http://localhost:3000');
    await prisma.scratchRedemption.update({ where: { id: r.redemption.id }, data: { publicAttempts: 9 } });
    const e = await svc.resend(rep.mgr, r.redemption.id, {}, 'http://localhost:3000').catch((x) => x);
    expect(e.getStatus?.()).toBe(429);
    expect(String(e.message)).toMatch(/already sent 5 times today/);
    const after = await prisma.scratchRedemption.findFirstOrThrow({ where: { id: r.redemption.id } });
    expect(after.linkSendCount).toBe(1 + SCRATCH_MAX_LINK_RESENDS_PER_DAY); // the refused one changed nothing
    expect(after.publicAttempts).toBe(9);

    const gifsy = await prisma.user.create({ data: { clientId: T, phone: `5${rid()}`, name: 'Gifsy2', role: 'GIFSY_ADMIN', status: 'ACTIVE' } });
    const out = await svc.rotateLink({ sub: gifsy.id, role: 'GIFSY_ADMIN', clientId: T, assumed: true, phone: '', name: 'g' } as never, campaignId, r.redemption.id, 'http://localhost:3000');
    expect(out.link).toMatch(/\/sc\//);
    const rotated = await prisma.scratchRedemption.findFirstOrThrow({ where: { id: r.redemption.id } });
    expect(rotated.publicAttempts).toBe(0); // Gifsy = the human escape hatch for a locked link
    expect(await prisma.scratchLinkToken.count({ where: { redemptionId: r.redemption.id, source: 'ROTATE' } })).toBe(1);
  });

  it('self-dealing: an ACTIVE staff phone as the outlet mobile is refused (no number / name in the message); an INACTIVE one is allowed (flagged in reports)', async () => {
    const active = nextMobile();
    const inactive = nextMobile();
    await prisma.user.create({ data: { clientId: T, phone: `+91${active}`, name: 'Sneaky SO', role: 'SALES_SO', status: 'ACTIVE' } });
    await prisma.user.create({ data: { clientId: T, phone: inactive, name: 'Old SO', role: 'SALES_SO', status: 'INACTIVE' } });
    const before = await prisma.scratchRedemption.count({ where: { campaignId } });
    const e = await submit(rep.r1, '920003', active, '10').catch((x) => x);
    expect(e).toBeInstanceOf(UnprocessableEntityException);
    expect(String(e.message)).toMatch(/belongs to a staff member/);
    expect(String(e.message)).not.toMatch(new RegExp(`${active}|Sneaky`));
    await expect(svc.quote(rep.r1, campaignId, { outletCode: '920003', mobile: active, cumulativeCases: '10' })).rejects.toThrow(/staff member/);
    expect(await prisma.scratchRedemption.count({ where: { campaignId } })).toBe(before);
    // The rep's OWN phone too.
    const own = await prisma.user.findUniqueOrThrow({ where: { id: rep.r1.sub } });
    await prisma.user.update({ where: { id: own.id }, data: { phone: nextMobile() } });
    const ownPhone = (await prisma.user.findUniqueOrThrow({ where: { id: own.id } })).phone;
    await expect(submit(rep.r1, '920004', ownPhone, '10')).rejects.toThrow(/staff member/);
    // Inactive staff phone ⇒ allowed here.
    await expect(submit(rep.r1, '920005', inactive, '10')).resolves.toMatchObject({ replayed: false });
  });

  it('idempotency: a reused key for different cases ⇒ 409 naming the earlier ref; the same request still replays', async () => {
    const mobile = nextMobile();
    const otp = await verifiedOtp(rep.r1, mobile, '920006');
    const key = randomUUID();
    const first = await submit(rep.r1, '920006', mobile, '10', key, otp);
    const e = await submit(rep.r1, '920006', mobile, '20', key, otp).catch((x) => x);
    expect(e).toBeInstanceOf(ConflictException);
    expect(String(e.message)).toMatch(new RegExp(`${first.redemption.ref}.*different cases`));
    await expect(submit(rep.r1, '920006', mobile, '10', key, otp)).resolves.toMatchObject({ replayed: true, redemption: { id: first.redemption.id } });
    expect(await prisma.scratchRedemption.count({ where: { campaignId, outlet: { outletCodeKey: '920006' } } })).toBe(1);
  });

  itServer('option B (owner 2026-12-01): a redemption WAITS while an outlet-upload confirm holds the campaign upload lock, then completes', async () => {
    const mobile = nextMobile();
    const otp = await verifiedOtp(rep.r1, mobile, '100777');
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let markLocked!: () => void;
    const locked = new Promise<void>((r) => (markLocked = r));
    // Stand-in for ScratchOutletsService.confirm: holds the SAME key EXCLUSIVELY inside a transaction.
    const confirmLike = prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'scratch:outlets-upload:' + campaignId}, 0))`;
        markLocked();
        await gate;
      },
      { timeout: 60_000, maxWait: 10_000 },
    );
    await locked;
    let done = false;
    const pending = submit(rep.r1, '100777', mobile, '25', randomUUID(), otp).then((r) => {
      done = true;
      return r;
    });
    await new Promise((r) => setTimeout(r, 1500));
    expect(done).toBe(false); // blocked behind the upload confirm
    release();
    await confirmLike;
    const res = await pending;
    expect(res.replayed).toBe(false);
    expect(res.redemption).toMatchObject({ outletCode: '100777', cardCount: 2 });
    await poolInvariant();
  });

  it('outlet name with a link / phone number is refused before anything is written', async () => {
    const before = await prisma.scratchOutlet.count({ where: { campaignId } });
    const mobile = nextMobile();
    await expect(
      svc.redeem(rep.r1, campaignId, { idempotencyKey: randomUUID(), outletCode: '920007', outletName: 'Win at bit.ly/xyz', mobile, cumulativeCases: '10', otpRef: await verifiedOtp(rep.r1, mobile, '920007') }, 'http://localhost:3000'),
    ).rejects.toThrow(UnprocessableEntityException);
    expect(await prisma.scratchOutlet.count({ where: { campaignId } })).toBe(before);
  });

  it('the rep’s own list: own redemptions only, no amounts, delivery per channel', async () => {
    // Self-contained: r2's redemptions otherwise come only from server-only (itServer) races, skipped on PGlite.
    await submit(rep.r2, '930100', nextMobile(), '10');
    const mine = await svc.mine(rep.r2, campaignId, { limit: 100 });
    const all = await prisma.scratchRedemption.count({ where: { campaignId, redeemedBySalesUserId: su.r2 } });
    expect(all).toBeGreaterThan(0);
    expect(mine.items).toHaveLength(all);
    expect(JSON.stringify(mine)).not.toMatch(/amount/i);
    // Sales never see WhatsApp / SMS delivery status (owner 2026-12-07) — the link went out on both channels (DB rows).
    expect(mine.items.every((i) => i.delivery === null)).toBe(true);
    const sent = await prisma.scratchMessage.findMany({ where: { redemptionId: mine.items[0].id, kind: 'LINK' }, select: { channel: true } });
    expect(sent.map((x) => x.channel).sort()).toEqual(['SMS', 'WHATSAPP']);
    await poolInvariant();
  });

  /**
   * What a STAFF reader (HO / Gifsy — reports, approvals, HO resend) sees per channel, through the same shared
   * machinery those readers use: batched receipt read → persist a terminal FAILED onto the scratch row (§10A) →
   * effectiveDelivery. Since 2026-12-07 the rep's own screens carry no delivery status, so this is where §10A shows.
   */
  const staffDelivery = async (redemptionId: string): Promise<Array<[string, string, string | null]>> => {
    const read = () => prisma.scratchMessage.findMany({ where: { redemptionId, clientId: T }, orderBy: [{ createdAt: 'asc' }, { channel: 'asc' }] });
    const receipts = await loadReceiptStates(prisma, T, (await read()).map((m) => m.receiptId));
    await persistDeliveryFailures(prisma, T, await read(), receipts);
    return (await read()).map((m) => {
      const eff = effectiveDelivery(m, m.receiptId ? receipts.get(m.receiptId) : null);
      return [m.channel, eff.status, eff.error];
    });
  };

  it('SMS delivery receipt (§10A): crqid receipt written, then the delivery report decides what STAFF see (never the rep)', async () => {
    const prev = process.env.DELIVERY_RECEIPTS_ENABLED;
    process.env.DELIVERY_RECEIPTS_ENABLED = 'true';
    try {
      const mobile = nextMobile();
      const res = await submit(rep.r2, '930001', mobile, '10');
      expect(res).toMatchObject({ deliveryHidden: true }); // the rep never sees it (owner 2026-12-07)
      // WhatsApp: the (mocked) shared sender returned no receipt ⇒ no report; SMS: our own receipt ⇒ waiting for the report.
      expect(await staffDelivery(res.redemption.id)).toEqual([
        ['WHATSAPP', 'SENT_UNTRACKED', null],
        ['SMS', 'SENT', null],
      ]);
      const sms = await prisma.scratchMessage.findFirstOrThrow({ where: { redemptionId: res.redemption.id, channel: 'SMS' } });
      expect(sms.receiptId).toBeTruthy();
      const receipt = await prisma.messageDeliveryReceipt.findUniqueOrThrow({ where: { id: sms.receiptId! } });
      expect(receipt).toMatchObject({ clientId: T, channel: 'SMS', eventKey: 'scratch.link', recipientPhone: mobile, status: 'SENT' });
      expect(receipt.crqid).toMatch(/^[0-9a-f]{32}$/);
      expect(JSON.stringify(receipt)).not.toContain('/sc/'); // never the link
      const smsCall = sendSmsMock.mock.calls.at(-1)!;
      expect(smsCall[3]).toMatchObject({ crqid: receipt.crqid });

      // The shared MSG91 DLR webhook marks it FAILED ⇒ the staff read says so, with the reason; the rep's list never does.
      await prisma.messageDeliveryReceipt.update({ where: { id: receipt.id }, data: { status: 'FAILED', failureReason: 'Number blocked by operator' } });
      expect((await staffDelivery(res.redemption.id)).find((x) => x[0] === 'SMS')).toEqual(['SMS', 'FAILED', 'Not delivered: Number blocked by operator']);
      const mine = await svc.mine(rep.r2, campaignId, { limit: 100 });
      expect(mine.items.find((i) => i.id === res.redemption.id)!.delivery).toBeNull();

      // …and that read PERSISTED it on the scratch row (survives the shared 90-day receipt retention).
      const persisted = await prisma.scratchMessage.findUniqueOrThrow({ where: { id: sms.id } });
      expect(persisted).toMatchObject({ status: 'FAILED', error: 'Not delivered: Number blocked by operator' });

      // FAILED is FINAL: a later DELIVERED on the receipt is ignored. The shared receipt state machine never revives a
      // FAILED receipt, so the first read copies it onto the scratch row (src/scratch/redeem/scratch-delivery-status.ts
      // persistDeliveryFailures, lines 158–166; called from ScratchRedeemService.receiptsOf), and effectiveDelivery then
      // reads the persisted FAILED without consulting the receipt (scratch-delivery-status.ts lines 91–95).
      await prisma.messageDeliveryReceipt.update({ where: { id: receipt.id }, data: { status: 'DELIVERED', failureReason: null } });
      expect((await staffDelivery(res.redemption.id)).find((x) => x[0] === 'SMS')).toEqual(['SMS', 'FAILED', 'Not delivered: Number blocked by operator']);

      // A receipt that is DELIVERED from the start (never FAILED) does read "Delivered".
      const res2 = await submit(rep.r2, '930002', nextMobile(), '10');
      const sms2 = await prisma.scratchMessage.findFirstOrThrow({ where: { redemptionId: res2.redemption.id, channel: 'SMS' } });
      await prisma.messageDeliveryReceipt.update({ where: { id: sms2.receiptId! }, data: { status: 'DELIVERED', failureReason: null } });
      expect((await staffDelivery(res2.redemption.id)).find((x) => x[0] === 'SMS')).toEqual(['SMS', 'DELIVERED', null]);
    } finally {
      if (prev === undefined) delete process.env.DELIVERY_RECEIPTS_ENABLED;
      else process.env.DELIVERY_RECEIPTS_ENABLED = prev;
    }
  });

  // ── "One redemption per outlet per campaign" (owner 2026-12-15, tenant-scoped — Pladis) ─────────────────────────
  describe('one redemption per outlet per campaign (scratchOneRedemptionPerOutlet)', () => {
    const ONCE_MSG = 'This outlet has already been given cards in this campaign — one redemption per outlet.';
    const setOnce = (on: boolean) =>
      prisma.client.update({ where: { id: T }, data: { features: on ? { scratchCards: true, scratchOneRedemptionPerOutlet: true } : { scratchCards: true } } });
    afterEach(() => setOnce(false));

    it('switch OFF (today): a second redemption for the same outlet with higher cases is allowed', async () => {
      const m = nextMobile();
      await submit(rep.r2, '940001', m, '10');
      await expect(submit(rep.r2, '940001', m, '20')).resolves.toMatchObject({ replayed: false, redemption: { cardCount: 1, casesBefore: '10', casesAfter: '20' } });
      expect(await prisma.scratchRedemption.count({ where: { campaignId, outlet: { outletCodeKey: '940001' } } })).toBe(2);
    });

    it('switch ON: a second redemption is refused at send-OTP, quote and submit (field error on outlet); nothing written', async () => {
      const m = nextMobile();
      await setOnce(true);
      await submit(rep.r2, '940002', m, '10');
      const before = await prisma.scratchRedemption.count({ where: { campaignId } });
      const sendErr = await svc.sendOtp(rep.r2, campaignId, { outletCode: '940002', mobile: m }).catch((x) => x);
      expect(sendErr).toBeInstanceOf(ConflictException);
      expect(sendErr.message).toBe(ONCE_MSG);
      expect((sendErr.getResponse() as { details: { field: string } }).details.field).toBe('outlet');
      await expect(svc.quote(rep.r2, campaignId, { outletCode: '940002', mobile: m, cumulativeCases: '30' })).rejects.toThrow(ONCE_MSG);
      // The same cases (would be "NOTHING_NEW" without the rule) — still the once-only refusal.
      await expect(svc.quote(rep.r2, campaignId, { outletCode: '940002', mobile: m, cumulativeCases: '10' })).rejects.toThrow(ONCE_MSG);
      await expect(submit(rep.r2, '940002', m, '30')).rejects.toThrow(ONCE_MSG);
      expect(await prisma.scratchRedemption.count({ where: { campaignId } })).toBe(before);
    });

    it('switch ON: a NEW campaign can include the outlet again', async () => {
      await setOnce(true);
      const admin = await prisma.user.create({ data: { clientId: T, phone: `6${rid()}`, name: 'Gifsy3', role: 'GIFSY_ADMIN' } });
      const c2 = await prisma.scratchCampaign.create({
        data: {
          clientId: T, code: `PX${rid().slice(0, 4)}`, name: 'Second', startsAt: new Date(Date.now() - 86_400_000), endsAt: new Date(Date.now() + 30 * 86_400_000),
          redemptionOn: true, cardPrefix: 'PX', outletIdPattern: '\\d{5,10}', createdById: admin.id, settings,
        },
      });
      const k = await prisma.scratchClub.create({ data: { clientId: T, campaignId: c2.id, name: 'Silver', sortOrder: 1, minCases: 10, capPerOutlet: 3 } });
      await prisma.scratchBand.create({ data: { clientId: T, clubId: k.id, minCases: 10, cards: 1 } });
      await new ScratchCardsService(prisma as unknown as PrismaService).createFromForm({ sub: admin.id, clientId: T, role: 'GIFSY_ADMIN', assumed: true } as never, c2.id, {
        lines: [{ clubId: k.id, amountRupees: 10, count: 5 }],
      });
      const ids = await prisma.scratchCard.findMany({ where: { campaignId: c2.id, status: 'IN_POOL' }, take: 3, select: { id: true } });
      await prisma.scratchCard.updateMany({ where: { id: { in: ids.map((x) => x.id) } }, data: { status: 'HELD', holderSalesUserId: su.r2, allocPath: [su.r2], allocFromPool: true } });

      const m = nextMobile();
      await submit(rep.r2, '940003', m, '10');
      await expect(submit(rep.r2, '940003', m, '20')).rejects.toThrow(ONCE_MSG); // same campaign: refused
      const otp = await prisma.otpCode.create({
        data: { userId: rep.r2.sub, phone: m, code: '000000', purpose: 'SCRATCH_OUTLET', referenceId: `${c2.id}:940003`, expiresAt: new Date(Date.now() + 600_000), verifiedAt: new Date(), attempts: 1 },
      });
      const res = await svc.redeem(rep.r2, c2.id, { idempotencyKey: randomUUID(), outletCode: '940003', mobile: m, cumulativeCases: '10', otpRef: otp.id }, 'http://localhost:3000');
      expect(res).toMatchObject({ replayed: false, redemption: { outletCode: '940003', cardCount: 1 } });
    });

    // ── audit 2026-12-15: the SHOP, not just the row ──
    const setOnceMapped = () =>
      prisma.client.update({ where: { id: T }, data: { features: { scratchCards: true, scratchOutletMapping: true, scratchOneRedemptionPerOutlet: true } } });
    /** A rep-added NEW no-ID outlet redeemed by r2 (name + beat) — what the redeem form's "add a new outlet" does. */
    const redeemNew = async (name: string, beat: string, mobile: string) => {
      const otp = await prisma.otpCode.create({
        data: { userId: rep.r2.sub, phone: mobile, code: '000000', purpose: 'SCRATCH_OUTLET', referenceId: `${campaignId}:${pendingNewOutletKey(name, beat)}`, expiresAt: new Date(Date.now() + 600_000), verifiedAt: new Date(), attempts: 1 },
      });
      return svc.redeem(rep.r2, campaignId, { idempotencyKey: randomUUID(), newOutletName: name, newOutletBeat: beat, mobile, cumulativeCases: '10', otpRef: otp.id }, 'http://localhost:3000');
    };
    const listed = (code: string, name: string, beatName: string) =>
      prisma.scratchOutlet.create({
        data: { clientId: T, campaignId, outletCode: code, outletCodeKey: code, name, nameSource: 'UPLOAD', inList: true, beatName, ...outletKeysFor({ name, beatName }) },
      });

    it('switch ON: "same shop" — a redeemed no-ID outlet marked "same shop as R001" ⇒ R001 is refused; the reverse direction too', async () => {
      await setOnceMapped();
      // O (no ID) redeemed, then Gifsy marks it the same shop as R001.
      const r001 = await listed('510001', 'Shop One', 'B9');
      const o = await redeemNew('Gupta General', 'B9', nextMobile());
      expect(o.redemption).toMatchObject({ outletCode: '', noIdYet: true });
      const oRow = await prisma.scratchRedemption.findFirstOrThrow({ where: { id: o.redemption.id }, select: { outletId: true } });
      await prisma.scratchOutlet.update({ where: { id: oRow.outletId }, data: { tdsSameAsOutletId: r001.id } });
      const m1 = nextMobile();
      await expect(svc.quote(rep.r2, campaignId, { outletCode: '510001', mobile: m1, cumulativeCases: '10' })).rejects.toThrow(ONCE_MSG);
      await expect(submit(rep.r2, '510001', m1, '10')).rejects.toThrow(ONCE_MSG);

      // Reverse: R003 redeemed first; a no-ID outlet marked "same shop as R003" is refused when picked.
      await listed('510003', 'Shop Three', 'B9');
      await submit(rep.r2, '510003', nextMobile(), '10');
      const r003 = await prisma.scratchOutlet.findFirstOrThrow({ where: { campaignId, outletCodeKey: '510003' } });
      const o2 = await prisma.scratchOutlet.create({
        data: { clientId: T, campaignId, outletCode: '', outletCodeKey: newBlankIdOutletKey(), name: 'Mehta Mart', nameSource: 'REP', inList: false, beatName: 'B8', tdsSameAsOutletId: r003.id, ...outletKeysFor({ name: 'Mehta Mart', beatName: 'B8' }) },
      });
      const e = await svc.sendOtp(rep.r2, campaignId, { outletId: o2.id, mobile: nextMobile() } as never).catch((x) => x);
      expect(e).toBeInstanceOf(ConflictException);
      expect(e.message).toBe(ONCE_MSG);
      // A sibling (another no-ID outlet marked the same shop as R001) is refused too.
      const sib = await prisma.scratchOutlet.create({
        data: { clientId: T, campaignId, outletCode: '', outletCodeKey: newBlankIdOutletKey(), name: 'Gupta Gen Store', nameSource: 'REP', inList: false, beatName: 'B7', tdsSameAsOutletId: r001.id, ...outletKeysFor({ name: 'Gupta Gen Store', beatName: 'B7' }) },
      });
      await expect(svc.sendOtp(rep.r2, campaignId, { outletId: sib.id, mobile: nextMobile() } as never)).rejects.toThrow(ONCE_MSG);
    });

    it('switch ON: a redeemed no-ID "Ravi Kirana"/B1, then R002 "Ravi Kirana"/B1 uploaded WITHOUT its ref ⇒ R002 is refused (same beat only)', async () => {
      await setOnceMapped();
      await redeemNew('Ravi Kirana', 'B1', nextMobile());
      await listed('520002', 'Ravi-Kirana', 'b1'); // canonical keys equal
      const m = nextMobile();
      await expect(svc.quote(rep.r2, campaignId, { outletCode: '520002', mobile: m, cumulativeCases: '10' })).rejects.toThrow(ONCE_MSG);
      await expect(submit(rep.r2, '520002', m, '10')).rejects.toThrow(ONCE_MSG);
      // Same name under ANOTHER beat is another shop — allowed.
      await listed('520003', 'Ravi Kirana', 'B2');
      await expect(submit(rep.r2, '520003', nextMobile(), '10')).resolves.toMatchObject({ replayed: false });
    });

    itServer('switch ON: a parallel double submit (two OTPs, two keys) for one outlet ⇒ ONE redemption, ONE once-only refusal', async () => {
      await setOnce(true);
      const m = nextMobile();
      const [o1, o2] = [await verifiedOtp(rep.r2, m, '940004'), await verifiedOtp(rep.r2, m, '940004')];
      const res = await Promise.allSettled([submit(rep.r2, '940004', m, '10', randomUUID(), o1), submit(rep.r2, '940004', m, '20', randomUUID(), o2)]);
      expect(res.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const refused = res.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
      expect(refused).toHaveLength(1);
      expect(refused[0].reason).toBeInstanceOf(ConflictException);
      expect(refused[0].reason.message).toBe(ONCE_MSG);
      expect(await prisma.scratchRedemption.count({ where: { campaignId, outlet: { outletCodeKey: '940004' } } })).toBe(1);
      await poolInvariant();
    });
  });
});
