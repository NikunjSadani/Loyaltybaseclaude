/**
 * Gifsy "Edit / Delete an unpaid redemption" (owner-approved 2026-12-15) × REAL Postgres.
 *
 * HOW TO RUN (never against a shared DB — the harness refuses non-localhost hosts and never reads DATABASE_URL):
 *   WRE_PG_EMBEDDED=pglite npx jest --config ./test/jest-e2e.json scratch-redemption-admin --maxWorkers=1
 *   WRE_PG_ADMIN_URL=postgresql://…@localhost:<port>/postgres … (the race cases need a real server)
 *
 * Proves (with the real migrations, incl. 20261215100000_scratch_redemption_delete_edit):
 *  - DELETE in one transaction: the cards are back in the rep's hand (HELD, unscratched, valueless, undecided), the drawn
 *    values are back in the pool (denomination + zone tallies exact), the outlet's cases / cards / binding are reset, the
 *    redemption is soft-deleted, its link says "no longer valid", unsent messages are cancelled, a change row + audit
 *    row are written; the rep's balance counts the cards as held, not redeemed; the outlet can be redeemed again;
 *  - idempotency (same request id ⇒ the first result; another id ⇒ "already deleted");
 *  - the payment-file lock (export first ⇒ delete refused, naming the file; delete first ⇒ the export never sees the
 *    cards) and, on a real server, a true export-vs-delete race (exactly one wins);
 *  - EDIT mobile (new link to the new number, old link no longer valid, binding moved; staff / taken mobile refused) and
 *    EDIT outlet (cases + cards accounting moved; once-only rule refuses a shop already given cards).
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { ConflictException, ForbiddenException, UnprocessableEntityException } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { PrismaService } from '../src/prisma/prisma.service';
import { ScratchCardsService } from '../src/scratch/draw/cards.service';
import { ScratchDrawService } from '../src/scratch/draw/draw.service';
import { ScratchMessengerService } from '../src/scratch/redeem/scratch-messenger.service';
import { ScratchRedeemService } from '../src/scratch/redeem/scratch-redeem.service';
import { ScratchPublicService } from '../src/scratch/public/scratch-public.service';
import { ScratchPayoutsService } from '../src/scratch/payouts/scratch-payouts.service';
import { REQUEST_REUSED_MESSAGE, ScratchRedemptionAdminService } from '../src/scratch/redemptions-admin/redemption-admin.service';
import { ScratchRedemptionAdminController } from '../src/scratch/redemptions-admin/redemption-admin.controller';
import { CARD_REISSUED_MESSAGE, ScratchApprovalsService } from '../src/scratch/approvals/scratch-approvals.service';
import { ScratchFeatureGuard } from '../src/scratch/scratch-feature.guard';
import { CanActivate, ExecutionContext, INestApplication, Injectable } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { RolesGuard } from '../src/common/guards/roles.guard';
import { TenantGuard } from '../src/common/guards/tenant.guard';
import { AllExceptionsFilter } from '../src/common/filters/all-exceptions.filter';
import { TransformInterceptor } from '../src/common/interceptors/transform.interceptor';
import { ONE_REDEMPTION_PER_OUTLET_MESSAGE } from '../src/scratch/redeem/one-redemption-per-outlet';
import { REDEEM_DELETED_MESSAGE, RESEND_DELETED_MESSAGE } from '../src/scratch/redeem/scratch-redeem.service';
import type { JwtPayload } from '../src/common/decorators/current-user.decorator';
import { DisposableDb, disposableMode, serverOnly, startDisposableDb } from './support/disposable-postgres';

jest.setTimeout(300_000);

const MODE = disposableMode();
const d = MODE ? describe : describe.skip;
const itServer = serverOnly(MODE, 'a true export-vs-delete race needs parallel sessions — PGlite runs one serialised session');
const rid = () => randomBytes(4).toString('hex');

d(`Scratch redemption edit / delete (Gifsy) × real Postgres [${MODE ?? 'skipped'}]`, () => {
  let db: DisposableDb;
  let prisma: PrismaClient;
  let redeem: ScratchRedeemService;
  let admin: ScratchRedemptionAdminService;
  let pub: ScratchPublicService;
  let payouts: ScratchPayoutsService;
  let approvals: ScratchApprovalsService;
  let sentLinks: string[];
  const T = `sra${rid()}`;
  let campaignId: string;
  let clubA: string;
  let gifsy: JwtPayload;
  const rep: Record<'r1' | 'r2' | 'mgr', JwtPayload> = {} as never;
  const su: Record<'r1' | 'r2' | 'mgr', string> = {} as never;
  let mobileSeq = 0;
  const nextMobile = () => `9${String(700000000 + ++mobileSeq).padStart(9, '0')}`;
  let outletSeq = 0;
  const nextOutlet = () => String(510000 + ++outletSeq);
  const ORIGIN = 'http://localhost:3000';

  const settings = {
    otp: { msg91TemplateId: 'otp-scratch' },
    whatsapp: {
      link: { templateName: 'sc_link', bodyVars: ['outletName', 'link'] },
      linkResend: { templateName: 'sc_link_again', bodyVars: ['link'] },
      amountRevealed: { templateName: 'sc_amount', bodyVars: ['totalAmount'] },
    },
    sms: { link: { dltTemplateId: 'dlt1', registeredUrlPrefix: 'http://localhost:3000/sc/', vars: { var1: 'link' } } },
  };

  beforeAll(async () => {
    db = await startDisposableDb({ poolSize: 20 });
    prisma = db.prisma({ poolSize: 20 });
    sentLinks = [];
    const notifications = {
      sendTrackedWhatsappTemplate: jest.fn(async (p: { bodyValues: string[] }) => {
        sentLinks.push(p.bodyValues[p.bodyValues.length - 1]);
        return { receiptId: null, requestId: `wa-${rid()}`, error: null };
      }),
    };
    const msg91 = { isWhatsappConfigured: () => true, sendOtp: jest.fn(async () => ({ requestId: null })), sendSms: jest.fn(async () => ({ requestId: `sms-${rid()}` })) };
    const ps = prisma as unknown as PrismaService;
    const messenger = new ScratchMessengerService(ps, notifications as never, msg91 as never);
    redeem = new ScratchRedeemService(ps, msg91 as never, new ScratchDrawService(), messenger);
    admin = new ScratchRedemptionAdminService(ps, messenger);
    pub = new ScratchPublicService(ps);
    pub.retryDelayMs = 0;
    payouts = new ScratchPayoutsService(ps, {} as never, {} as never);
    approvals = new ScratchApprovalsService(ps, messenger);

    await prisma.client.create({
      data: { id: T, internalName: T, status: 'ACTIVE', onboardedAt: new Date(), branding: {}, features: { scratchCards: true }, approvalHierarchy: {}, notifications: {}, invoicing: {}, wallet: {} },
    });
    const level = await prisma.salesHierarchyLevel.create({ data: { clientId: T, code: 'XSR', name: 'Rep', level: 1 } });
    const znm = await prisma.salesHierarchyLevel.create({ data: { clientId: T, code: 'ZNM', name: 'Zonal head', level: 5 } });
    const mk = async (key: 'r1' | 'r2' | 'mgr', parent: string | null, role = 'SALES_ISR') => {
      const userId = `u_${key}_${rid()}`;
      await prisma.user.create({ data: { id: userId, clientId: T, phone: `7${rid()}`, name: `Rep ${key}`, role: role as never, status: 'ACTIVE' } });
      const row = await prisma.salesUser.create({ data: { clientId: T, userId, hierarchyLevelId: key === 'mgr' ? znm.id : level.id, employeeCode: `E-${key}`, reportingToId: parent } });
      su[key] = row.id;
      rep[key] = { sub: userId, role, clientId: T, phone: '', name: key } as JwtPayload;
    };
    await mk('mgr', null, 'SALES_ASM');
    await mk('r1', su.mgr);
    await mk('r2', su.mgr);
    const g = await prisma.user.create({ data: { clientId: T, phone: `6${rid()}`, name: 'Gifsy admin', role: 'GIFSY_ADMIN' } });
    gifsy = { sub: g.id, role: 'GIFSY_ADMIN', clientId: T, assumed: true } as JwtPayload;
    const c = await prisma.scratchCampaign.create({
      data: {
        clientId: T, code: 'PL25', name: 'Pilot', startsAt: new Date(Date.now() - 86_400_000), endsAt: new Date(Date.now() + 30 * 86_400_000),
        redemptionOn: true, cardPrefix: 'PL', outletIdPattern: '\\d{5,10}', createdById: g.id, settings,
      },
    });
    campaignId = c.id;
    clubA = (await prisma.scratchClub.create({ data: { clientId: T, campaignId, name: 'Silver', sortOrder: 1, minCases: 10, capPerOutlet: 3 } })).id;
    await prisma.scratchBand.createMany({
      data: [
        { clientId: T, clubId: clubA, minCases: 10, cards: 1 },
        { clientId: T, clubId: clubA, minCases: 20, cards: 2 },
        { clientId: T, clubId: clubA, minCases: 30, cards: 3 },
      ],
    });
    await new ScratchCardsService(ps).createFromForm(gifsy as never, campaignId, {
      lines: [
        { clubId: clubA, amountRupees: 10, count: 60 },
        { clubId: clubA, amountRupees: 50, count: 30 },
      ],
    });
    const give = async (holder: string, n: number) => {
      const ids = await prisma.scratchCard.findMany({ where: { campaignId, status: 'IN_POOL' }, take: n, select: { id: true } });
      await prisma.scratchCard.updateMany({ where: { id: { in: ids.map((x) => x.id) } }, data: { status: 'HELD', holderSalesUserId: holder, allocPath: [holder], allocFromPool: true } });
    };
    await give(su.r1, 40);
    await give(su.r2, 40);
  });

  afterAll(async () => {
    await prisma?.$disconnect();
    await db?.dispose();
  });

  const setOnce = (on: boolean) => prisma.client.update({ where: { id: T }, data: { features: { scratchCards: true, ...(on ? { scratchOneRedemptionPerOutlet: true } : {}) } } });

  const verifiedOtp = async (who: JwtPayload, mobile: string, key: string) =>
    (
      await prisma.otpCode.create({
        data: {
          userId: who.sub, phone: mobile, code: '000000', purpose: 'SCRATCH_OUTLET', referenceId: `${campaignId}:${key.toUpperCase()}`,
          expiresAt: new Date(Date.now() + 600_000), verifiedAt: new Date(), attempts: 1,
        },
      })
    ).id;
  const submit = async (who: JwtPayload, outletCode: string, mobile: string, cases: string) =>
    redeem.redeem(who, campaignId, { idempotencyKey: randomUUID(), outletCode, mobile, cumulativeCases: cases, otpRef: await verifiedOtp(who, mobile, outletCode) }, ORIGIN);
  const tokenOf = (link: string) => link.split('/sc/')[1];

  /** Pool tallies = exactly the values on ISSUED cards (a delete must give its values back). */
  const poolInvariant = async () => {
    const [issued, denoms, tallies] = await Promise.all([
      prisma.scratchCard.findMany({ where: { campaignId, status: 'ISSUED' }, select: { clubId: true, amountPaise: true } }),
      prisma.scratchDenomination.findMany({ where: { campaignId } }),
      prisma.scratchZoneDraw.findMany({ where: { campaignId } }),
    ]);
    for (const dn of denoms) {
      const n = issued.filter((c) => c.clubId === dn.clubId && c.amountPaise === dn.amountPaise).length;
      expect(dn.drawnCount).toBe(n);
      expect(tallies.filter((t) => t.clubId === dn.clubId && t.amountPaise === dn.amountPaise).reduce((s, t) => s + t.count, 0)).toBe(n);
    }
    expect(await prisma.scratchCard.count({ where: { campaignId, status: { not: 'ISSUED' }, OR: [{ amountPaise: { not: null } }, { redemptionId: { not: null } }] } })).toBe(0);
  };
  const held = (salesUserId: string) => prisma.scratchCard.count({ where: { campaignId, status: 'HELD', holderSalesUserId: salesUserId } });

  it('DELETE (after the outlet scratched + head office approved): cards back to the rep, pool exact, outlet reset, link no longer valid, messages cancelled, audited', async () => {
    const mobile = nextMobile();
    const code = nextOutlet();
    const heldBefore = await held(su.r1);
    const res = await submit(rep.r1, code, mobile, '25');
    const token = tokenOf(sentLinks[sentLinks.length - 1]);
    const redId = res.redemption.id;
    expect(await held(su.r1)).toBe(heldBefore - 2);
    // The outlet gave a UPI, scratched one card; head office approved both; an "approved" message is still queued.
    await pub.captureUpi(token, T, { upiId: `shop${rid()}@ybl`, method: 'MANUAL', acceptTerms: true, acceptConsent: true });
    await pub.reveal(token, T, null, `rk-${randomUUID()}`);
    await prisma.scratchCard.updateMany({ where: { redemptionId: redId }, data: { approvalStatus: 'APPROVED', approvedAt: new Date(), approvedById: gifsy.sub } });
    const queued = await prisma.scratchMessage.create({
      data: { clientId: T, campaignId, redemptionId: redId, kind: 'APPROVED', channel: 'WHATSAPP', phoneMasked: 'x', phoneHash: 'y', status: 'QUEUED' },
    });

    const m = await admin.manage(gifsy, campaignId, redId);
    expect(m).toMatchObject({ locked: false, deletePreview: { cardCount: 2, text: "2 cards go back to Rep r1; the outlet's link stops working." } });
    // The confirm says what is destroyed (audit 2026-12-15): what the outlet saw, the approvals discarded, the clears.
    const seen = await prisma.scratchCard.findFirstOrThrow({ where: { redemptionId: redId, revealedAt: { not: null } }, select: { amountPaise: true } });
    const all = await prisma.scratchCard.findMany({ where: { redemptionId: redId }, select: { amountPaise: true } });
    const rs = (p: bigint) => `₹${(Number(p) / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
    expect(m.redemption.outletProgress).toBe('SCRATCHING');
    expect(m.deletePreview.lines).toEqual([
      '2 cards go back to Rep r1; they can be given again.',
      `The outlet already scratched and saw ${rs(seen.amountPaise!)}.`,
      `Head office approved 2 cards (${rs(all.reduce((n, k) => n + (k.amountPaise ?? 0n), 0n))}) — these approvals are discarded.`,
      "The outlet's UPI ID, club and mobile link are cleared.",
      "The outlet is NOT sent any message; its link will just say it's no longer valid.",
      'The outlet can be given cards again.',
      'This cannot be undone.',
    ]);

    const out = await admin.remove(gifsy, campaignId, redId, { reason: 'Wrong outlet picked by the rep', requestId: randomUUID() });
    expect(out).toMatchObject({ replayed: false, cardsReturned: 2, returnedTo: 'Rep r1', messagesCancelled: 1 });

    const red = await prisma.scratchRedemption.findUniqueOrThrow({ where: { id: redId }, include: { cards: true, outlet: true } });
    expect(red.deletedAt).not.toBeNull();
    expect(red.deleteReason).toBe('Wrong outlet picked by the rep');
    expect(red.cards).toHaveLength(0); // no card points at it any more
    expect(await held(su.r1)).toBe(heldBefore); // every card back in the rep's hand, givable again
    const back = await prisma.scratchCard.findMany({ where: { campaignId, holderSalesUserId: su.r1, status: 'HELD' }, select: { revealedAt: true, approvalStatus: true, amountPaise: true, slot: true } });
    expect(back.every((c) => c.revealedAt === null && c.approvalStatus === null && c.amountPaise === null && c.slot === null)).toBe(true);
    expect(red.outlet).toMatchObject({ cardsIssued: 0, boundMobile: null, clubId: null, upiId: null });
    expect(red.outlet.cumulativeCases.toString()).toBe('0');
    await poolInvariant();
    // The link: GET says no longer valid; writes are refused (410).
    await expect(pub.view(token, T)).resolves.toEqual({ state: 'NO_LONGER_VALID', message: 'This link is no longer valid.' });
    await expect(pub.reveal(token, T)).rejects.toMatchObject({ status: 410 });
    expect(await prisma.scratchMessage.findUniqueOrThrow({ where: { id: queued.id } })).toMatchObject({ status: 'FAILED', error: expect.stringMatching(/deleted by Gifsy/) });
    // History + audit.
    const change = await prisma.scratchRedemptionChange.findFirstOrThrow({ where: { redemptionId: redId } });
    expect(change).toMatchObject({ kind: 'DELETE', reason: 'Wrong outlet picked by the rep', actorUserId: gifsy.sub, redeemedBySalesUserId: su.r1 });
    expect(change.cardIds).toHaveLength(2);
    expect(await prisma.scratchRedemptionChange.count({ where: { cardIds: { has: change.cardIds[0] } } })).toBe(1);
    expect(await prisma.auditLog.count({ where: { entityType: 'ScratchRedemption', entityId: redId, action: 'DELETE' } })).toBe(1);
    // Resend / once more: refused plainly.
    await expect(admin.remove(gifsy, campaignId, redId, { reason: 'again please', requestId: randomUUID() })).rejects.toBeInstanceOf(ConflictException);

    // The outlet can be given cards again (once-only OFF): same outlet, same mobile, a fresh ref.
    const again = await submit(rep.r2, code, mobile, '25');
    expect(again.replayed).toBe(false);
    expect(again.redemption.ref).not.toBe(res.redemption.ref);
    expect(again.redemption.casesBefore).toBe('0');
    await poolInvariant();
  });

  it('after a delete: Resend / Gifsy link refused, gone from the rep\'s "My redemptions", the same form key is never replayed', async () => {
    const code = nextOutlet();
    const mobile = nextMobile();
    const key = randomUUID();
    const otpRef = await verifiedOtp(rep.r1, mobile, code);
    const r = await redeem.redeem(rep.r1, campaignId, { idempotencyKey: key, outletCode: code, mobile, cumulativeCases: '10', otpRef }, ORIGIN);
    await admin.remove(gifsy, campaignId, r.redemption.id, { reason: 'entered twice', requestId: randomUUID() });
    const e1 = await redeem.resend(rep.r1, r.redemption.id, {}, ORIGIN).catch((x) => x);
    expect(e1).toBeInstanceOf(ConflictException);
    expect(e1.message).toBe(RESEND_DELETED_MESSAGE);
    await expect(redeem.rotateLink(gifsy, campaignId, r.redemption.id, ORIGIN)).rejects.toBeInstanceOf(ConflictException);
    const mine = await redeem.mine(rep.r1, campaignId, { limit: 100 });
    expect(mine.items.map((x) => x.id)).not.toContain(r.redemption.id);
    const e2 = await redeem.redeem(rep.r1, campaignId, { idempotencyKey: key, outletCode: code, mobile, cumulativeCases: '10', otpRef }, ORIGIN).catch((x) => x);
    expect(e2).toBeInstanceOf(ConflictException);
    expect(e2.message).toBe(REDEEM_DELETED_MESSAGE);
  });

  it('idempotent: the same request id replays the first result; a lost reply + retry never deletes twice', async () => {
    const r = await submit(rep.r1, nextOutlet(), nextMobile(), '10');
    const requestId = randomUUID();
    const a = await admin.remove(gifsy, campaignId, r.redemption.id, { reason: 'duplicate entry', requestId });
    const b = await admin.remove(gifsy, campaignId, r.redemption.id, { reason: 'duplicate entry', requestId });
    expect(a.replayed).toBe(false);
    expect(b).toEqual({ ...a, replayed: true });
    expect(await prisma.scratchRedemptionChange.count({ where: { redemptionId: r.redemption.id } })).toBe(1);
  });

  it('who: head office, Gifsy staff and sales are refused; nothing changes', async () => {
    const r = await submit(rep.r1, nextOutlet(), nextMobile(), '10');
    for (const role of ['CLIENT_ADMIN', 'GIFSY_STAFF', 'SALES_ASM']) {
      await expect(admin.remove({ ...gifsy, role } as JwtPayload, campaignId, r.redemption.id, { reason: 'not allowed', requestId: randomUUID() })).rejects.toBeInstanceOf(ForbiddenException);
    }
    expect((await prisma.scratchRedemption.findUniqueOrThrow({ where: { id: r.redemption.id } })).deletedAt).toBeNull();
  });

  it('payment-file lock: export first ⇒ delete / edit refused naming the file; delete first ⇒ the export never sees the cards', async () => {
    // A: approved + UPI ⇒ exported, then a delete is refused.
    const a = await submit(rep.r1, nextOutlet(), nextMobile(), '10');
    const aTok = tokenOf(sentLinks[sentLinks.length - 1]);
    await pub.captureUpi(aTok, T, { upiId: `a${rid()}@ybl`, method: 'MANUAL', acceptTerms: true, acceptConsent: true });
    await prisma.scratchCard.updateMany({ where: { redemptionId: a.redemption.id }, data: { approvalStatus: 'APPROVED', approvedAt: new Date() } });
    const exp = await payouts.createExport(gifsy, campaignId, {});
    expect(exp.export.cardCount).toBeGreaterThanOrEqual(1);
    const e = await admin.remove(gifsy, campaignId, a.redemption.id, { reason: 'too late now', requestId: randomUUID() }).catch((x) => x);
    expect(e).toBeInstanceOf(ConflictException);
    expect(String(e.message)).toMatch(new RegExp(`^Locked — card\\(s\\) already in payment file ${exp.export.code} \\(`));
    await expect(admin.edit(gifsy, campaignId, a.redemption.id, { reason: 'too late now', requestId: randomUUID(), mobile: nextMobile() })).rejects.toBeInstanceOf(ConflictException);
    expect((await admin.manage(gifsy, campaignId, a.redemption.id)).locked).toBe(true);
    // B: approved + UPI, deleted BEFORE the next export ⇒ the export finds nothing of B.
    const b = await submit(rep.r1, nextOutlet(), nextMobile(), '10');
    const bTok = tokenOf(sentLinks[sentLinks.length - 1]);
    await pub.captureUpi(bTok, T, { upiId: `b${rid()}@ybl`, method: 'MANUAL', acceptTerms: true, acceptConsent: true });
    await prisma.scratchCard.updateMany({ where: { redemptionId: b.redemption.id }, data: { approvalStatus: 'APPROVED', approvedAt: new Date() } });
    const bCards = (await prisma.scratchCard.findMany({ where: { redemptionId: b.redemption.id }, select: { id: true } })).map((c) => c.id);
    await admin.remove(gifsy, campaignId, b.redemption.id, { reason: 'wrong shop', requestId: randomUUID() });
    await expect(payouts.createExport(gifsy, campaignId, {})).rejects.toBeInstanceOf(UnprocessableEntityException);
    expect(await prisma.scratchPayoutExportCard.count({ where: { cardId: { in: bCards } } })).toBe(0);
    await poolInvariant();
  });

  itServer('race: a payment-file export and a delete of the same approved redemption — exactly one wins', async () => {
    for (let i = 0; i < 5; i++) {
      const r = await submit(rep.r2, nextOutlet(), nextMobile(), '10');
      const tok = tokenOf(sentLinks[sentLinks.length - 1]);
      await pub.captureUpi(tok, T, { upiId: `race${rid()}@ybl`, method: 'MANUAL', acceptTerms: true, acceptConsent: true });
      await prisma.scratchCard.updateMany({ where: { redemptionId: r.redemption.id }, data: { approvalStatus: 'APPROVED', approvedAt: new Date() } });
      const cardIds = (await prisma.scratchCard.findMany({ where: { redemptionId: r.redemption.id }, select: { id: true } })).map((c) => c.id);
      const [ex, del] = await Promise.allSettled([
        payouts.createExport(gifsy, campaignId, {}),
        admin.remove(gifsy, campaignId, r.redemption.id, { reason: 'race check', requestId: randomUUID() }),
      ]);
      const exported = await prisma.scratchPayoutExportCard.count({ where: { cardId: { in: cardIds } } });
      const deleted = (await prisma.scratchRedemption.findUniqueOrThrow({ where: { id: r.redemption.id } })).deletedAt != null;
      expect(exported > 0 && deleted).toBe(false); // never both
      expect(exported > 0 || deleted).toBe(true); // one of them won
      if (deleted) expect(del.status).toBe('fulfilled');
      else expect(del.status === 'rejected' && /^Locked/.test(String((del as PromiseRejectedResult).reason?.message))).toBe(true);
      void ex;
    }
    await poolInvariant();
  });

  itServer('race: two parallel deletes with the same request id ⇒ one change, both answers equal', async () => {
    const r = await submit(rep.r2, nextOutlet(), nextMobile(), '10');
    const requestId = randomUUID();
    const [a, b] = await Promise.all([
      admin.remove(gifsy, campaignId, r.redemption.id, { reason: 'double click', requestId }),
      admin.remove(gifsy, campaignId, r.redemption.id, { reason: 'double click', requestId }),
    ]);
    expect([a.replayed, b.replayed].sort()).toEqual([false, true]);
    expect(await prisma.scratchRedemptionChange.count({ where: { redemptionId: r.redemption.id } })).toBe(1);
    await poolInvariant();
  });

  it('EDIT mobile: a new link goes to the new number, the old link is no longer valid, the binding moves', async () => {
    const oldMobile = nextMobile();
    const code = nextOutlet();
    const r = await submit(rep.r1, code, oldMobile, '20');
    const oldToken = tokenOf(sentLinks[sentLinks.length - 1]);
    const newMobile = nextMobile();
    const out = await admin.edit(gifsy, campaignId, r.redemption.id, { reason: 'Outlet owner changed number', requestId: randomUUID(), mobile: newMobile }, ORIGIN);
    expect(out).toMatchObject({ replayed: false, changed: { mobile: { from: oldMobile, to: newMobile } }, link: { allSent: true } });
    const newToken = tokenOf(sentLinks[sentLinks.length - 1]);
    expect(newToken).not.toBe(oldToken);
    await expect(pub.view(oldToken, T)).resolves.toMatchObject({ state: 'NO_LONGER_VALID' });
    await expect(pub.view(newToken, T)).resolves.toMatchObject({ state: 'OK' });
    const red = await prisma.scratchRedemption.findUniqueOrThrow({ where: { id: r.redemption.id }, include: { outlet: true } });
    expect(red.outletMobile).toBe(newMobile);
    expect(red.outlet.boundMobile).toBe(newMobile);
    expect(await prisma.scratchRedemptionChange.count({ where: { redemptionId: red.id, kind: 'EDIT' } })).toBe(1);
  });

  it('EDIT mobile: a staff mobile, a mobile of another outlet, or a bad number is refused next to Mobile; nothing changes', async () => {
    const r = await submit(rep.r1, nextOutlet(), nextMobile(), '10');
    const staffPhone = nextMobile();
    await prisma.user.create({ data: { clientId: T, phone: staffPhone, name: 'HO person', role: 'CLIENT_ADMIN', status: 'ACTIVE' } });
    const other = nextMobile();
    await submit(rep.r1, nextOutlet(), other, '10');
    for (const mobile of [staffPhone, other, '12345']) {
      const e = await admin.edit(gifsy, campaignId, r.redemption.id, { reason: 'number change', requestId: randomUUID(), mobile }).catch((x) => x);
      expect(e.getResponse().details.field).toBe('mobile');
    }
    expect((await prisma.scratchRedemption.findUniqueOrThrow({ where: { id: r.redemption.id } })).linkSendCount).toBe(1);
  });

  it('EDIT outlet: cases + cards move from the old outlet to the listed one; the old outlet is free again', async () => {
    const mobile = nextMobile();
    const wrong = nextOutlet();
    const r = await submit(rep.r1, wrong, mobile, '25'); // 2 cards
    const right = nextOutlet();
    const target = await prisma.scratchOutlet.create({
      data: { clientId: T, campaignId, outletCode: right, outletCodeKey: right, name: 'The right shop', nameSource: 'UPLOAD', inList: true },
    });
    const out = await admin.edit(gifsy, campaignId, r.redemption.id, { reason: 'Rep typed the wrong outlet ID', requestId: randomUUID(), outletId: target.id });
    expect(out.changed).toMatchObject({ outlet: { from: expect.stringContaining(wrong), to: expect.stringContaining(right) } });
    const red = await prisma.scratchRedemption.findUniqueOrThrow({ where: { id: r.redemption.id } });
    expect(red.outletId).toBe(target.id);
    expect([red.casesBefore.toString(), red.casesAfter.toString()]).toEqual(['0', '25']);
    expect(await prisma.scratchOutlet.findUniqueOrThrow({ where: { id: target.id } })).toMatchObject({ cardsIssued: 2, boundMobile: mobile, clubId: clubA });
    expect(await prisma.scratchOutlet.findFirstOrThrow({ where: { campaignId, outletCodeKey: wrong } })).toMatchObject({ cardsIssued: 0, boundMobile: null, clubId: null });
    // The cards stay on the redemption (now at the right outlet) — nothing about the cards or the pool changed.
    expect(await prisma.scratchCard.count({ where: { redemptionId: red.id, status: 'ISSUED' } })).toBe(2);
    await poolInvariant();
  });

  it('EDIT outlet with "one redemption per outlet" ON: a shop already given cards is refused; a free shop is fine', async () => {
    await setOnce(true);
    try {
      const given = nextOutlet();
      await submit(rep.r1, given, nextMobile(), '10');
      const r = await submit(rep.r1, nextOutlet(), nextMobile(), '10');
      const givenRow = await prisma.scratchOutlet.findFirstOrThrow({ where: { campaignId, outletCodeKey: given } });
      const e = await admin.edit(gifsy, campaignId, r.redemption.id, { reason: 'move it please', requestId: randomUUID(), outletId: givenRow.id }).catch((x) => x);
      expect(e).toBeInstanceOf(ConflictException);
      expect(e.message).toBe(ONE_REDEMPTION_PER_OUTLET_MESSAGE);
      const free = nextOutlet();
      await expect(admin.edit(gifsy, campaignId, r.redemption.id, { reason: 'move it please', requestId: randomUUID(), outletCode: free })).resolves.toMatchObject({ replayed: false });
      expect((await prisma.scratchRedemption.findUniqueOrThrow({ where: { id: r.redemption.id }, include: { outlet: true } })).outlet.outletCode).toBe(free);
    } finally {
      await setOnce(false);
    }
  });

  it('EDIT idempotency: the same request id replays the first result — no second link, no second change', async () => {
    const r = await submit(rep.r1, nextOutlet(), nextMobile(), '10');
    const requestId = randomUUID();
    const to = nextMobile();
    const a = await admin.edit(gifsy, campaignId, r.redemption.id, { reason: 'number typo', requestId, mobile: to }, ORIGIN);
    const linksAfterFirst = sentLinks.length;
    const b = await admin.edit(gifsy, campaignId, r.redemption.id, { reason: 'number typo', requestId, mobile: to }, ORIGIN);
    expect(b).toEqual({ ...a, replayed: true });
    expect(sentLinks.length).toBe(linksAfterFirst);
    expect(await prisma.scratchRedemptionChange.count({ where: { redemptionId: r.redemption.id } })).toBe(1);
    expect((await prisma.scratchRedemption.findUniqueOrThrow({ where: { id: r.redemption.id } })).linkSendCount).toBe(2);
  });

  it('EDIT outlet with "Outlet beats + ISR mapping" ON: an outlet mapped to another ISR is refused for this rep; a new no-ID outlet (name + beat) is created', async () => {
    // Redeemed with the switch OFF (typed IDs); then the switch goes ON for the edit.
    const r = await submit(rep.r1, nextOutlet(), nextMobile(), '10');
    const r2 = await submit(rep.r1, nextOutlet(), nextMobile(), '10');
    await prisma.client.update({ where: { id: T }, data: { features: { scratchCards: true, scratchOutletMapping: true } } });
    try {
      const mapped = nextOutlet();
      const m = await prisma.scratchOutlet.create({
        data: { clientId: T, campaignId, outletCode: mapped, outletCodeKey: mapped, name: 'Mapped shop', nameSource: 'UPLOAD', inList: true, mappedSalesUserId: su.r2 },
      });
      const e = await admin.edit(gifsy, campaignId, r.redemption.id, { reason: 'move it please', requestId: randomUUID(), outletId: m.id }).catch((x) => x);
      expect(e).toBeInstanceOf(ForbiddenException);
      expect(e.getResponse().details.field).toBe('outlet');
      const name = `New Shop ${rid().replace(/[0-9]/g, (d) => "abcdefghij"[Number(d)])}`; // letters only: a name may not hold 6+ digits
      const out = await admin.edit(gifsy, campaignId, r.redemption.id, { reason: 'shop has no ID yet', requestId: randomUUID(), newOutletName: name, newOutletBeat: 'Beat 7' });
      expect(out.changed.outlet?.to).toContain(name);
      const red = await prisma.scratchRedemption.findUniqueOrThrow({ where: { id: r.redemption.id }, include: { outlet: true } });
      expect(red.outlet).toMatchObject({ outletCode: '', name, beatName: 'Beat 7', inList: false, cardsIssued: 1 });
      // Created exactly as the redeem submit would have, for the ORIGINAL rep (an ISR ⇒ mapped to them).
      expect(red.outlet).toMatchObject({ createdByUserId: rep.r1.sub, mappedSalesUserId: su.r1 });
      // The same name + beat again ⇒ "already in the list — pick it from the search".
      await expect(admin.edit(gifsy, campaignId, r2.redemption.id, { reason: 'shop has no ID yet', requestId: randomUUID(), newOutletName: name, newOutletBeat: 'Beat 7' })).rejects.toBeInstanceOf(ConflictException);
    } finally {
      await setOnce(false);
    }
  });

  it('outlet cases are rebuilt from what remains — deleting two redemptions in EITHER order ends the same (audit 2026-12-15)', async () => {
    for (const order of [['B', 'A'], ['A', 'B']] as const) {
      const code = nextOutlet();
      const mobile = nextMobile();
      const a = await submit(rep.r1, code, mobile, '20'); // 0 → 20: 2 cards
      const b = await submit(rep.r1, code, mobile, '30'); // 20 → 30: +1 card
      const ids = { A: a.redemption.id, B: b.redemption.id };
      const outlet = () => prisma.scratchOutlet.findFirstOrThrow({ where: { campaignId, outletCodeKey: code } });
      await admin.remove(gifsy, campaignId, ids[order[0]], { reason: `delete ${order[0]} first`, requestId: randomUUID() });
      const mid = await outlet();
      // Whatever was deleted first, the outlet = the redemption that remains (largest casesAfter, its cards).
      expect([mid.cumulativeCases.toString(), mid.cardsIssued, mid.boundMobile]).toEqual(order[0] === 'B' ? ['20', 2, mobile] : ['30', 1, mobile]);
      await admin.remove(gifsy, campaignId, ids[order[1]], { reason: `then ${order[1]}`, requestId: randomUUID() });
      const end = await outlet();
      expect([end.cumulativeCases.toString(), end.cardsIssued, end.boundMobile, end.clubId]).toEqual(['0', 0, null, null]);
    }
    await poolInvariant();
  });

  it('a stale approval never lands on a re-issued card: delete → redo → approve from the old screen / old file ⇒ refused', async () => {
    // A rep holding EXACTLY 2 cards, so the redo re-issues the very same cards under a new redemption.
    const userId = `u_r3_${rid()}`;
    await prisma.user.create({ data: { id: userId, clientId: T, phone: `7${rid()}`, name: 'Rep r3', role: 'SALES_ISR', status: 'ACTIVE' } });
    const lvl = await prisma.salesHierarchyLevel.findFirstOrThrow({ where: { clientId: T, code: 'XSR' } });
    const r3 = await prisma.salesUser.create({ data: { clientId: T, userId, hierarchyLevelId: lvl.id, employeeCode: `E-r3-${rid()}`, reportingToId: su.mgr } });
    const pool = await prisma.scratchCard.findMany({ where: { campaignId, status: 'IN_POOL' }, take: 2, select: { id: true } });
    await prisma.scratchCard.updateMany({ where: { id: { in: pool.map((x) => x.id) } }, data: { status: 'HELD', holderSalesUserId: r3.id, allocPath: [r3.id], allocFromPool: true } });
    const who = { sub: userId, role: 'SALES_ISR', clientId: T, phone: '', name: 'r3' } as JwtPayload;
    const code = nextOutlet();
    const mobile = nextMobile();
    const first = await submit(who, code, mobile, '20');
    const cardIds = (await prisma.scratchCard.findMany({ where: { redemptionId: first.redemption.id }, select: { id: true } })).map((c) => c.id).sort();
    await admin.remove(gifsy, campaignId, first.redemption.id, { reason: 'redo with the right cases', requestId: randomUUID() });
    const redo = await submit(who, code, mobile, '20');
    expect((await prisma.scratchCard.findMany({ where: { redemptionId: redo.redemption.id }, select: { id: true } })).map((c) => c.id).sort()).toEqual(cardIds);

    // (a) single decision from a screen that still shows the OLD redemption.
    const e = await approvals.decideOne(gifsy, cardIds[0], 'APPROVED', undefined, first.redemption.id).catch((x: Error) => x);
    expect(e).toBeInstanceOf(ConflictException);
    expect((e as Error).message).toBe(CARD_REISSUED_MESSAGE);
    // (b) the import / race path: a decision classified for the OLD redemption reaches the writer — the UPDATE refuses it.
    const c = await prisma.scratchCampaign.findFirstOrThrow({ where: { id: campaignId } });
    const res = await prisma.$transaction((tx) =>
      (approvals as unknown as { applyDecisions: (...a: unknown[]) => Promise<{ applied: unknown[]; lost: string[]; reissued: Set<string> }> }).applyDecisions(
        tx, gifsy, T, c, cardIds.map((id) => ({ cardId: id, redemptionId: first.redemption.id, decision: 'APPROVED', remark: null })), { source: 'import' },
      ),
    );
    expect(res.applied).toHaveLength(0);
    expect([...res.reissued].sort()).toEqual(cardIds);
    expect(await prisma.scratchCard.count({ where: { id: { in: cardIds }, approvalStatus: 'PENDING', redemptionId: redo.redemption.id } })).toBe(2);
    // The current screen (new redemption) decides normally.
    await expect(approvals.decideOne(gifsy, cardIds[0], 'APPROVED', undefined, redo.redemption.id)).resolves.toBeDefined();
  });

  it('a reused request id with a DIFFERENT payload ⇒ 409, nothing replayed or changed', async () => {
    const r = await submit(rep.r1, nextOutlet(), nextMobile(), '10');
    const requestId = randomUUID();
    const to = nextMobile();
    await admin.edit(gifsy, campaignId, r.redemption.id, { reason: 'number typo', requestId, mobile: to });
    const e = await admin.edit(gifsy, campaignId, r.redemption.id, { reason: 'number typo', requestId, mobile: nextMobile() }).catch((x: Error) => x);
    expect(e).toBeInstanceOf(ConflictException);
    expect((e as Error).message).toBe(REQUEST_REUSED_MESSAGE);
    expect((await prisma.scratchRedemption.findUniqueOrThrow({ where: { id: r.redemption.id } })).outletMobile).toBe(to);
  });

  it('EDIT mobile when the campaign is closed / every card is scratched: mobile updated, NO link sent, said plainly; the old link stops', async () => {
    const r = await submit(rep.r1, nextOutlet(), nextMobile(), '10');
    const oldToken = tokenOf(sentLinks[sentLinks.length - 1]);
    const before = sentLinks.length;
    await prisma.scratchCampaign.update({ where: { id: campaignId }, data: { redemptionOn: false } });
    try {
      const to = nextMobile();
      const out = await admin.edit(gifsy, campaignId, r.redemption.id, { reason: 'new owner number', requestId: randomUUID(), mobile: to }, ORIGIN);
      expect(out).toMatchObject({ link: null, linkNotSent: 'CAMPAIGN_CLOSED' });
      expect(out.message).toMatch(/Mobile updated\. No link sent — the campaign is closed\./);
      expect(out.message).not.toMatch(/was sent/);
      expect(sentLinks.length).toBe(before);
      expect(await prisma.scratchMessage.count({ where: { redemptionId: r.redemption.id, kind: 'LINK_RESEND' } })).toBe(0);
      expect((await prisma.scratchRedemption.findUniqueOrThrow({ where: { id: r.redemption.id }, include: { outlet: true } })).outlet.boundMobile).toBe(to);
    } finally {
      await prisma.scratchCampaign.update({ where: { id: campaignId }, data: { redemptionOn: true } });
    }
    await expect(pub.view(oldToken, T)).resolves.toMatchObject({ state: 'NO_LONGER_VALID' });
    await prisma.scratchRedemption.update({ where: { id: r.redemption.id }, data: { outletProgress: 'SCRATCHED' } });
    const out2 = await admin.edit(gifsy, campaignId, r.redemption.id, { reason: 'another number', requestId: randomUUID(), mobile: nextMobile() }, ORIGIN);
    expect(out2).toMatchObject({ link: null, linkNotSent: 'ALL_SCRATCHED' });
    expect(out2.message).toMatch(/No link sent — the outlet has already scratched every card\./);
    expect(sentLinks.length).toBe(before);
  });

  itServer('RACE: UPI capture on the OLD link while a Gifsy mobile edit commits ⇒ the capture is refused; outlet UPI + snapshot untouched', async () => {
    const r = await submit(rep.r1, nextOutlet(), nextMobile(), '10');
    const oldToken = tokenOf(sentLinks[sentLinks.length - 1]);
    const { Client } = await import('pg');
    const holder = new Client({ connectionString: db.url });
    await holder.connect();
    const waiting = async () =>
      Number((await prisma.$queryRaw<{ n: bigint }[]>`SELECT COUNT(*)::bigint AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`)[0].n);
    const until = async (cond: () => Promise<boolean>) => {
      const end = Date.now() + 20_000;
      while (!(await cond())) {
        if (Date.now() > end) throw new Error('lock queue not reached in time');
        await new Promise((res) => setTimeout(res, 25));
      }
    };
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM scratch_redemptions WHERE id = $1 FOR UPDATE', [r.redemption.id]);
      // 1) the mobile edit queues on the redemption row; 2) the capture resolves the (still current) old link, then queues
      // behind the edit. Releasing the holder lets the edit commit FIRST — the capture must then see the rotated link.
      const editP = admin.edit(gifsy, campaignId, r.redemption.id, { reason: 'owner changed number', requestId: randomUUID(), mobile: nextMobile() }, ORIGIN);
      await until(async () => (await waiting()) >= 1);
      const capP = pub.captureUpi(oldToken, T, { upiId: `race${rid()}@ybl`, method: 'MANUAL', acceptTerms: true, acceptConsent: true });
      const capOutcome = capP.then(
        () => 'ACCEPTED',
        (e: { status?: number; getResponse?: () => { details?: { state?: string } } }) => `${e.status}:${e.getResponse?.().details?.state}`,
      );
      await until(async () => (await waiting()) >= 2);
      await holder.query('COMMIT');
      await expect(editP).resolves.toMatchObject({ replayed: false });
      expect(await capOutcome).toBe('410:NO_LONGER_VALID');
    } finally {
      await holder.end().catch(() => undefined);
    }
    const red = await prisma.scratchRedemption.findUniqueOrThrow({ where: { id: r.redemption.id }, include: { outlet: true } });
    expect(red.upiIdSnapshot).toBeNull();
    expect(red.outlet.upiId).toBeNull();
  });

  it('owner 2026-12-15 — mobile edit CLEARS the UPI entered through the old link; the new link asks the new number for UPI', async () => {
    const r = await submit(rep.r1, nextOutlet(), nextMobile(), '20');
    const oldToken = tokenOf(sentLinks[sentLinks.length - 1]);
    const upi = `oldowner${rid()}@ybl`;
    await pub.captureUpi(oldToken, T, { upiId: upi, method: 'MANUAL', acceptTerms: true, acceptConsent: true });
    const m = await admin.manage(gifsy, campaignId, r.redemption.id);
    expect(m.mobileEditUpiNotice).toMatch(/^The UPI ID entered through the old link \(.+@ybl\) will be cleared; the new number will be asked for UPI\.$/);
    expect(m.mobileEditUpiNotice).not.toContain(upi); // masked
    const out = await admin.edit(gifsy, campaignId, r.redemption.id, { reason: 'shop changed hands', requestId: randomUUID(), mobile: nextMobile() }, ORIGIN);
    expect(out.message).toMatch(/The UPI ID entered through the old link \(.+\) was cleared; the new number will be asked for UPI\./);
    const red = await prisma.scratchRedemption.findUniqueOrThrow({ where: { id: r.redemption.id }, include: { outlet: true } });
    expect([red.upiIdSnapshot, red.upiCapturedAt, red.outletProgress]).toEqual([null, null, 'LINK_SENT']);
    expect([red.outlet.upiId, red.outlet.upiKey, red.outlet.upiCaptureMethod, red.outlet.upiCapturedAt]).toEqual([null, null, null, null]);
    // The new link: no UPI yet ⇒ scratching is refused until the new owner confirms THEIR UPI (the normal path).
    const newToken = tokenOf(sentLinks[sentLinks.length - 1]);
    await expect(pub.view(newToken, T)).resolves.toMatchObject({ state: 'OK', upi: { present: false, locked: false } });
    await expect(pub.reveal(newToken, T)).rejects.toMatchObject({ status: 409 });
    const mine = `newowner${rid()}@ybl`;
    await expect(pub.captureUpi(newToken, T, { upiId: mine, method: 'MANUAL', acceptTerms: true, acceptConsent: true })).resolves.toMatchObject({ upi: { present: true } });
    expect((await prisma.scratchOutlet.findUniqueOrThrow({ where: { id: red.outletId } })).upiId).toBe(mine);
  });

  it('a UPI that did NOT come through this redemption\'s link (the outlet already had it) is KEPT on a mobile edit', async () => {
    const r = await submit(rep.r1, nextOutlet(), nextMobile(), '10');
    const upi = `kept${rid()}@ybl`;
    const red0 = await prisma.scratchRedemption.findUniqueOrThrow({ where: { id: r.redemption.id } });
    // The outlet's UPI is older than this link (given earlier — this link only reused it).
    await prisma.scratchOutlet.update({ where: { id: red0.outletId }, data: { upiId: upi, upiKey: upi, upiCaptureMethod: 'MANUAL', upiCapturedAt: new Date(Date.now() - 86_400_000) } });
    await prisma.scratchRedemption.update({ where: { id: r.redemption.id }, data: { upiIdSnapshot: upi, upiCapturedAt: new Date(), outletProgress: 'UPI_CAPTURED' } });
    expect((await admin.manage(gifsy, campaignId, r.redemption.id)).mobileEditUpiNotice).toBeNull();
    const out = await admin.edit(gifsy, campaignId, r.redemption.id, { reason: 'number typo', requestId: randomUUID(), mobile: nextMobile() }, ORIGIN);
    expect(out.message).not.toMatch(/cleared/);
    const red = await prisma.scratchRedemption.findUniqueOrThrow({ where: { id: r.redemption.id }, include: { outlet: true } });
    expect([red.upiIdSnapshot, red.outletProgress, red.outlet.upiId]).toEqual([upi, 'UPI_CAPTURED', upi]);
  });

  itServer('RACE (findings 1 + 2): a reveal on the OLD link while the mobile edit that clears its UPI commits ⇒ refused; UPI cleared; no card revealed', async () => {
    const r = await submit(rep.r1, nextOutlet(), nextMobile(), '20');
    const oldToken = tokenOf(sentLinks[sentLinks.length - 1]);
    await pub.captureUpi(oldToken, T, { upiId: `racer${rid()}@ybl`, method: 'MANUAL', acceptTerms: true, acceptConsent: true });
    const { Client } = await import('pg');
    const holder = new Client({ connectionString: db.url });
    await holder.connect();
    const waiting = async () =>
      Number((await prisma.$queryRaw<{ n: bigint }[]>`SELECT COUNT(*)::bigint AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`)[0].n);
    const until = async (cond: () => Promise<boolean>) => {
      const end = Date.now() + 20_000;
      while (!(await cond())) {
        if (Date.now() > end) throw new Error('lock queue not reached in time');
        await new Promise((res) => setTimeout(res, 25));
      }
    };
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM scratch_redemptions WHERE id = $1 FOR UPDATE', [r.redemption.id]);
      const editP = admin.edit(gifsy, campaignId, r.redemption.id, { reason: 'shop changed hands', requestId: randomUUID(), mobile: nextMobile() }, ORIGIN);
      await until(async () => (await waiting()) >= 1);
      const revP = pub.reveal(oldToken, T, null, `rk-${randomUUID()}`).then(
        () => 'REVEALED',
        (e: { status?: number; getResponse?: () => { details?: { state?: string } } }) => `${e.status}:${e.getResponse?.().details?.state}`,
      );
      await until(async () => (await waiting()) >= 2);
      await holder.query('COMMIT');
      await expect(editP).resolves.toMatchObject({ replayed: false });
      expect(await revP).toBe('410:NO_LONGER_VALID');
    } finally {
      await holder.end().catch(() => undefined);
    }
    const red = await prisma.scratchRedemption.findUniqueOrThrow({ where: { id: r.redemption.id }, include: { outlet: true, cards: true } });
    expect([red.upiIdSnapshot, red.outlet.upiId]).toEqual([null, null]);
    expect(red.cards.every((c) => c.revealedAt === null)).toBe(true);
  });

  it('the Delete confirm promises "can be given cards again" only when true (once-only same shop; per-outlet cap)', async () => {
    // (a) once-only ON: X and Y are the same shop (Y → X), both already given cards ⇒ deleting Y's does NOT free the shop.
    const x = nextOutlet();
    const y = nextOutlet();
    await submit(rep.r1, x, nextMobile(), '10');
    const ry = await submit(rep.r1, y, nextMobile(), '10');
    const xRow = await prisma.scratchOutlet.findFirstOrThrow({ where: { campaignId, outletCodeKey: x } });
    await prisma.scratchOutlet.update({ where: { campaignId_outletCodeKey: { campaignId, outletCodeKey: y } }, data: { tdsSameAsOutletId: xRow.id } });
    await setOnce(true);
    try {
      const m = await admin.manage(gifsy, campaignId, ry.redemption.id);
      expect(m.impact.redeemAgainBlocked).toMatch(/One redemption per outlet" is on and the same shop \(.*\) already has a redemption/);
      expect(m.deletePreview.lines).not.toContain('The outlet can be given cards again.');
      expect(m.deletePreview.lines).toContain(m.impact.redeemAgainBlocked);
      const out = await admin.remove(gifsy, campaignId, ry.redemption.id, { reason: 'wrong shop entry', requestId: randomUUID() });
      expect(out.message).toContain('still cannot be given cards again in this campaign');
      expect(out.message).not.toMatch(/can be given cards again\.$/);
    } finally {
      await setOnce(false);
    }
    // (b) per-outlet cap: A (2 cards) + B (1 card) on one outlet, cap lowered to 2 ⇒ deleting B leaves it at the cap.
    const code = nextOutlet();
    const mobile = nextMobile();
    await submit(rep.r1, code, mobile, '20');
    const b = await submit(rep.r1, code, mobile, '30');
    await prisma.scratchClub.update({ where: { id: clubA }, data: { capPerOutlet: 2 } });
    try {
      const m = await admin.manage(gifsy, campaignId, b.redemption.id);
      expect(m.impact.redeemAgainBlocked).toMatch(/still has 2 Silver card\(s\) from its other redemption\(s\) — the most an outlet can get/);
      expect(m.deletePreview.lines).not.toContain('The outlet can be given cards again.');
    } finally {
      await prisma.scratchClub.update({ where: { id: clubA }, data: { capPerOutlet: 3 } });
    }
  });

  it('EDIT replay while the link outcome was pending: settles to the REAL outbox status — never a false "not sent"', async () => {
    const r = await submit(rep.r1, nextOutlet(), nextMobile(), '10');
    const requestId = randomUUID();
    const to = nextMobile();
    const body = { reason: 'owner changed number', requestId, mobile: to };
    const first = await admin.edit(gifsy, campaignId, r.redemption.id, body, ORIGIN);
    expect(first).toMatchObject({ linkPending: false, link: { allSent: true } });
    // Simulate "the process died after commit, before the outcome was stored": the stored response is still PENDING.
    const change = await prisma.scratchRedemptionChange.findFirstOrThrow({ where: { redemptionId: r.redemption.id, kind: 'EDIT' } });
    const after = change.after as Record<string, unknown>;
    const pendingResp = { ...(after.response as Record<string, unknown>), link: null, linkPending: true, message: 'pending placeholder' };
    await prisma.scratchRedemptionChange.update({ where: { id: change.id }, data: { after: { ...after, response: pendingResp } as never } });
    // Every outbox row is final (SENT) ⇒ the replay reports the true outcome.
    const settled = await admin.edit(gifsy, campaignId, r.redemption.id, body, ORIGIN);
    expect(settled).toMatchObject({ replayed: true, linkPending: false, link: { allSent: true } });
    expect(settled.message).toMatch(/A new link was sent to the new number/);
    // One row still being sent ⇒ still "being sent — not known yet", never "not sent".
    const ids = (after.linkMessageIds as string[]) ?? [];
    expect(ids.length).toBe(2);
    await prisma.scratchMessage.update({ where: { id: ids[0] }, data: { status: 'QUEUED' } });
    const stillPending = await admin.edit(gifsy, campaignId, r.redemption.id, body, ORIGIN);
    expect(stillPending).toMatchObject({ replayed: true, linkPending: true, link: null });
    expect(stillPending.message).not.toMatch(/NOT sent|could NOT be sent/);
  });

  it('"one redemption per outlet" ON: after a delete the same outlet (and its mobile, at the cap) can be given cards again', async () => {
    await setOnce(true);
    try {
      const code = nextOutlet();
      const mobile = nextMobile();
      const r = await submit(rep.r1, code, mobile, '30'); // 3 cards = the per-outlet AND per-mobile cap
      const e = await submit(rep.r1, code, mobile, '30').catch((x) => x);
      expect(e).toBeInstanceOf(ConflictException);
      expect(e.message).toBe(ONE_REDEMPTION_PER_OUTLET_MESSAGE);
      await admin.remove(gifsy, campaignId, r.redemption.id, { reason: 'redo with correct cases', requestId: randomUUID() });
      const again = await submit(rep.r1, code, mobile, '30');
      expect(again).toMatchObject({ replayed: false, redemption: { cardCount: 3 } });
      expect(again.redemption.ref).not.toBe(r.redemption.ref);
      await poolInvariant();
    } finally {
      await setOnce(false);
    }
  });
});

/** Test-only stand-in for JwtAuthGuard: `x-test-user` JSON → req.user. */
@Injectable()
class TestAuthGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<{ headers: Record<string, string>; user?: unknown }>();
    const raw = req.headers['x-test-user'];
    if (raw) req.user = JSON.parse(raw);
    return true;
  }
}

d(`Scratch redemption edit / delete — HTTP through the real guards [${MODE ?? 'skipped'}]`, () => {
  let db: DisposableDb;
  let prisma: PrismaClient;
  let app: INestApplication;
  const T = `srh${rid()}`;
  const T2 = `srh${rid()}`;
  let campaignId: string;
  let otherCampaignId: string;
  let redId: string;
  let otherRedId: string;
  const as = (role: string, clientId: string, extra: Record<string, unknown> = {}) =>
    JSON.stringify({ sub: `u-${rid()}`, role, clientId, phone: '9000000000', name: 'T', ...extra });

  beforeAll(async () => {
    db = await startDisposableDb({ poolSize: 4 });
    prisma = db.prisma({ poolSize: 4 });
    // Minimal rows: two tenants, one campaign + one redemption each (the guards + the tenant-scoped load are what is tested).
    const seed = async (t: string) => {
      await prisma.client.create({ data: { id: t, internalName: t, status: 'ACTIVE', onboardedAt: new Date(), branding: {}, features: { scratchCards: true }, approvalHierarchy: {}, notifications: {}, invoicing: {}, wallet: {} } });
      const u = await prisma.user.create({ data: { clientId: t, phone: `6${rid()}`, name: 'admin', role: 'GIFSY_ADMIN' } });
      const lvl = await prisma.salesHierarchyLevel.create({ data: { clientId: t, code: 'XSR', name: 'Rep', level: 1 } });
      const ru = await prisma.user.create({ data: { clientId: t, phone: `7${rid()}`, name: 'rep', role: 'SALES_ISR', status: 'ACTIVE' } });
      const su = await prisma.salesUser.create({ data: { clientId: t, userId: ru.id, hierarchyLevelId: lvl.id, employeeCode: `E${rid()}` } });
      const c = await prisma.scratchCampaign.create({
        data: { clientId: t, code: 'H1', name: 'H', startsAt: new Date(Date.now() - 86_400_000), endsAt: new Date(Date.now() + 86_400_000), redemptionOn: true, cardPrefix: 'HH', createdById: u.id, settings: {} },
      });
      const club = await prisma.scratchClub.create({ data: { clientId: t, campaignId: c.id, name: 'S', sortOrder: 1, minCases: 1, capPerOutlet: 3 } });
      const o = await prisma.scratchOutlet.create({ data: { clientId: t, campaignId: c.id, outletCode: '10001', outletCodeKey: '10001', inList: true } });
      const otp = await prisma.otpCode.create({ data: { userId: ru.id, phone: '9800000001', code: '1', purpose: 'SCRATCH_OUTLET', referenceId: 'x', expiresAt: new Date(), attempts: 0 } });
      const r = await prisma.scratchRedemption.create({
        data: {
          clientId: t, campaignId: c.id, outletId: o.id, clubId: club.id, ref: 'SC-H1-000001', redeemedByUserId: ru.id, redeemedBySalesUserId: su.id, zoneKey: 'UNZONED',
          outletMobile: '9800000001', casesBefore: 0, casesAfter: 1, cardCount: 1, totalAmountPaise: 0n, otpCodeId: otp.id, idempotencyKey: randomUUID(),
          linkTokenHash: randomBytes(32).toString('hex'), linkIssuedAt: new Date(),
        },
      });
      return { campaignId: c.id, redId: r.id };
    };
    ({ campaignId, redId } = await seed(T));
    ({ campaignId: otherCampaignId, redId: otherRedId } = await seed(T2));
    const ps = prisma as unknown as PrismaService;
    const moduleRef = await Test.createTestingModule({
      controllers: [ScratchRedemptionAdminController],
      providers: [
        { provide: PrismaService, useValue: ps },
        { provide: ScratchRedemptionAdminService, useValue: new ScratchRedemptionAdminService(ps, { sendLinkMessages: async () => [] } as never) },
        ScratchFeatureGuard,
        { provide: APP_INTERCEPTOR, useClass: TransformInterceptor },
        { provide: APP_FILTER, useClass: AllExceptionsFilter },
        { provide: APP_GUARD, useClass: TestAuthGuard },
        { provide: APP_GUARD, useClass: RolesGuard },
        { provide: APP_GUARD, useClass: TenantGuard },
      ],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    app.setGlobalPrefix('v1');
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
    await prisma?.$disconnect();
    await db?.dispose();
  });

  const url = (cid: string, rid2: string, action: 'manage' | 'delete') => `/v1/scratch/campaigns/${cid}/redemptions/${rid2}/${action}`;
  const del = (user: string, cid = campaignId, r = redId) =>
    request(app.getHttpServer()).post(url(cid, r, 'delete')).set('x-test-user', user).send({ reason: 'http check', requestId: randomUUID() });

  it('GIFSY_STAFF, head office, MIS and sales ⇒ 403 (RolesGuard); nothing deleted', async () => {
    for (const role of ['GIFSY_STAFF', 'CLIENT_ADMIN', 'MIS_USER', 'SALES_ISR']) {
      const res = await del(as(role, T, role === 'GIFSY_STAFF' ? { assumed: true } : {}));
      expect(res.status).toBe(403);
    }
    expect((await prisma.scratchRedemption.findUniqueOrThrow({ where: { id: redId } })).deletedAt).toBeNull();
  });

  it('an UN-assumed Gifsy admin is refused (assume a brand first); GET manage too', async () => {
    const res = await del(as('GIFSY_ADMIN', T, { assumed: false }));
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toMatch(/assume a brand/i);
    const m = await request(app.getHttpServer()).get(url(campaignId, redId, 'manage')).set('x-test-user', as('GIFSY_ADMIN', T, { assumed: false }));
    expect(m.status).toBe(400);
  });

  it('cross-tenant: another tenant’s redemption id (or campaign) ⇒ 404, never touched', async () => {
    const admin = as('GIFSY_ADMIN', T, { assumed: true });
    expect((await del(admin, campaignId, otherRedId)).status).toBe(404);
    expect((await del(admin, otherCampaignId, otherRedId)).status).toBe(404);
    expect((await request(app.getHttpServer()).get(url(otherCampaignId, otherRedId, 'manage')).set('x-test-user', admin)).status).toBe(404);
    expect((await prisma.scratchRedemption.findUniqueOrThrow({ where: { id: otherRedId } })).deletedAt).toBeNull();
  });

  it('the assumed Gifsy admin of the tenant gets through (GET manage 200)', async () => {
    const m = await request(app.getHttpServer()).get(url(campaignId, redId, 'manage')).set('x-test-user', as('GIFSY_ADMIN', T, { assumed: true }));
    expect(m.status).toBe(200);
    expect(JSON.stringify(m.body)).toContain('SC-H1-000001');
  });
});
