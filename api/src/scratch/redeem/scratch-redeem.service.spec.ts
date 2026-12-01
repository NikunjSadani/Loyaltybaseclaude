import { BadGatewayException, ConflictException, ForbiddenException, HttpException, UnprocessableEntityException } from '@nestjs/common';
import { ScratchRedeemService } from './scratch-redeem.service';
import { SCRATCH_MAX_OTPS_PER_REP_PER_DAY } from './redeem.rules';
import { startOfIstDay } from '../../common/ist-date';

const REP = { sub: 'u-rep', role: 'SALES_ISR', clientId: 'pladis', phone: '', name: 'Rep' };
const now = Date.now();

function setup(over: { outlet?: Record<string, unknown> | null; other?: Record<string, unknown> | null; held?: number; settings?: unknown; recent?: Date[]; configured?: boolean; features?: unknown; campaign?: Record<string, unknown>; staff?: boolean; repToday?: number } = {}) {
  const campaign = {
    id: 'c1',
    clientId: 'pladis',
    code: 'PL25',
    name: 'Pilot',
    startsAt: new Date(now - 86_400_000),
    endsAt: new Date(now + 86_400_000),
    redemptionOn: true,
    outletIdPattern: '\\d{5,10}',
    outletIdMinLen: null,
    outletIdMaxLen: null,
    settings: over.settings ?? { otp: { msg91TemplateId: 'otp-scratch' } },
    ...over.campaign,
  };
  const prisma = {
    scratchCampaign: { findFirst: jest.fn().mockResolvedValue(campaign) },
    client: { findUnique: jest.fn().mockResolvedValue({ features: over.features ?? { scratchCards: true }, status: 'ACTIVE' }) },
    salesUser: { findFirst: jest.fn().mockResolvedValue({ id: 'su-rep', isActive: true }) },
    scratchCard: { count: jest.fn().mockResolvedValue(over.held ?? 4) },
    scratchOutlet: {
      findFirst: jest
        .fn()
        .mockImplementationOnce(async () => (over.outlet === undefined ? null : over.outlet))
        .mockImplementation(async () => over.other ?? null),
    },
    user: { findFirst: jest.fn().mockResolvedValue(over.staff ? { id: 'u-staff' } : null) },
    otpCode: {
      count: jest.fn().mockResolvedValue(over.repToday ?? 0),
      findMany: jest.fn().mockResolvedValue((over.recent ?? []).map((createdAt) => ({ createdAt }))),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      create: jest.fn().mockResolvedValue({ id: 'otp1' }),
      findFirst: jest.fn(),
    },
    scratchMessage: { create: jest.fn().mockResolvedValue({ id: 'msg' }) },
    scratchRedemption: { findFirst: jest.fn() },
    scratchLinkToken: { count: jest.fn().mockResolvedValue(0), create: jest.fn().mockResolvedValue({}) },
    $executeRaw: jest.fn().mockResolvedValue(1),
  } as Record<string, any>;
  prisma.$transaction = jest.fn(async (fn: (tx: unknown) => unknown) => fn(prisma));
  const msg91 = {
    isWhatsappConfigured: jest.fn().mockReturnValue(over.configured ?? true),
    sendOtp: jest.fn().mockResolvedValue({ requestId: 'r1' }),
  };
  const svc = new ScratchRedeemService(prisma as never, msg91 as never, {} as never, {} as never);
  return { svc, prisma: prisma as any, msg91 };
}

const send = (t: ReturnType<typeof setup>, mobile = '9876543210', outletCode = '123456') =>
  t.svc.sendOtp(REP as never, 'c1', { outletCode, mobile });

describe('ScratchRedeemService — OTP + guards', () => {
  const saved = process.env.FIXED_OTP;
  beforeAll(() => delete process.env.FIXED_OTP);
  afterAll(() => {
    if (saved !== undefined) process.env.FIXED_OTP = saved;
  });

  it('SALES only (OQ-3): HO / MIS / Gifsy are refused', async () => {
    for (const role of ['CLIENT_ADMIN', 'MIS_USER', 'GIFSY_ADMIN']) {
      const t = setup();
      await expect(t.svc.sendOtp({ ...REP, role } as never, 'c1', { outletCode: '123456', mobile: '9876543210' })).rejects.toThrow(ForbiddenException);
      await expect(t.svc.quote({ ...REP, role } as never, 'c1', { outletCode: '123456', mobile: '9876543210', cumulativeCases: '10' })).rejects.toThrow(ForbiddenException);
    }
  });

  it('sends the OTP with the campaign template, bound to rep + campaign + outlet, and logs the send', async () => {
    const t = setup();
    const r = await send(t);
    expect(r).toMatchObject({ sent: true, mobile: '9876543210' }); // in FULL to staff (owner 2026-11-30, F-e)
    expect(r).not.toHaveProperty('maskedMobile');
    expect(t.msg91.sendOtp).toHaveBeenCalledWith('9876543210', expect.stringMatching(/^\d{6}$/), 'SMS', 'otp-scratch');
    expect(t.prisma.otpCode.create.mock.calls[0][0].data).toMatchObject({
      userId: 'u-rep',
      phone: '9876543210',
      purpose: 'SCRATCH_OUTLET',
      referenceId: 'c1:123456',
      maxAttempts: 3,
    });
    // Superseded codes are expired, not deleted — they still count towards the per-phone cap.
    expect(t.prisma.otpCode.updateMany.mock.calls[0][0].data).toEqual({ expiresAt: expect.any(Date) });
    expect(t.prisma.scratchMessage.create.mock.calls[0][0].data).toMatchObject({ kind: 'OTP', status: 'SENT', phoneMasked: '••••3210' });
  });

  it('M4: a listed mobile must be the OTP mobile (clear refusal)', async () => {
    const t = setup({ outlet: { outletCode: '123456', uploadMobile: '9000000001', boundMobile: null } });
    await expect(send(t)).rejects.toThrow("This outlet's registered mobile is 9000000001 — the OTP must go to that number.");
    expect(t.msg91.sendOtp).not.toHaveBeenCalled();
  });

  it('binding: outlet bound to another mobile, or mobile bound / listed to another outlet', async () => {
    await expect(send(setup({ outlet: { uploadMobile: null, boundMobile: '9000000002' } }))).rejects.toThrow(/already linked to mobile 9000000002/);
    await expect(send(setup({ outlet: null, other: { outletCode: '777777', boundMobile: '9876543210' } }))).rejects.toThrow(/already linked to outlet 777777/);
    await expect(send(setup({ outlet: null, other: { outletCode: '888888', boundMobile: null } }))).rejects.toThrow(/registered mobile of outlet 888888/);
  });

  it('unknown outlet must match the campaign outlet-ID format (OQ-8)', async () => {
    await expect(send(setup(), '9876543210', 'AB')).rejects.toThrow(UnprocessableEntityException);
  });

  it('a rep holding no cards cannot start a redemption', async () => {
    await expect(send(setup({ held: 0 }))).rejects.toThrow(/You hold no cards/);
  });

  it('campaign not live ⇒ refused with the reason (switch off / module off)', async () => {
    await expect(send(setup({ campaign: { redemptionOn: false } }))).rejects.toThrow(/switched off/);
    await expect(send(setup({ features: {} }))).rejects.toThrow(ConflictException);
  });

  it('no OTP template ⇒ refused (never the login template)', async () => {
    const t = setup({ settings: {} });
    await expect(send(t)).rejects.toThrow(/OTP message template is not set/);
    expect(t.msg91.sendOtp).not.toHaveBeenCalled();
  });

  it('MSG91 not configured ⇒ 503 + NOT_CONFIGURED message row', async () => {
    const t = setup({ configured: false });
    await expect(send(t)).rejects.toThrow(/SMS is not configured/);
    expect(t.prisma.scratchMessage.create.mock.calls[0][0].data).toMatchObject({ kind: 'OTP', status: 'NOT_CONFIGURED' });
  });

  it('per-phone cap (5/hour) and 30 s cooldown', async () => {
    const five = Array.from({ length: 5 }, (_, i) => new Date(now - (i + 1) * 60_000));
    await expect(send(setup({ recent: five }))).rejects.toThrow(/Too many OTPs/);
    const e = await send(setup({ recent: [new Date(Date.now() - 5_000)] })).catch((x) => x);
    expect(e).toBeInstanceOf(HttpException);
    expect((e as HttpException).getStatus()).toBe(429);
    expect((e as Error).message).toMatch(/Wait \d+ seconds/);
  });

  it('provider throw ⇒ 502 with the reason, FAILED message row, OTP expired', async () => {
    const t = setup();
    t.msg91.sendOtp.mockRejectedValueOnce(new Error('Failed to send OTP via SMS: DLT mismatch'));
    await expect(send(t)).rejects.toThrow(BadGatewayException);
    expect(t.prisma.scratchMessage.create.mock.calls[0][0].data).toMatchObject({ kind: 'OTP', status: 'FAILED', error: expect.stringContaining('DLT mismatch') });
    expect(t.prisma.otpCode.updateMany).toHaveBeenLastCalledWith({ where: { id: 'otp1' }, data: { expiresAt: expect.any(Date) } });
  });

  it('verify: OTP must be the caller’s own (userId-bound) and returns an otpRef', async () => {
    const t = setup();
    t.prisma.otpCode.findFirst.mockResolvedValueOnce(null);
    await expect(t.svc.verifyOtp(REP as never, 'c1', { outletCode: '123456', mobile: '9876543210', otp: '111111' })).rejects.toThrow(/not found or expired/);
    expect(t.prisma.otpCode.findFirst.mock.calls[0][0].where).toMatchObject({ userId: 'u-rep', referenceId: 'c1:123456', purpose: 'SCRATCH_OUTLET' });
  });

  it('rotateLink is Gifsy (assumed) only', async () => {
    const t = setup();
    await expect(t.svc.rotateLink(REP as never, 'c1', 'r1')).rejects.toThrow(ForbiddenException);
    await expect(t.svc.rotateLink({ ...REP, role: 'GIFSY_ADMIN', assumed: false } as never, 'c1', 'r1')).rejects.toThrow(ForbiddenException);
  });

  it('resend refuses MIS', async () => {
    const t = setup();
    await expect(t.svc.resend({ ...REP, role: 'MIS_USER' } as never, 'r1', {})).rejects.toThrow(ForbiddenException);
  });

  it('resend: a manager may send a new link for an outlet redeemed by a rep who was REMOVED since (team incl. removed reps)', async () => {
    const t = setup();
    const p = t.prisma as unknown as Record<string, unknown>;
    p.$transaction = jest.fn(async (fn: (tx: unknown) => unknown) => fn(p));
    p.$queryRaw = jest.fn().mockResolvedValue([{ id: 'r1' }]);
    (t.prisma.scratchRedemption.findFirst as jest.Mock).mockResolvedValue({
      id: 'r1', campaignId: 'c1', outletMobile: '9876543210', outletProgress: 'LINK_SENT', redeemedBySalesUserId: 'su-gone', ref: 'SC-PL25-000001', linkSendCount: 1,
    });
    (t.prisma.salesUser as Record<string, unknown>).findMany = jest.fn().mockResolvedValue([
      { id: 'su-rep', reportingToId: null, userId: 'u-rep', isActive: true, deletedAt: null },
      { id: 'su-gone', reportingToId: 'su-rep', userId: 'u-gone', isActive: false, deletedAt: new Date(now - 1000) },
    ]);
    // Reaching the write proves the permission check passed (the rest of the rotation is covered elsewhere).
    (t.prisma.scratchRedemption as Record<string, unknown>).update = jest.fn().mockRejectedValue(new Error('REACHED_WRITE'));
    await expect(t.svc.resend({ ...REP, role: 'SALES_SO' } as never, 'r1', {})).rejects.toThrow('REACHED_WRITE');
    // …and a rep outside the team is still refused.
    (t.prisma.scratchRedemption.findFirst as jest.Mock).mockResolvedValue({
      id: 'r1', campaignId: 'c1', outletMobile: '9876543210', outletProgress: 'LINK_SENT', redeemedBySalesUserId: 'su-elsewhere', ref: 'SC-PL25-000001', linkSendCount: 1,
    });
    await expect(t.svc.resend({ ...REP, role: 'SALES_SO' } as never, 'r1', {})).rejects.toThrow(ForbiddenException);
  });
});

describe('ScratchRedeemService — campaigns picker: human outlet-ID hint (walkthrough #2 F-c)', () => {
  it('the preset reads "5–10 digits"; an odd pattern shows the stored sample IDs — never the regex', async () => {
    const t = setup();
    const base = { id: 'c1', code: 'PL25', name: 'Pilot', startsAt: new Date(now - 86_400_000), endsAt: new Date(now + 86_400_000), redemptionOn: true, outletIdMinLen: null, outletIdMaxLen: null, clubs: [] };
    (t.prisma.scratchCampaign as Record<string, unknown>).findMany = jest.fn().mockResolvedValue([
      { ...base, outletIdPattern: '\\d{5,10}', settings: {} },
      { ...base, id: 'c2', outletIdPattern: '(AB|CD)\\d{4}', settings: { outletIdSamples: ['AB1234', 'CD9876'] } },
    ]);
    (t.prisma.scratchCard as Record<string, unknown>).groupBy = jest.fn().mockResolvedValue([]);
    const r = await t.svc.campaigns(REP as never);
    expect(r.campaigns.map((c) => c.outletIdHint)).toEqual(['5–10 digits', 'e.g. AB1234, CD9876']);
    expect(JSON.stringify(r)).not.toContain('matching');
  });
});

describe('ScratchRedeemService — security audit 2026-11-30', () => {
  const saved = process.env.FIXED_OTP;
  afterEach(() => {
    if (saved === undefined) delete process.env.FIXED_OTP;
    else process.env.FIXED_OTP = saved;
  });
  beforeEach(() => delete process.env.FIXED_OTP);

  it('self-dealing: an outlet mobile that is an ACTIVE staff phone is REFUSED at send-otp and quote — no number, no name', async () => {
    const t = setup({ staff: true });
    const e = await send(t).catch((x) => x);
    expect(e).toBeInstanceOf(UnprocessableEntityException);
    expect((e as Error).message).toMatch(/belongs to a staff member of this brand/);
    expect((e as Error).message).not.toMatch(/9876543210|u-staff/);
    expect(t.msg91.sendOtp).not.toHaveBeenCalled();
    expect(t.prisma.otpCode.create).not.toHaveBeenCalled();
    const where = t.prisma.user.findFirst.mock.calls[0][0].where;
    expect(where).toMatchObject({ clientId: 'pladis', status: 'ACTIVE', deletedAt: null });
    expect(where.phone.in).toEqual(expect.arrayContaining(['9876543210', '+919876543210']));
    expect(where.role.in).toEqual(expect.arrayContaining(['SALES_ISR', 'CLIENT_ADMIN', 'MIS_USER']));
    expect(where.role.in).not.toContain('WHOLESALER');

    const q = setup({ staff: true });
    await expect(q.svc.quote(REP as never, 'c1', { outletCode: '123456', mobile: '9876543210', cumulativeCases: '10' })).rejects.toThrow(/staff member/);
  });

  it(`rep cap: ${SCRATCH_MAX_OTPS_PER_REP_PER_DAY} outlet OTPs per IST day ⇒ 429 with a clear message, counted by rep since IST midnight`, async () => {
    const t = setup({ repToday: SCRATCH_MAX_OTPS_PER_REP_PER_DAY });
    const e = await send(t).catch((x) => x);
    expect(e).toBeInstanceOf(HttpException);
    expect((e as HttpException).getStatus()).toBe(429);
    expect((e as Error).message).toMatch(/60 outlet OTPs today/);
    expect(t.msg91.sendOtp).not.toHaveBeenCalled();
    const where = t.prisma.otpCode.count.mock.calls[0][0].where;
    expect(where).toMatchObject({ userId: 'u-rep', purpose: 'SCRATCH_OUTLET' });
    expect(where.createdAt.gte.getTime()).toBe(startOfIstDay(new Date()).getTime());
    // one under the cap still sends
    const ok = setup({ repToday: SCRATCH_MAX_OTPS_PER_REP_PER_DAY - 1 });
    await expect(send(ok)).resolves.toMatchObject({ sent: true });
  });

  it('caps run under advisory locks on the rep and the phone (parallel taps cannot slip past)', async () => {
    const t = setup();
    await send(t);
    expect(t.prisma.$transaction).toHaveBeenCalled();
    const keys = t.prisma.$executeRaw.mock.calls.map((c: unknown[]) => c[1]);
    expect(keys).toEqual(['scratch:otp-phone:9876543210', 'scratch:otp-rep:u-rep']);
  });

  it('FIXED_OTP active: MSG91 is NOT called, the answer says so loudly, and the caps STILL apply', async () => {
    process.env.FIXED_OTP = '123456';
    const t = setup({ configured: false });
    const r = await send(t);
    expect(r).toMatchObject({ sent: false, testMode: true, message: expect.stringMatching(/no SMS was sent/) });
    expect(t.msg91.sendOtp).not.toHaveBeenCalled();
    expect(t.prisma.scratchMessage.create.mock.calls[0][0].data).toMatchObject({ kind: 'OTP', status: 'NOT_CONFIGURED', error: expect.stringMatching(/fixed test OTP/) });
    const five = Array.from({ length: 5 }, (_, i) => new Date(now - (i + 1) * 60_000));
    await expect(send(setup({ recent: five }))).rejects.toThrow(/Too many OTPs/);
    await expect(send(setup({ repToday: 60 }))).rejects.toThrow(/60 outlet OTPs today/);
  });

  const redeemDto = (over: Record<string, unknown> = {}) => ({
    idempotencyKey: 'key-12345678',
    outletCode: '123456',
    mobile: '9876543210',
    otpRef: 'otp1',
    cumulativeCases: '14.5',
    ...over,
  });

  it('outlet name: a link / long digit run / odd symbol is refused with a clear 422 before anything is read', async () => {
    for (const [name, msg] of [
      ['Visit www.win.com', /web address/],
      ['Call 9876543210', /6 or more digits/],
      ['Shop <b>', /only letters, numbers/],
      ['x'.repeat(61), /60 characters/],
    ] as const) {
      const t = setup();
      const e = await t.svc.redeem(REP as never, 'c1', redeemDto({ outletName: name }) as never).catch((x) => x);
      expect(e).toBeInstanceOf(UnprocessableEntityException);
      expect((e as Error).message).toMatch(msg);
      expect(t.prisma.scratchRedemption.findFirst).not.toHaveBeenCalled();
    }
  });

  const prior = (over: Record<string, unknown> = {}) => ({
    id: 'r1',
    ref: 'SC-PL25-000007',
    createdAt: new Date(),
    cardCount: 2,
    casesBefore: '0',
    casesAfter: '14.5',
    outletMobile: '9876543210',
    outletProgress: 'LINK_SENT',
    linkIssuedAt: new Date(),
    linkSendCount: 1,
    redeemedBySalesUserId: 'su-rep',
    otpCodeId: 'otp1',
    outlet: { outletCode: '123456', outletCodeKey: '123456', name: null, inList: false },
    club: { id: 'k1', name: 'Silver' },
    messages: [],
    ...over,
  });

  it('idempotency: the SAME request replays the first result', async () => {
    const t = setup();
    t.prisma.scratchRedemption.findFirst.mockResolvedValueOnce(prior());
    await expect(t.svc.redeem(REP as never, 'c1', redeemDto() as never)).resolves.toMatchObject({ replayed: true, redemption: { id: 'r1' } });
  });

  it('the redemption view shows the REAL delivery status from the receipts (§10A): read / not delivered / waiting', async () => {
    const t = setup();
    const at = new Date();
    const m = (id: string, channel: string, receiptId: string | null) => ({
      id, kind: 'LINK', channel, status: 'SENT', error: null, createdAt: at, sentAt: at, attemptedAt: at, receiptId,
    });
    t.prisma.scratchRedemption.findFirst.mockResolvedValueOnce(prior({ clientId: 'pladis', messages: [m('m1', 'WHATSAPP', 'rw'), m('m2', 'SMS', 'rs')] }));
    t.prisma.messageDeliveryReceipt = {
      findMany: jest.fn().mockResolvedValue([
        { id: 'rw', status: 'READ', failureReason: null },
        { id: 'rs', status: 'FAILED', failureReason: 'Invalid number' },
      ]),
    };
    const r = await t.svc.redeem(REP as never, 'c1', redeemDto() as never);
    expect(t.prisma.messageDeliveryReceipt.findMany).toHaveBeenCalledTimes(1);
    expect(t.prisma.messageDeliveryReceipt.findMany.mock.calls[0][0].where).toEqual({ clientId: 'pladis', id: { in: ['rw', 'rs'] } });
    expect(r.redemption.delivery).toEqual([
      expect.objectContaining({ channel: 'WHATSAPP', status: 'READ', deliveryFailed: false }),
      expect.objectContaining({ channel: 'SMS', status: 'FAILED', error: 'Not delivered: Invalid number', deliveryFailed: true }),
    ]);
    // Accepted by MSG91 on one channel, not delivered on the other ⇒ not "all sent"; the failure is named.
    expect(r).toMatchObject({ allSent: false, anySent: true, failures: [{ channel: 'SMS', status: 'FAILED', error: 'Not delivered: Invalid number' }] });
    expect(JSON.stringify(r.redemption)).not.toContain('clientId');
  });

  it('§10A: the FAILED receipt is persisted onto the scratch row (survives retention); a 24 h-old pending receipt reads NO_REPORT', async () => {
    const t = setup();
    const at = new Date();
    const old = new Date(Date.now() - 25 * 3_600_000);
    t.prisma.scratchRedemption.findFirst.mockResolvedValueOnce(
      prior({
        clientId: 'pladis',
        messages: [
          { id: 'm1', kind: 'LINK', channel: 'WHATSAPP', status: 'SENT', error: null, createdAt: old, sentAt: old, attemptedAt: old, receiptId: 'rw' },
          { id: 'm2', kind: 'LINK', channel: 'SMS', status: 'SENT', error: null, createdAt: at, sentAt: at, attemptedAt: at, receiptId: 'rs' },
        ],
      }),
    );
    t.prisma.messageDeliveryReceipt = {
      findMany: jest.fn().mockResolvedValue([
        { id: 'rw', status: 'SENT', failureReason: null },
        { id: 'rs', status: 'FAILED', failureReason: 'Invalid number' },
      ]),
    };
    (t.prisma.scratchMessage as Record<string, unknown>).updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const r = await t.svc.redeem(REP as never, 'c1', redeemDto() as never);
    expect((t.prisma.scratchMessage as unknown as { updateMany: jest.Mock }).updateMany).toHaveBeenCalledWith({
      where: { clientId: 'pladis', id: { in: ['m2'] }, status: 'SENT' },
      data: { status: 'FAILED', error: 'Not delivered: Invalid number' },
    });
    expect(r.redemption.delivery[0]).toMatchObject({ channel: 'WHATSAPP', status: 'NO_REPORT' });
  });

  it('idempotency: a reused key for a DIFFERENT outlet / mobile / cases / OTP ⇒ loud 409, never a silent replay', async () => {
    for (const [over, word] of [
      [{ outletCode: '654321' }, /different outlet/],
      [{ mobile: '9000000001' }, /different mobile/],
      [{ cumulativeCases: '20' }, /different cases/],
      [{ otpRef: 'otp2' }, /different OTP/],
    ] as const) {
      const t = setup();
      t.prisma.scratchRedemption.findFirst.mockResolvedValueOnce(prior());
      const e = await t.svc.redeem(REP as never, 'c1', redeemDto(over) as never).catch((x) => x);
      expect(e).toBeInstanceOf(ConflictException);
      expect((e as Error).message).toMatch(word);
      expect((e as Error).message).toMatch(/SC-PL25-000007/);
    }
  });
});
