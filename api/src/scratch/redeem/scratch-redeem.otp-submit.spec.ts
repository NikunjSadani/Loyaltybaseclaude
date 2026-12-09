/**
 * One-screen redeem (owner 2026-12-09): POST …/redeem with the typed `otp` — the code is checked by THE verify-otp
 * check (same OTP row, same attempt counter / lockout) and the cards are given in one go; `details.field` on refusals.
 * The real-database all-or-nothing / concurrency proof is test/scratch-redeem-otp-submit.e2e-spec.ts (PGlite).
 */
import { BadRequestException, ConflictException, HttpException, UnprocessableEntityException } from '@nestjs/common';
import { ScratchRedeemService } from './scratch-redeem.service';
import { fieldOfValidationMessage, withFieldDefault } from './redeem-field-errors';
import { SCRATCH_OTP_MAX_ATTEMPTS } from './redeem.rules';
import { ScratchRedeemController } from './scratch-redeem.controller';

/* eslint-disable @typescript-eslint/no-explicit-any */

const REP = { sub: 'u-rep', role: 'SALES_ISR', clientId: 'pladis', phone: '', name: 'Rep' };
const now = Date.now();

const fieldOf = (e: unknown) => ((e as HttpException).getResponse() as { details?: { field?: unknown } }).details?.field;

function harness(o: { otpCode?: string; expired?: boolean; attempts?: number; features?: unknown; held?: number; outlet?: Record<string, unknown> | null } = {}) {
  const campaign = {
    id: 'c1', clientId: 'pladis', code: 'PL25', name: 'Pilot', startsAt: new Date(now - 86_400_000), endsAt: new Date(now + 86_400_000),
    redemptionOn: true, outletIdPattern: '\\d{5,10}', outletIdMinLen: null, outletIdMaxLen: null, settings: { otp: { msg91TemplateId: 't' } },
  };
  // One OTP row (the newest live one for c1:123456 / 9876543210 / u-rep).
  const otp = {
    id: 'otp1', userId: 'u-rep', phone: '9876543210', purpose: 'SCRATCH_OUTLET', referenceId: 'c1:123456', code: o.otpCode ?? '424242',
    attempts: o.attempts ?? 0, maxAttempts: SCRATCH_OTP_MAX_ATTEMPTS, verifiedAt: null as Date | null,
    expiresAt: new Date(now + (o.expired ? -1000 : 600_000)), createdAt: new Date(now - 10_000),
  };
  const p: any = {
    scratchCampaign: { findFirst: jest.fn(async ({ where }: any) => (where.id === 'c1' && where.clientId === 'pladis' ? campaign : null)) },
    client: { findUnique: jest.fn(async () => ({ features: o.features ?? { scratchCards: true }, status: 'ACTIVE' })) },
    clientDomain: { findMany: jest.fn(async () => []) },
    salesUser: { findFirst: jest.fn(async () => ({ id: 'su-rep', isActive: true })) },
    user: { findFirst: jest.fn(async () => null) },
    scratchCard: { count: jest.fn(async () => o.held ?? 4), updateMany: jest.fn(async () => ({ count: 1 })) },
    scratchOutlet: {
      findFirst: jest.fn(async () => (o.outlet === undefined ? null : o.outlet)),
      findMany: jest.fn(async () => []),
      create: jest.fn(async ({ data }: any) => ({ id: 'o-new', cumulativeCases: '0', cardsIssued: 0, clubId: null, uploadMobile: null, boundMobile: null, mappedSalesUserId: null, ...data })),
      update: jest.fn(async () => ({})),
    },
    scratchClub: { findMany: jest.fn(async () => [{ id: 'k1', name: 'Silver', sortOrder: 1, minCases: '10', capPerOutlet: 3, bands: [{ minCases: '10', cards: 1 }] }]) },
    scratchRedemption: {
      findFirst: jest.fn(async () => null),
      findUnique: jest.fn(async () => null),
      count: jest.fn(async () => 0),
      groupBy: jest.fn(async () => []),
      create: jest.fn(async () => ({ id: 'r-new', ref: 'SC-PL25-000001' })),
    },
    scratchLinkToken: { create: jest.fn(async () => ({})) },
    scratchMessage: { create: jest.fn(async () => ({ id: 'm1' })) },
    auditLog: { create: jest.fn(async () => ({})) },
    otpCode: {
      findFirst: jest.fn(async ({ where }: any) => {
        if (where.id && where.id !== otp.id) return null;
        if (where.userId && where.userId !== otp.userId) return null;
        if ('verifiedAt' in where && where.verifiedAt === null && otp.verifiedAt) return null;
        if (where.expiresAt?.gt && otp.expiresAt <= where.expiresAt.gt) return null;
        if (where.referenceId && where.referenceId !== otp.referenceId) return null;
        if (where.phone && where.phone !== otp.phone) return null;
        return { ...otp };
      }),
      findUnique: jest.fn(async () => ({ expiresAt: otp.expiresAt, verifiedAt: otp.verifiedAt })),
      updateMany: jest.fn(async ({ where, data }: any) => {
        if (data.verifiedAt) {
          if (otp.verifiedAt) return { count: 0 };
          otp.verifiedAt = data.verifiedAt;
          return { count: 1 };
        }
        if (data.attempts?.decrement && otp.attempts > 0) {
          otp.attempts -= 1;
          return { count: 1 };
        }
        void where;
        return { count: 0 };
      }),
    },
    $executeRaw: jest.fn(async () => 1),
    $queryRaw: jest.fn(async (a: any) => {
      const q = Array.isArray(a) ? a.join('') : (a?.strings ?? []).join('');
      if (q.includes('otp_codes')) {
        // claimOtpAttempt: conditional increment
        if (otp.verifiedAt || otp.attempts >= otp.maxAttempts || otp.expiresAt <= new Date()) return [];
        otp.attempts += 1;
        return [{ attempts: otp.attempts }];
      }
      if (q.includes('"nameKey" IS NULL')) return [];
      return q.includes('scratch_cards') ? [{ id: 'card1' }] : [{ id: 'c1' }];
    }),
  };
  p.$transaction = jest.fn(async (fn: any) => fn(p));
  const draw = { resolveZoneKey: jest.fn(async () => 'Z'), assignValuesToCards: jest.fn(async () => ({ zoneKey: 'Z', totalPaise: 1000n, forcedOffRatio: 0 })) };
  const messenger = { sendLinkMessages: jest.fn(async () => []) };
  const svc = new ScratchRedeemService(p, { isWhatsappConfigured: () => true, sendOtp: jest.fn() } as never, draw as never, messenger as never);
  return { svc, p, otp, draw };
}

const dto = (over: Record<string, unknown> = {}) => ({ idempotencyKey: 'key-12345678', outletCode: '123456', mobile: '9876543210', otp: '424242', cumulativeCases: '12', ...over });
const savedRow = (otpCodeId = 'otp1') => ({
  id: 'r-new', clientId: 'pladis', ref: 'SC-PL25-000001', createdAt: new Date(), cardCount: 1, casesBefore: '0', casesAfter: '12', outletMobile: '9876543210',
  outletProgress: 'LINK_SENT', linkIssuedAt: new Date(), linkSendCount: 1, linkTokenHash: 'h', redeemedBySalesUserId: 'su-rep', otpCodeId,
  outlet: { id: 'o-new', outletCode: '123456', outletCodeKey: '123456', name: null, inList: false, beatName: null }, club: { id: 'k1', name: 'Silver' }, messages: [],
});

describe('ScratchRedeemService — submit with the typed OTP (one-screen redeem, 2026-12-09)', () => {
  const saved = process.env.FIXED_OTP;
  beforeEach(() => delete process.env.FIXED_OTP);
  afterAll(() => {
    if (saved !== undefined) process.env.FIXED_OTP = saved;
  });

  it('correct code ⇒ checked (one attempt claimed), marked used INSIDE the transaction, redemption saved with that OTP row', async () => {
    const t = harness();
    t.p.scratchRedemption.findFirst.mockResolvedValueOnce(null).mockResolvedValue(savedRow());
    const r = await t.svc.redeem(REP as never, 'c1', dto() as never);
    expect(r).toMatchObject({ replayed: false, redemption: { id: 'r-new' } });
    expect(t.otp.verifiedAt).toBeInstanceOf(Date);
    expect(t.otp.attempts).toBe(1);
    expect(t.p.scratchRedemption.create.mock.calls[0][0].data).toMatchObject({ otpCodeId: 'otp1', idempotencyKey: 'key-12345678', cardCount: 1 });
    // The OTP lookup is bound to this rep + campaign + outlet + mobile.
    const live = t.p.otpCode.findFirst.mock.calls.find((c: any) => c[0].where.verifiedAt === null)[0].where;
    expect(live).toMatchObject({ userId: 'u-rep', referenceId: 'c1:123456', phone: '9876543210', purpose: 'SCRATCH_OUTLET' });
    // marked used inside the transaction (the $transaction callback ran markOtpUsed)
    const markIdx = t.p.otpCode.updateMany.mock.invocationCallOrder[0];
    expect(markIdx).toBeGreaterThan(t.p.$transaction.mock.invocationCallOrder[0]);
  });

  it('wrong code ⇒ 422 field otp, NOTHING given (no transaction), the verify-otp counter goes up', async () => {
    const t = harness();
    const e = await t.svc.redeem(REP as never, 'c1', dto({ otp: '111111' }) as never).catch((x) => x);
    expect(e).toBeInstanceOf(UnprocessableEntityException);
    expect((e as Error).message).toBe('Wrong OTP. 2 attempt(s) left.');
    expect(fieldOf(e)).toBe('otp');
    expect(t.otp.attempts).toBe(1);
    expect(t.otp.verifiedAt).toBeNull();
    expect(t.p.$transaction).not.toHaveBeenCalled();
    expect(t.p.scratchRedemption.create).not.toHaveBeenCalled();
    expect(t.p.scratchCard.updateMany).not.toHaveBeenCalled();
  });

  it('the SAME counter as verify-otp: wrong guesses across verify-otp and submit lock the OTP after 3 (429, field otp)', async () => {
    const t = harness();
    await expect(t.svc.verifyOtp(REP as never, 'c1', { outletCode: '123456', mobile: '9876543210', otp: '000000' })).rejects.toThrow('Wrong OTP. 2 attempt(s) left.');
    await expect(t.svc.redeem(REP as never, 'c1', dto({ otp: '000001' }) as never)).rejects.toThrow('Wrong OTP. 1 attempt(s) left.');
    await expect(t.svc.redeem(REP as never, 'c1', dto({ otp: '000002' }) as never)).rejects.toThrow('Wrong OTP. 0 attempt(s) left.');
    const e = await t.svc.redeem(REP as never, 'c1', dto() as never).catch((x) => x); // even the RIGHT code now
    expect((e as HttpException).getStatus()).toBe(429);
    expect((e as Error).message).toBe('OTP locked after too many wrong attempts. Send a new OTP.');
    expect(fieldOf(e)).toBe('otp');
    expect(t.p.scratchRedemption.create).not.toHaveBeenCalled();
    expect(t.otp.attempts).toBe(SCRATCH_OTP_MAX_ATTEMPTS);
  });

  it('expired code ⇒ 422 "OTP not found or expired", field otp, nothing given, no attempt spent', async () => {
    const t = harness({ expired: true });
    const e = await t.svc.redeem(REP as never, 'c1', dto() as never).catch((x) => x);
    expect(e).toBeInstanceOf(UnprocessableEntityException);
    expect((e as Error).message).toBe('OTP not found or expired — send a new OTP.');
    expect(fieldOf(e)).toBe('otp');
    expect(t.otp.attempts).toBe(0);
    expect(t.p.$transaction).not.toHaveBeenCalled();
  });

  it('an OTP already used (verify-otp or an earlier submit) ⇒ 422 not found, field otp, nothing given', async () => {
    const t = harness();
    t.otp.verifiedAt = new Date();
    const e = await t.svc.redeem(REP as never, 'c1', dto({ idempotencyKey: 'other-key-123' }) as never).catch((x) => x);
    expect(e).toBeInstanceOf(UnprocessableEntityException);
    expect(fieldOf(e)).toBe('otp');
    expect(t.p.scratchRedemption.create).not.toHaveBeenCalled();
  });

  it('both / neither of otp and otpRef, or a malformed otp ⇒ 400 field otp, before anything is read', async () => {
    for (const over of [{ otpRef: 'otp1' }, { otp: undefined }, { otp: '' }, { otp: '12ab' }, { otp: '123' }, { otp: '123456789' }]) {
      const t = harness();
      const body = { ...dto(over) } as Record<string, unknown>;
      if (!('otpRef' in over)) delete body.otpRef;
      const e = await t.svc.redeem(REP as never, 'c1', body as never).catch((x) => x);
      expect(e).toBeInstanceOf(BadRequestException);
      expect(fieldOf(e)).toBe('otp');
      expect(t.p.otpCode.findFirst).not.toHaveBeenCalled();
      expect(t.p.scratchRedemption.findFirst).not.toHaveBeenCalled();
    }
  });

  it('double Submit (same idempotencyKey): the second replays the first result — no second check, no second redemption', async () => {
    const t = harness();
    t.p.scratchRedemption.findFirst.mockResolvedValueOnce(null).mockResolvedValue(savedRow());
    await t.svc.redeem(REP as never, 'c1', dto() as never);
    const again = await t.svc.redeem(REP as never, 'c1', dto() as never);
    expect(again).toMatchObject({ replayed: true, redemption: { id: 'r-new' } });
    expect(t.p.scratchRedemption.create).toHaveBeenCalledTimes(1);
    expect(t.otp.attempts).toBe(1); // the replay never claimed an attempt
    // Same key, a different code ⇒ loud 409 "different OTP", never a silent replay.
    const e = await t.svc.redeem(REP as never, 'c1', dto({ otp: '999999' }) as never).catch((x) => x);
    expect(e).toBeInstanceOf(ConflictException);
    expect((e as Error).message).toMatch(/different OTP/);
    expect(fieldOf(e)).toBeNull();
  });

  it('parallel double tap: the twin committed between our check and ours ⇒ the twin\'s result (not a refusal)', async () => {
    const t = harness();
    t.otp.verifiedAt = new Date(); // the twin used the OTP …
    // … and its redemption is visible on the re-check after the refused OTP check (1st read = fast path: not yet).
    t.p.scratchRedemption.findFirst.mockResolvedValueOnce(null).mockResolvedValue(savedRow());
    await expect(t.svc.redeem(REP as never, 'c1', dto() as never)).resolves.toMatchObject({ replayed: true, redemption: { id: 'r-new' } });
    expect(t.p.scratchRedemption.create).not.toHaveBeenCalled();
  });

  it('correct code but the redemption is refused (cases below the lowest club) ⇒ nothing saved, the attempt is given back, field cases', async () => {
    const t = harness();
    const e = await t.svc.redeem(REP as never, 'c1', dto({ cumulativeCases: '5' }) as never).catch((x) => x);
    expect(e).toBeInstanceOf(UnprocessableEntityException);
    expect(fieldOf(e)).toBe('cases');
    expect(t.otp.attempts).toBe(0); // refunded — the right code never eats into the wrong-guess allowance
    expect(t.p.scratchRedemption.create).not.toHaveBeenCalled();
  });

  it('a resend in between (the checked OTP is no longer the live one) ⇒ 422 not found inside the transaction, nothing given', async () => {
    const t = harness();
    const realFind = t.p.otpCode.findFirst.getMockImplementation();
    let n = 0;
    t.p.otpCode.findFirst.mockImplementation(async (args: any) => {
      const row = await realFind(args);
      // 1st live read = the check; 2nd (inside the transaction) = a newer OTP replaced it.
      if (args.where.verifiedAt === null && ++n === 2) return row ? { ...row, id: 'otp2' } : null;
      return row;
    });
    const e = await t.svc.redeem(REP as never, 'c1', dto() as never).catch((x) => x);
    expect(e).toBeInstanceOf(UnprocessableEntityException);
    expect((e as Error).message).toBe('OTP not found or expired — send a new OTP.');
    expect(t.p.scratchRedemption.create).not.toHaveBeenCalled();
    expect(t.otp.verifiedAt).toBeNull();
  });

  it('FIXED_OTP (test servers only) is accepted exactly as at verify-otp', async () => {
    process.env.FIXED_OTP = '123456';
    const t = harness();
    t.p.scratchRedemption.findFirst.mockResolvedValueOnce(null).mockResolvedValue(savedRow());
    await expect(t.svc.redeem(REP as never, 'c1', dto({ otp: '123456' }) as never)).resolves.toMatchObject({ replayed: false });
  });

  it('another tenant\'s campaign ⇒ 404 before an attempt is spent', async () => {
    const t = harness();
    const e = await t.svc.redeem({ ...REP, clientId: 'other' } as never, 'c1', dto() as never).catch((x) => x);
    expect((e as HttpException).getStatus()).toBe(404);
    expect(t.otp.attempts).toBe(0);
  });

  it('the otpRef path still works (backward compatible) and its refusals carry field otp', async () => {
    const t = harness();
    t.otp.verifiedAt = new Date(); // verified through verify-otp
    t.p.scratchRedemption.findFirst.mockResolvedValueOnce(null).mockResolvedValue(savedRow());
    await expect(t.svc.redeem(REP as never, 'c1', dto({ otp: undefined, otpRef: 'otp1' }) as never)).resolves.toMatchObject({ replayed: false });
    const u = harness();
    u.p.otpCode.findFirst.mockResolvedValue(null);
    const e = await u.svc.redeem(REP as never, 'c1', dto({ otp: undefined, otpRef: 'otp9', idempotencyKey: 'k2-12345678' }) as never).catch((x) => x);
    expect(e).toBeInstanceOf(ConflictException);
    expect((e as Error).message).toMatch(/not verified/);
    expect(fieldOf(e)).toBe('otp');
  });
});

describe('quote needs NO OTP (one-screen redeem: cards worked out live from outlet + mobile + cases)', () => {
  it('quote answers with the cards before any OTP is sent or verified — no OTP row is read or touched; still throttled', async () => {
    const t = harness();
    const q = await t.svc.quote(REP as never, 'c1', { outletCode: '123456', mobile: '9876543210', cumulativeCases: '12' });
    expect(q).toMatchObject({ ok: true, cardCount: 1, club: { name: 'Silver' } });
    for (const fn of ['findFirst', 'findUnique', 'updateMany']) expect(t.p.otpCode[fn]).not.toHaveBeenCalled();
    expect(t.p.$queryRaw).not.toHaveBeenCalled(); // no attempt claim
    expect(Reflect.getMetadata('THROTTLER:LIMITdefault', ScratchRedeemController.prototype.quote)).toBe(10);
  });
});

describe('details.field on send-otp / quote / redeem refusals (messages unchanged)', () => {
  it('mobile, outlet, cases, campaign, newOutletName / newOutletBeat', async () => {
    const t = harness();
    const f = async (p: Promise<unknown>) => fieldOf(await p.catch((x) => x));
    expect(await f(t.svc.sendOtp(REP as never, 'c1', { outletCode: '123456', mobile: '12' }))).toBe('mobile');
    expect(await f(t.svc.sendOtp(REP as never, 'c1', { outletCode: '', mobile: '9876543210' }))).toBe('outlet');
    expect(await f(t.svc.sendOtp(REP as never, 'c1', { outletCode: 'AB', mobile: '9876543210' }))).toBe('outlet'); // format
    expect(await f(t.svc.quote(REP as never, 'c1', { outletCode: '123456', mobile: '9876543210', cumulativeCases: 'x' }))).toBe('cases');
    const bound = harness({ outlet: { outletCode: '123456', uploadMobile: '9000000001', boundMobile: null } });
    const e = await bound.svc.sendOtp(REP as never, 'c1', { outletCode: '123456', mobile: '9876543210' }).catch((x) => x);
    expect(e.message).toBe("This outlet's registered mobile is 9000000001 — the OTP must go to that number.");
    expect(fieldOf(e)).toBe('mobile');
    const closed = harness({ features: {} });
    expect(await f(closed.svc.sendOtp(REP as never, 'c1', { outletCode: '123456', mobile: '9876543210' }))).toBe('campaign');
    const on = harness({ features: { scratchCards: true, scratchOutletMapping: true } });
    expect(await f(on.svc.sendOtp(REP as never, 'c1', { newOutletName: 'Ravi', mobile: '9876543210' } as never))).toBe('newOutletBeat');
    expect(await f(on.svc.sendOtp(REP as never, 'c1', { newOutletBeat: 'Mon', mobile: '9876543210' } as never))).toBe('newOutletName');
    expect(await f(t.svc.redeem(REP as never, 'c1', dto({ outletName: 'Visit www.win.com' }) as never))).toBe('newOutletName');
  });

  it('the redeem-handler interceptor: a 400/409/422 without a field gets field null (or the body property for validation errors); others untouched', () => {
    const plain = withFieldDefault(new ConflictException('Some of your cards are being moved right now.')) as HttpException;
    expect(plain.getStatus()).toBe(409);
    expect(plain.getResponse()).toMatchObject({ message: 'Some of your cards are being moved right now.', details: { field: null } });
    const kept = withFieldDefault(new ConflictException({ message: 'x', details: { clubId: 'k1', field: 'cases' } })) as HttpException;
    expect(kept.getResponse()).toMatchObject({ details: { clubId: 'k1', field: 'cases' } });
    const extra = withFieldDefault(new ConflictException({ message: 'pool', details: { code: 'POOL' } })) as HttpException;
    expect(extra.getResponse()).toMatchObject({ message: 'pool', details: { code: 'POOL', field: null } });
    const v = withFieldDefault(new BadRequestException(['mobile must be a string', 'cumulativeCases must be a string'])) as HttpException;
    expect(v.getResponse()).toMatchObject({ message: ['mobile must be a string', 'cumulativeCases must be a string'], details: { field: 'mobile' } });
    const f403 = new HttpException('Forbidden', 403);
    expect(withFieldDefault(f403)).toBe(f403);
    expect(fieldOfValidationMessage(['otp must be shorter than or equal to 20 characters'])).toBe('otp');
    expect(fieldOfValidationMessage('cumulativeCases must be a string')).toBe('cases');
    expect(fieldOfValidationMessage('idempotencyKey must be longer')).toBeNull();
  });
});
