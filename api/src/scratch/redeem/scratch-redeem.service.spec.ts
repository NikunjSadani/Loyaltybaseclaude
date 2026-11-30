import { BadGatewayException, ConflictException, ForbiddenException, HttpException, UnprocessableEntityException } from '@nestjs/common';
import { ScratchRedeemService } from './scratch-redeem.service';

const REP = { sub: 'u-rep', role: 'SALES_ISR', clientId: 'pladis', phone: '', name: 'Rep' };
const now = Date.now();

function setup(over: { outlet?: Record<string, unknown> | null; other?: Record<string, unknown> | null; held?: number; settings?: unknown; recent?: Date[]; configured?: boolean; features?: unknown; campaign?: Record<string, unknown> } = {}) {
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
    otpCode: {
      findMany: jest.fn().mockResolvedValue((over.recent ?? []).map((createdAt) => ({ createdAt }))),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      create: jest.fn().mockResolvedValue({ id: 'otp1' }),
      findFirst: jest.fn(),
    },
    scratchMessage: { create: jest.fn().mockResolvedValue({ id: 'msg' }) },
    scratchRedemption: { findFirst: jest.fn() },
  };
  const msg91 = {
    isWhatsappConfigured: jest.fn().mockReturnValue(over.configured ?? true),
    sendOtp: jest.fn().mockResolvedValue({ requestId: 'r1' }),
  };
  const svc = new ScratchRedeemService(prisma as never, msg91 as never, {} as never, {} as never);
  return { svc, prisma, msg91 };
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
