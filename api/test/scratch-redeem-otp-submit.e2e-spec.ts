/**
 * One-screen redeem (owner 2026-12-09) × REAL Postgres: POST …/redeem with the typed `otp` (no separate verify step),
 * and the outlet search in both switch modes.
 *
 * HOW TO RUN (never against a shared DB — the harness refuses non-localhost hosts and never reads DATABASE_URL):
 *   WRE_PG_EMBEDDED=pglite node node_modules/jest/bin/jest.js --config test/jest-e2e.json scratch-redeem-otp-submit --runInBand
 *   (or WRE_PG_ADMIN_URL=postgresql://…@localhost:<port>/postgres for a real server — the true-race case runs only there)
 *
 * Proves, on the real schema + SQL: the OTP is checked by the verify-otp check (same row, same counter / lockout); a
 * wrong / expired / used code gives NOTHING (cards stay HELD, no outlet, no redemption) while the wrong guess still
 * counts; a correct code is marked used in the SAME transaction as the redemption — a refusal or a crash mid-way rolls
 * the OTP back too (still usable, the attempt given back); a double submit with the same idempotency key gives ONE
 * redemption; the older otpRef path still works.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { HttpException, UnprocessableEntityException } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { PrismaService } from '../src/prisma/prisma.service';
import { ScratchCardsService } from '../src/scratch/draw/cards.service';
import { ScratchDrawService } from '../src/scratch/draw/draw.service';
import { ScratchMessengerService } from '../src/scratch/redeem/scratch-messenger.service';
import { ScratchRedeemService } from '../src/scratch/redeem/scratch-redeem.service';
import { ScratchOutletsService } from '../src/scratch/outlets/scratch-outlets.service';
import { outletTextKey } from '../src/scratch/outlets/outlet-mapping';
import type { JwtPayload } from '../src/common/decorators/current-user.decorator';
import { DisposableDb, disposableMode, serverOnly, startDisposableDb } from './support/disposable-postgres';

jest.setTimeout(300_000);

const MODE = disposableMode();
const d = MODE ? describe : describe.skip;
const itServer = serverOnly(MODE, 'a true race needs parallel sessions — PGlite runs one serialised session');
const rid = () => randomBytes(4).toString('hex');
const fieldOf = (e: unknown) => ((e as HttpException).getResponse() as { details?: { field?: unknown } }).details?.field;

d(`Scratch one-screen redeem: submit with the typed OTP × real Postgres [${MODE ?? 'skipped'}]`, () => {
  let db: DisposableDb;
  let prisma: PrismaClient;
  let svc: ScratchRedeemService;
  let outlets: ScratchOutletsService;
  let draw: ScratchDrawService;
  const sentOtps = new Map<string, string>(); // mobile → last code sent
  const T = `otp${rid()}`;
  let campaignId: string;
  let clubA: string;
  let rep: JwtPayload;
  let other: JwtPayload;
  let suRep: string;
  let suOther: string;
  let mobileSeq = 0;
  const nextMobile = () => `9${String(700000000 + ++mobileSeq).padStart(9, '0')}`;
  let outletSeq = 0;
  const nextOutlet = () => String(510000 + ++outletSeq);
  const savedFixed = process.env.FIXED_OTP;

  beforeAll(async () => {
    delete process.env.FIXED_OTP;
    db = await startDisposableDb({ poolSize: 20 });
    prisma = db.prisma({ poolSize: 20 });
    const notifications = { sendTrackedWhatsappTemplate: jest.fn(async () => ({ receiptId: null, requestId: `wa-${rid()}`, error: null })) };
    const msg91 = {
      isWhatsappConfigured: () => true,
      sendOtp: jest.fn(async (mobile: string, code: string) => {
        sentOtps.set(mobile, code);
        return { requestId: null };
      }),
      sendSms: jest.fn(async () => ({ requestId: `sms-${rid()}` })),
    };
    const messenger = new ScratchMessengerService(prisma as unknown as PrismaService, notifications as never, msg91 as never);
    draw = new ScratchDrawService();
    svc = new ScratchRedeemService(prisma as unknown as PrismaService, msg91 as never, draw, messenger);
    outlets = new ScratchOutletsService(prisma as unknown as PrismaService);

    await prisma.client.create({
      data: {
        id: T, internalName: T, status: 'ACTIVE', onboardedAt: new Date(), branding: {},
        features: { scratchCards: true }, approvalHierarchy: {}, notifications: {}, invoicing: {}, wallet: {},
      },
    });
    const level = await prisma.salesHierarchyLevel.create({ data: { clientId: T, code: 'XSR', name: 'Rep', level: 1 } });
    const mk = async (name: string) => {
      const userId = `u_${name}_${rid()}`;
      await prisma.user.create({ data: { id: userId, clientId: T, phone: `7${rid()}`, name, role: 'SALES_ISR', status: 'ACTIVE' } });
      const row = await prisma.salesUser.create({ data: { clientId: T, userId, hierarchyLevelId: level.id, employeeCode: `E-${name}` } });
      return { jwt: { sub: userId, role: 'SALES_ISR', clientId: T, phone: '', name } as JwtPayload, su: row.id };
    };
    ({ jwt: rep, su: suRep } = await mk('r1'));
    ({ jwt: other, su: suOther } = await mk('r2'));

    const admin = await prisma.user.create({ data: { clientId: T, phone: `6${rid()}`, name: 'Gifsy', role: 'GIFSY_ADMIN' } });
    const c = await prisma.scratchCampaign.create({
      data: {
        clientId: T, code: 'PL26', name: 'Pilot', startsAt: new Date(Date.now() - 86_400_000), endsAt: new Date(Date.now() + 30 * 86_400_000),
        redemptionOn: true, cardPrefix: 'PL', outletIdPattern: '\\d{5,10}', createdById: admin.id,
        settings: { otp: { msg91TemplateId: 'otp-scratch' }, whatsapp: { link: { templateName: 'sc_link', bodyVars: ['link'] } }, sms: { link: { dltTemplateId: 'dlt1', registeredUrlPrefix: 'http://localhost:3000/sc/', vars: { var1: 'link' } } } },
      },
    });
    campaignId = c.id;
    clubA = (await prisma.scratchClub.create({ data: { clientId: T, campaignId, name: 'Silver', sortOrder: 1, minCases: 10, capPerOutlet: 3 } })).id;
    await prisma.scratchBand.createMany({ data: [{ clientId: T, clubId: clubA, minCases: 10, cards: 1 }, { clientId: T, clubId: clubA, minCases: 20, cards: 2 }] });
    await new ScratchCardsService(prisma as unknown as PrismaService).createFromForm({ sub: admin.id, clientId: T, role: 'GIFSY_ADMIN', assumed: true } as never, campaignId, {
      lines: [{ clubId: clubA, amountRupees: 10, count: 60 }],
    });
    const ids = await prisma.scratchCard.findMany({ where: { campaignId, status: 'IN_POOL' }, take: 40, select: { id: true } });
    await prisma.scratchCard.updateMany({ where: { id: { in: ids.map((x) => x.id) } }, data: { status: 'HELD', holderSalesUserId: suRep, allocPath: [suRep], allocFromPool: true } });
  });

  afterAll(async () => {
    if (savedFixed !== undefined) process.env.FIXED_OTP = savedFixed;
    await prisma?.$disconnect();
    await db?.dispose();
  });

  /** Send a real outlet OTP through send-otp; returns the code that was "sent". */
  const sendOtp = async (outletCode: string, mobile: string, who = rep) => {
    await svc.sendOtp(who, campaignId, { outletCode, mobile });
    return sentOtps.get(mobile)!;
  };
  const submit = (outletCode: string, mobile: string, otp: string, cases = '12', key = randomUUID(), who = rep) =>
    svc.redeem(who, campaignId, { idempotencyKey: key, outletCode, mobile, cumulativeCases: cases, otp }, 'http://localhost:3000');
  const otpRow = (mobile: string) => prisma.otpCode.findFirstOrThrow({ where: { phone: mobile, purpose: 'SCRATCH_OUTLET' }, orderBy: { createdAt: 'desc' } });
  const held = () => prisma.scratchCard.count({ where: { campaignId, status: 'HELD', holderSalesUserId: suRep } });
  const redemptionCount = () => prisma.scratchRedemption.count({ where: { campaignId } });
  const wrong = (code: string) => (code === '000000' ? '111111' : '000000');

  it('wrong OTP ⇒ 422 field otp; cards untouched, no outlet, no redemption — and the wrong guess COUNTS (same counter as verify-otp)', async () => {
    const outlet = nextOutlet();
    const mobile = nextMobile();
    const code = await sendOtp(outlet, mobile);
    const [h0, r0] = [await held(), await redemptionCount()];
    const e = await submit(outlet, mobile, wrong(code)).catch((x) => x);
    expect(e).toBeInstanceOf(UnprocessableEntityException);
    expect(e.message).toBe('Wrong OTP. 2 attempt(s) left.');
    expect(fieldOf(e)).toBe('otp');
    expect(await held()).toBe(h0);
    expect(await redemptionCount()).toBe(r0);
    expect(await prisma.scratchOutlet.count({ where: { campaignId, outletCodeKey: outlet } })).toBe(0);
    expect(await otpRow(mobile)).toMatchObject({ attempts: 1, verifiedAt: null });

    // …then the right code redeems with that SAME OTP row, in one go.
    const ok = await submit(outlet, mobile, code);
    expect(ok).toMatchObject({ replayed: false, redemption: { outletCode: outlet, cardCount: 1 } });
    const row = await otpRow(mobile);
    expect(row.verifiedAt).not.toBeNull();
    expect(row.attempts).toBe(2);
    const red = await prisma.scratchRedemption.findFirstOrThrow({ where: { id: ok.redemption.id }, include: { cards: true, outlet: true } });
    expect(red.otpCodeId).toBe(row.id);
    expect(red.cards.every((c) => c.status === 'ISSUED')).toBe(true);
    expect(red.outlet).toMatchObject({ boundMobile: mobile, cardsIssued: 1 });
    expect(await held()).toBe(h0 - 1);
  });

  it('lockout shared with verify-otp: 1 wrong verify + 2 wrong submits ⇒ even the right code is refused (429, field otp); nothing given', async () => {
    const outlet = nextOutlet();
    const mobile = nextMobile();
    const code = await sendOtp(outlet, mobile);
    await expect(svc.verifyOtp(rep, campaignId, { outletCode: outlet, mobile, otp: wrong(code) })).rejects.toThrow('Wrong OTP. 2 attempt(s) left.');
    await expect(submit(outlet, mobile, wrong(code))).rejects.toThrow('Wrong OTP. 1 attempt(s) left.');
    await expect(submit(outlet, mobile, wrong(code))).rejects.toThrow('Wrong OTP. 0 attempt(s) left.');
    const r0 = await redemptionCount();
    const e = await submit(outlet, mobile, code).catch((x) => x);
    expect(e.getStatus()).toBe(429);
    expect(e.message).toBe('OTP locked after too many wrong attempts. Send a new OTP.');
    expect(fieldOf(e)).toBe('otp');
    expect(await redemptionCount()).toBe(r0);
    expect(await otpRow(mobile)).toMatchObject({ attempts: 3, verifiedAt: null });
  });

  it('expired OTP ⇒ 422 "not found or expired", nothing given', async () => {
    const outlet = nextOutlet();
    const mobile = nextMobile();
    const code = await sendOtp(outlet, mobile);
    await prisma.otpCode.updateMany({ where: { phone: mobile }, data: { expiresAt: new Date(Date.now() - 1000) } });
    const r0 = await redemptionCount();
    const e = await submit(outlet, mobile, code).catch((x) => x);
    expect(e).toBeInstanceOf(UnprocessableEntityException);
    expect(e.message).toBe('OTP not found or expired — send a new OTP.');
    expect(fieldOf(e)).toBe('otp');
    expect(await redemptionCount()).toBe(r0);
  });

  it('used OTP: a second submit (new key) with the same code ⇒ 422, nothing more given', async () => {
    const outlet = nextOutlet();
    const mobile = nextMobile();
    const code = await sendOtp(outlet, mobile);
    await submit(outlet, mobile, code, '12');
    const h0 = await held();
    const e = await submit(outlet, mobile, code, '22').catch((x) => x);
    expect(e).toBeInstanceOf(UnprocessableEntityException);
    expect(fieldOf(e)).toBe('otp');
    expect(await held()).toBe(h0);
    expect(await prisma.scratchRedemption.count({ where: { campaignId, outlet: { outletCodeKey: outlet } } })).toBe(1);
  });

  it('a refusal AFTER the right code (cases below the lowest club) rolls the OTP back with everything else — unused, attempt given back — and it still redeems after the fix', async () => {
    const outlet = nextOutlet();
    const mobile = nextMobile();
    const code = await sendOtp(outlet, mobile);
    const [h0, r0] = [await held(), await redemptionCount()];
    const e = await submit(outlet, mobile, code, '5').catch((x) => x);
    expect(e).toBeInstanceOf(UnprocessableEntityException);
    expect(fieldOf(e)).toBe('cases');
    expect(await otpRow(mobile)).toMatchObject({ attempts: 0, verifiedAt: null });
    expect([await held(), await redemptionCount()]).toEqual([h0, r0]);
    expect(await prisma.scratchOutlet.count({ where: { campaignId, outletCodeKey: outlet } })).toBe(0);
    await expect(submit(outlet, mobile, code, '12')).resolves.toMatchObject({ replayed: false });
  });

  it('a crash mid-way (after the OTP was marked used, while giving the cards) leaves NO half state', async () => {
    const outlet = nextOutlet();
    const mobile = nextMobile();
    const code = await sendOtp(outlet, mobile);
    const [h0, r0] = [await held(), await redemptionCount()];
    const spy = jest.spyOn(draw, 'assignValuesToCards').mockRejectedValueOnce(new Error('boom: process died mid-redemption'));
    try {
      await expect(submit(outlet, mobile, code)).rejects.toThrow(/boom/);
    } finally {
      spy.mockRestore();
    }
    expect(await otpRow(mobile)).toMatchObject({ verifiedAt: null, attempts: 0 });
    expect([await held(), await redemptionCount()]).toEqual([h0, r0]);
    expect(await prisma.scratchOutlet.count({ where: { campaignId, outletCodeKey: outlet } })).toBe(0);
    expect(await prisma.scratchCard.count({ where: { campaignId, status: 'ISSUED', redemptionId: null } })).toBe(0);
    await expect(submit(outlet, mobile, code)).resolves.toMatchObject({ replayed: false });
  });

  it('double Submit with the same key, fired together ⇒ ONE redemption (the other replays it); a later retry replays too', async () => {
    const outlet = nextOutlet();
    const mobile = nextMobile();
    const code = await sendOtp(outlet, mobile);
    const key = randomUUID();
    const h0 = await held();
    const [a, b] = await Promise.all([submit(outlet, mobile, code, '22', key), submit(outlet, mobile, code, '22', key)]);
    expect(a.redemption.id).toBe(b.redemption.id);
    expect([a.replayed, b.replayed].sort()).toEqual([false, true]);
    await expect(submit(outlet, mobile, code, '22', key)).resolves.toMatchObject({ replayed: true, redemption: { id: a.redemption.id } });
    expect(await prisma.scratchRedemption.count({ where: { campaignId, outlet: { outletCodeKey: outlet } } })).toBe(1);
    expect(await held()).toBe(h0 - 2);
    // Same key, a different code ⇒ loud 409, never a silent replay.
    await expect(submit(outlet, mobile, wrong(code), '22', key)).rejects.toThrow(/different OTP/);
  });

  it('same idempotency key + a DIFFERENT OTP ⇒ 409 "different OTP", and no attempt is spent on any OTP row', async () => {
    const outlet = nextOutlet();
    const mobile = nextMobile();
    const code = await sendOtp(outlet, mobile);
    const key = randomUUID();
    await submit(outlet, mobile, code, '12', key);
    const before = await prisma.otpCode.findMany({ where: { userId: rep.sub }, select: { id: true, attempts: true, verifiedAt: true } });
    const r0 = await redemptionCount();
    const e = await submit(outlet, mobile, wrong(code), '12', key).catch((x) => x);
    expect(e.getStatus()).toBe(409);
    expect(e.message).toMatch(/different OTP/);
    expect(fieldOf(e)).toBeNull();
    expect(await prisma.otpCode.findMany({ where: { userId: rep.sub }, select: { id: true, attempts: true, verifiedAt: true } })).toEqual(before);
    expect(await redemptionCount()).toBe(r0);
  });

  it('OTP sent to mobile A, submitted with mobile B ⇒ refused (422 field otp), nothing given, no attempt claimed on A', async () => {
    const outlet = nextOutlet();
    const mobileA = nextMobile();
    const mobileB = nextMobile();
    const code = await sendOtp(outlet, mobileA);
    const [h0, r0] = [await held(), await redemptionCount()];
    const e = await submit(outlet, mobileB, code).catch((x) => x);
    expect(e).toBeInstanceOf(UnprocessableEntityException);
    expect(e.message).toBe('OTP not found or expired — send a new OTP.');
    expect(fieldOf(e)).toBe('otp');
    expect(await otpRow(mobileA)).toMatchObject({ attempts: 0, verifiedAt: null });
    expect(await prisma.otpCode.count({ where: { phone: mobileB } })).toBe(0);
    expect([await held(), await redemptionCount()]).toEqual([h0, r0]);
    // A is still usable with its own mobile.
    await expect(submit(outlet, mobileA, code)).resolves.toMatchObject({ replayed: false });
  });

  it('mixed wrong guesses interleaved (submit → verify-otp → submit) share ONE counter ⇒ locked for both paths', async () => {
    const outlet = nextOutlet();
    const mobile = nextMobile();
    const code = await sendOtp(outlet, mobile);
    await expect(submit(outlet, mobile, wrong(code))).rejects.toThrow('Wrong OTP. 2 attempt(s) left.');
    await expect(svc.verifyOtp(rep, campaignId, { outletCode: outlet, mobile, otp: wrong(code) })).rejects.toThrow('Wrong OTP. 1 attempt(s) left.');
    await expect(submit(outlet, mobile, wrong(code))).rejects.toThrow('Wrong OTP. 0 attempt(s) left.');
    const r0 = await redemptionCount();
    const v = await svc.verifyOtp(rep, campaignId, { outletCode: outlet, mobile, otp: code }).catch((x) => x);
    expect(v.getStatus()).toBe(429);
    const s = await submit(outlet, mobile, code).catch((x) => x);
    expect(s.getStatus()).toBe(429);
    expect(fieldOf(s)).toBe('otp');
    expect(await otpRow(mobile)).toMatchObject({ attempts: 3, verifiedAt: null });
    expect(await redemptionCount()).toBe(r0);
  });

  itServer('true race: 6 parallel submits (same key) ⇒ exactly one redemption', async () => {
    const outlet = nextOutlet();
    const mobile = nextMobile();
    const code = await sendOtp(outlet, mobile);
    const key = randomUUID();
    const res = await Promise.allSettled(Array.from({ length: 6 }, () => submit(outlet, mobile, code, '12', key)));
    const ok = res.filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof submit>>> => r.status === 'fulfilled');
    expect(new Set(ok.map((r) => r.value.redemption.id)).size).toBe(1);
    expect(ok.filter((r) => !r.value.replayed)).toHaveLength(1);
    expect(await prisma.scratchRedemption.count({ where: { campaignId, outlet: { outletCodeKey: outlet } } })).toBe(1);
  });

  it('another rep cannot use my OTP (userId-bound) — 422, nothing given, my OTP untouched', async () => {
    const outlet = nextOutlet();
    const mobile = nextMobile();
    const code = await sendOtp(outlet, mobile);
    const e = await submit(outlet, mobile, code, '12', randomUUID(), other).catch((x) => x);
    expect(e).toBeInstanceOf(UnprocessableEntityException);
    expect(await otpRow(mobile)).toMatchObject({ attempts: 0, verifiedAt: null });
  });

  it('the older path still works: verify-otp → otpRef → redeem', async () => {
    const outlet = nextOutlet();
    const mobile = nextMobile();
    const code = await sendOtp(outlet, mobile);
    const v = await svc.verifyOtp(rep, campaignId, { outletCode: outlet, mobile, otp: code });
    await expect(
      svc.redeem(rep, campaignId, { idempotencyKey: randomUUID(), outletCode: outlet, mobile, cumulativeCases: '12', otpRef: v.otpRef }, 'http://localhost:3000'),
    ).resolves.toMatchObject({ replayed: false });
  });

  // ── Outlet search on the real schema ─────────────────────────────────────────────────────────────────────────────

  it('search, switch OFF: the campaign list by ID prefix (any case) or canonical name; exact name first; masked mobile; no blank-ID rows', async () => {
    const mk = (outletCode: string, name: string | null, extra: Record<string, unknown> = {}) =>
      prisma.scratchOutlet.create({
        data: { clientId: T, campaignId, outletCode, outletCodeKey: outletCode ? outletCode.toUpperCase() : `~NO-ID~${rid()}`, name, nameKey: outletTextKey(name), nameSource: 'UPLOAD', inList: true, ...extra },
      });
    await mk('AB12345', 'Sharma General Store', { uploadMobile: '9811112222', beatName: 'Mon' });
    await mk('77001', 'Sharma', { beatName: 'Tue', mappedSalesUserId: suOther });
    await mk('77002', 'Gupta & Sons');
    await mk('', 'Sharma Kirana (no id)');
    const res = await outlets.search(rep, campaignId, 'sharma', 10);
    expect(res.mapping).toBe(false);
    expect(res.rows.map((r) => r.name)).toEqual(['Sharma', 'Sharma General Store']); // exact canonical name first; blank-ID left out
    expect(res.rows[0]).toMatchObject({ exactNameMatch: true, tag: null, beatName: 'Tue', outletCode: '77001' });
    // Switch OFF: data minimisation — no mobile hint or figures (owner 2026-12-09).
    expect(res.rows[1]).toMatchObject({ exactNameMatch: false, mobileHint: null, cumulativeCases: null, cardsIssued: null, outletId: expect.any(String) });
    expect(JSON.stringify(res)).not.toContain('2222');
    // A row whose name key is NOT filled yet but whose name equals q (any case) is exact and comes first.
    await prisma.scratchOutlet.create({ data: { clientId: T, campaignId, outletCode: '77010', outletCodeKey: '77010', name: 'Aa Zed Mart Two', nameKey: 'aa zed mart two', nameSource: 'UPLOAD', inList: true } });
    await prisma.scratchOutlet.create({ data: { clientId: T, campaignId, outletCode: '77011', outletCodeKey: '77011', name: 'ZED MART', nameKey: null, nameSource: 'UPLOAD', inList: true } });
    const zed = await outlets.search(rep, campaignId, 'zed mart', 10);
    expect(zed.rows.map((r) => [r.outletCode, r.exactNameMatch])).toEqual([['77011', true], ['77010', false]]);
    expect(res.exactNameMatch).toBe(true);
    expect((await outlets.search(rep, campaignId, 'ab12', 10)).rows.map((r) => r.outletCode)).toEqual(['AB12345']); // ID prefix, any case
    expect((await outlets.search(rep, campaignId, '2345', 10)).rows).toEqual([]); // not a prefix
    expect((await outlets.search(rep, campaignId, 'GUPTA SONS', 10)).rows.map((r) => r.outletCode)).toEqual(['77002']); // canonical (& ignored)
    expect((await outlets.search(rep, campaignId, '', 10)).rows).toEqual([]);
    await expect(outlets.search({ ...rep, clientId: `${T}x` }, campaignId, 'sharma')).rejects.toThrow(/Campaign not found/);
  });

  it('search, switch ON: unchanged scoping — never another ISR\'s mapped outlet; mine tagged MINE, unmapped OPEN', async () => {
    await prisma.client.update({ where: { id: T }, data: { features: { scratchCards: true, scratchOutletMapping: true } } });
    try {
      await prisma.scratchOutlet.create({ data: { clientId: T, campaignId, outletCode: '88001', outletCodeKey: '88001', name: 'Verma Mine', nameKey: 'verma mine', nameSource: 'UPLOAD', inList: true, mappedSalesUserId: suRep } });
      await prisma.scratchOutlet.create({ data: { clientId: T, campaignId, outletCode: '88002', outletCodeKey: '88002', name: 'Verma Theirs', nameKey: 'verma theirs', nameSource: 'UPLOAD', inList: true, mappedSalesUserId: suOther } });
      await prisma.scratchOutlet.create({ data: { clientId: T, campaignId, outletCode: '88003', outletCodeKey: '88003', name: 'Verma Open', nameKey: 'verma open', nameSource: 'UPLOAD', inList: true } });
      const res = await outlets.search(rep, campaignId, 'verma', 10);
      expect(res.mapping).toBe(true);
      expect(res.rows.map((r) => [r.outletCode, r.tag])).toEqual([['88001', 'MINE'], ['88003', 'OPEN']]);
    } finally {
      await prisma.client.update({ where: { id: T }, data: { features: { scratchCards: true } } });
    }
  });
});
