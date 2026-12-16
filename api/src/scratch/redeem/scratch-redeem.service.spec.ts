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
    linkTokenHash: 'h-cur',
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

  it('owner 2026-12-07: the SALES redeem reply carries NO delivery status — only the channels the link went to', async () => {
    const t = setup();
    const at = new Date();
    const m = (id: string, channel: string, receiptId: string | null) => ({
      id, kind: 'LINK', bodyVarsRef: { linkTokenHash: 'h-cur' }, channel, status: 'FAILED', error: 'DLT refused', createdAt: at, sentAt: at, attemptedAt: at, receiptId,
    });
    t.prisma.scratchRedemption.findFirst.mockResolvedValueOnce(prior({ clientId: 'pladis', messages: [m('m1', 'WHATSAPP', 'rw'), m('m2', 'SMS', 'rs')] }));
    t.prisma.messageDeliveryReceipt = { findMany: jest.fn().mockResolvedValue([]) };
    const r = await t.svc.redeem(REP as never, 'c1', redeemDto() as never);
    expect(r).toMatchObject({ replayed: true, deliveryHidden: true, channels: ['WHATSAPP', 'SMS'], redemption: { id: 'r1', delivery: null } });
    expect(r).not.toHaveProperty('messages');
    expect(r).not.toHaveProperty('failures');
    expect(r).not.toHaveProperty('allSent');
    expect(JSON.stringify(r)).not.toMatch(/DLT refused|FAILED|clientId|h-cur/);
    expect(t.prisma.messageDeliveryReceipt.findMany).not.toHaveBeenCalled(); // no receipt read for a rep
  });

  it('My redemptions (the rep’s own list): outlet progress only — delivery is null, no receipt read', async () => {
    const t = setup();
    t.prisma.scratchRedemption.findMany = jest.fn().mockResolvedValue([
      prior({ clientId: 'pladis', messages: [{ id: 'm1', kind: 'LINK', bodyVarsRef: { linkTokenHash: 'h-cur' }, channel: 'SMS', status: 'FAILED', error: 'DLT refused', createdAt: new Date(), sentAt: null, attemptedAt: null, receiptId: 'rs' }] }),
    ]);
    t.prisma.messageDeliveryReceipt = { findMany: jest.fn() };
    const out = await t.svc.mine(REP as never, 'c1', {} as never);
    expect(out.items[0]).toMatchObject({ id: 'r1', outletProgress: 'LINK_SENT', delivery: null });
    expect(JSON.stringify(out)).not.toMatch(/DLT refused|FAILED/);
    expect(t.prisma.messageDeliveryReceipt.findMany).not.toHaveBeenCalled();
  });

  describe('resend reply by role (owner 2026-12-07)', () => {
    const at = new Date();
    const resendSetup = (rowMessages: unknown[]) => {
      const t = setup();
      jest.spyOn(t.svc as any, 'rotate').mockResolvedValue({ redemptionId: 'r1', clientId: 'pladis', token: 'tok', messageIds: ['m3'] });
      jest.spyOn(t.svc as any, 'sendLinks').mockResolvedValue([{ id: 'm3', kind: 'LINK_RESEND', channel: 'SMS', status: 'SENT', error: null }]);
      t.prisma.clientDomain = { findMany: jest.fn().mockResolvedValue([]) };
      t.prisma.messageDeliveryReceipt = { findMany: jest.fn().mockResolvedValue([]) };
      t.prisma.scratchRedemption.findFirst.mockResolvedValue(prior({ clientId: 'pladis', messages: rowMessages }));
      return t;
    };
    const fresh = { id: 'm3', kind: 'LINK_RESEND', bodyVarsRef: { linkTokenHash: 'h-cur' }, channel: 'SMS', status: 'SENT', error: null, createdAt: at, sentAt: at, attemptedAt: at, receiptId: null };
    const old = { id: 'm1', kind: 'LINK', bodyVarsRef: { linkTokenHash: 'h-old' }, channel: 'WHATSAPP', status: 'SENT', error: null, createdAt: new Date(at.getTime() - 600_000), sentAt: null, attemptedAt: null, receiptId: null };

    it.each(['SALES_ISR', 'SALES_SO', 'SALES_ASM', 'SALES_STATE_HEAD', 'SALES_HO'])('%s: only the channels — no delivery, no per-channel outcome', async (role) => {
      const t = resendSetup([fresh, old]);
      const r = await t.svc.resend({ ...REP, role } as never, 'r1', { channels: ['SMS'] });
      expect(r).toEqual({ redemption: expect.objectContaining({ id: 'r1', delivery: null }), channels: ['SMS'], deliveryHidden: true });
      expect(JSON.stringify(r)).not.toMatch(/"status"|"SENT"|SENT_UNTRACKED|h-cur|h-old/);
    });

    it('HO: the real per-channel outcome; the view counts only messages of the CURRENT link (old WhatsApp left out)', async () => {
      const t = resendSetup([fresh, old]);
      const r = await t.svc.resend({ ...REP, role: 'CLIENT_ADMIN' } as never, 'r1', { channels: ['SMS'] });
      expect(r).toMatchObject({ channels: ['SMS'], deliveryHidden: false, allSent: true, anySent: true, failures: [] });
      expect(r.redemption.delivery).toEqual([expect.objectContaining({ channel: 'SMS', status: 'SENT_UNTRACKED' })]);
      expect(JSON.stringify(r)).not.toMatch(/h-cur|h-old|linkTokenHash/);
    });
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

// ── "Hide the tier from reps and outlets" (owner 2026-12-07, tenant-scoped) ──
describe('ScratchRedeemService — hide the tier (SALES_ISR + scratchHideTier ON)', () => {
  const ON = { scratchCards: true, scratchHideTier: true };
  const OFF = { scratchCards: true };
  const clubs = [
    { id: 'k-classic', name: 'Classic', sortOrder: 1, minCases: '10', capPerOutlet: 2, bands: [{ minCases: '10', cards: 2 }] },
    { id: 'k-elite', name: 'Elite', sortOrder: 2, minCases: '50', capPerOutlet: 5, bands: [{ minCases: '50', cards: 5 }] },
  ];
  const withClubs = (features: unknown, held = 4) => {
    const t = setup({ features, held });
    t.prisma.scratchClub = { findMany: jest.fn().mockResolvedValue(clubs) };
    t.prisma.scratchRedemption.groupBy = jest.fn().mockResolvedValue([]);
    return t;
  };
  const campaignsOf = (features: unknown) => {
    const t = setup({ features });
    const base = { id: 'c1', code: 'PL25', name: 'Pilot', startsAt: new Date(now - 86_400_000), endsAt: new Date(now + 86_400_000), redemptionOn: true, outletIdPattern: null, outletIdMinLen: null, outletIdMaxLen: null, settings: {} };
    t.prisma.scratchCampaign.findMany = jest.fn().mockResolvedValue([{ ...base, clubs: clubs.map(({ bands, ...k }) => k) }]);
    t.prisma.scratchCard.groupBy = jest.fn().mockResolvedValue([
      { clubId: 'k-classic', _count: { _all: 3 } },
      { clubId: 'k-elite', _count: { _all: 2 } },
    ]);
    return t;
  };

  it('campaigns: ISR + ON ⇒ no clubs at all, ONE "cards in hand" total; SO (ON) and ISR (OFF) unchanged', async () => {
    const isrOn = await campaignsOf(ON).svc.campaigns(REP as never);
    expect(isrOn.campaigns[0]).toMatchObject({ tierHidden: true, clubs: [], cardsInHand: 5 });
    expect(JSON.stringify(isrOn)).not.toMatch(/Classic|Elite|k-classic|k-elite/);

    const soOn = await campaignsOf(ON).svc.campaigns({ ...REP, role: 'SALES_SO' } as never);
    expect(soOn.campaigns[0]).toMatchObject({ tierHidden: false, cardsInHand: 5 });
    expect(soOn.campaigns[0].clubs.map((k) => [k.name, k.held])).toEqual([['Classic', 3], ['Elite', 2]]);

    const isrOff = await campaignsOf(OFF).svc.campaigns(REP as never);
    expect(isrOff.campaigns[0].tierHidden).toBe(false);
    expect(isrOff.campaigns[0].clubs).toHaveLength(2);
  });

  it('quote: ISR + ON ⇒ the club is left out (name, id, cap) and refusals never name it; OFF ⇒ as today', async () => {
    const ok = await withClubs(ON).svc.quote(REP as never, 'c1', { outletCode: '123456', mobile: '9876543210', cumulativeCases: '12' });
    expect(ok).toMatchObject({ ok: true, club: null, cardCount: 2, cardsInHand: 4 });
    // nothing per club (audit 2026-12-08): no per-club entitlement / holding / per-mobile count
    for (const k of ['entitlement', 'youHold', 'mobileIssued', 'alreadyIssued']) expect(ok).not.toHaveProperty(k);
    expect(JSON.stringify(ok)).not.toMatch(/Classic|Elite|k-classic/);

    const short = await withClubs(ON, 1).svc.quote(REP as never, 'c1', { outletCode: '123456', mobile: '9876543210', cumulativeCases: '12' });
    expect(short).toMatchObject({ ok: false, code: 'NOT_ENOUGH_CARDS', club: null });
    expect(short.message).toBe("You don't have the right cards for this outlet's cases — ask your manager to allocate more.");

    const below = await withClubs(ON).svc.quote(REP as never, 'c1', { outletCode: '123456', mobile: '9876543210', cumulativeCases: '5' });
    expect(below).toMatchObject({ ok: false, code: 'TOO_FEW_CASES', club: null }); // neutral code — never "CLUB"
    expect(below.message).not.toMatch(/Classic|Elite|club/i);

    const off = await withClubs(OFF, 1).svc.quote(REP as never, 'c1', { outletCode: '123456', mobile: '9876543210', cumulativeCases: '12' });
    expect(off.club).toMatchObject({ name: 'Classic' });
    expect(off.message).toMatch(/Classic/);
    const so = await withClubs(ON, 1).svc.quote({ ...REP, role: 'SALES_SO' } as never, 'c1', { outletCode: '123456', mobile: '9876543210', cumulativeCases: '12' });
    expect(so.club).toMatchObject({ name: 'Classic' });
  });

  it('My redemptions: ISR + ON ⇒ club null on every row; SO sees it', async () => {
    const rowOf = (over: Record<string, unknown> = {}) => ({
      id: 'r1', clientId: 'pladis', ref: 'SC-PL25-000001', createdAt: new Date(), cardCount: 2, casesBefore: '0', casesAfter: '12', outletMobile: '9876543210',
      outletProgress: 'LINK_SENT', linkIssuedAt: new Date(), linkSendCount: 1, linkTokenHash: 'h', redeemedBySalesUserId: 'su-rep', otpCodeId: 'o',
      outlet: { outletCode: '123456', outletCodeKey: '123456', name: null, inList: true }, club: { id: 'k-elite', name: 'Elite' }, messages: [], ...over,
    });
    const isr = setup({ features: ON });
    isr.prisma.scratchRedemption.findMany = jest.fn().mockResolvedValue([rowOf()]);
    const a = await isr.svc.mine(REP as never, 'c1', {} as never);
    expect(a.items[0].club).toBeNull();
    expect(JSON.stringify(a)).not.toContain('Elite');
    const so = setup({ features: ON });
    so.prisma.scratchRedemption.findMany = jest.fn().mockResolvedValue([rowOf()]);
    const b = await so.svc.mine({ ...REP, role: 'SALES_SO' } as never, 'c1', {} as never);
    expect(b.items[0].club).toEqual({ id: 'k-elite', name: 'Elite' });
  });
});

describe('ScratchRedeemService — "Outlet beats + ISR mapping" switch (owner 2026-12-07 / 12-08, Pladis)', () => {
  const ON = { scratchCards: true, scratchOutletMapping: true };
  // HO ← SO(su-rep when the caller is an SO) ; su-rep ← su-isr1 ; su-other ← su-isr3
  const edges = [
    { id: 'su-ho', reportingToId: null, userId: 'u-ho', isActive: true, deletedAt: null },
    { id: 'su-rep', reportingToId: 'su-ho', userId: 'u-rep', isActive: true, deletedAt: null },
    { id: 'su-isr1', reportingToId: 'su-rep', userId: 'u-i1', isActive: true, deletedAt: null },
    { id: 'su-other', reportingToId: 'su-ho', userId: 'u-o', isActive: true, deletedAt: null },
    { id: 'su-isr3', reportingToId: 'su-other', userId: 'u-i3', isActive: true, deletedAt: null },
  ];
  const on = (over: Parameters<typeof setup>[0] = {}) => {
    const t = setup({ features: ON, ...over });
    t.prisma.salesUser.findMany = jest.fn().mockResolvedValue(edges);
    // No same-name + beat outlet in the list (the key query); nothing to fill lazily.
    t.prisma.scratchOutlet.findMany = jest.fn().mockResolvedValue([]);
    t.prisma.$queryRaw = jest.fn().mockResolvedValue([]);
    return t;
  };
  const SO = { ...REP, role: 'SALES_SO' };
  const NEW = { newOutletName: 'Ravi Kirana', newOutletBeat: 'Andheri  Mon' };

  it('switch OFF: outletId / new-outlet fields are ignored — the typed outlet ID is required as today', async () => {
    const t = setup();
    await expect(t.svc.sendOtp(REP as never, 'c1', { outletId: 'o1', mobile: '9876543210' } as never)).rejects.toThrow('Enter the outlet ID.');
    await expect(t.svc.sendOtp(REP as never, 'c1', { ...NEW, mobile: '9876543210' } as never)).rejects.toThrow('Enter the outlet ID.');
    expect(t.prisma.salesUser.findMany).toBeUndefined();
  });

  it('switch OFF: a mapped outlet is redeemable by anyone (no hierarchy read)', async () => {
    const t = setup({ outlet: { outletCode: '123456', uploadMobile: null, boundMobile: null, mappedSalesUserId: 'su-isr3' } });
    await expect(send(t)).resolves.toMatchObject({ sent: true });
  });

  it('ON: an outlet mapped to an ISR OUTSIDE the caller’s downline is refused at send-otp and quote with the plain message', async () => {
    const msg = 'This outlet is mapped to another ISR — only they or their managers can give it cards.';
    const t = on({ outlet: { outletCode: '123456', uploadMobile: null, boundMobile: null, mappedSalesUserId: 'su-isr3' } });
    const e = await t.svc.sendOtp(SO as never, 'c1', { outletCode: '123456', mobile: '9876543210' }).catch((x) => x);
    expect(e).toBeInstanceOf(ForbiddenException);
    expect((e as Error).message).toBe(msg);
    expect(t.msg91.sendOtp).not.toHaveBeenCalled();
    const q = on({ outlet: { outletCode: '123456', uploadMobile: null, boundMobile: null, mappedSalesUserId: 'su-isr3' } });
    await expect(q.svc.quote(SO as never, 'c1', { outletCode: '123456', mobile: '9876543210', cumulativeCases: '10' })).rejects.toThrow(msg);
  });

  it('ON: the mapped ISR’s manager (and the ISR itself) may redeem; unmapped outlets: anyone', async () => {
    await expect(send(on({ outlet: { outletCode: '123456', uploadMobile: null, boundMobile: null, mappedSalesUserId: 'su-isr1' } }))).resolves.toMatchObject({ sent: true });
    await expect(send(on({ outlet: { outletCode: '123456', uploadMobile: null, boundMobile: null, mappedSalesUserId: 'su-rep' } }))).resolves.toMatchObject({ sent: true });
    await expect(send(on({ outlet: { outletCode: '123456', uploadMobile: null, boundMobile: null, mappedSalesUserId: null } }))).resolves.toMatchObject({ sent: true });
  });

  it('ON: a dropdown pick (outletId) keys the OTP on the outlet’s own stored key — a no-ID outlet included', async () => {
    const t = on();
    // 1st findFirst = the pick by id (tenant + campaign scoped); later = the outlet by key / other-outlet checks.
    t.prisma.scratchOutlet.findFirst = jest
      .fn()
      .mockResolvedValueOnce({ outletCode: '', outletCodeKey: '~NO-ID~abc' })
      .mockResolvedValueOnce({ id: 'o2', outletCode: '', outletCodeKey: '~NO-ID~abc', uploadMobile: null, boundMobile: null, mappedSalesUserId: null })
      .mockResolvedValue(null);
    await expect(t.svc.sendOtp(REP as never, 'c1', { outletId: 'o2', mobile: '9876543210' } as never)).resolves.toMatchObject({ sent: true });
    expect(t.prisma.scratchOutlet.findFirst.mock.calls[0][0].where).toEqual({ clientId: 'pladis', campaignId: 'c1', id: 'o2' });
    expect(t.prisma.otpCode.create.mock.calls[0][0].data.referenceId).toBe('c1:~NO-ID~abc');
    const gone = on();
    gone.prisma.scratchOutlet.findFirst = jest.fn().mockResolvedValue(null);
    await expect(gone.svc.sendOtp(REP as never, 'c1', { outletId: 'nope', mobile: '9876543210' } as never)).rejects.toThrow(/Outlet not found/);
  });

  it('ON: a NEW outlet (name + beat, no ID) skips the outlet-ID format check, keys the OTP on a stable pending key, and needs both fields', async () => {
    const t = on();
    await expect(t.svc.sendOtp(REP as never, 'c1', { ...NEW, mobile: '9876543210' } as never)).resolves.toMatchObject({ sent: true });
    const ref = t.prisma.otpCode.create.mock.calls[0][0].data.referenceId as string;
    expect(ref).toMatch(/^c1:~NEW~[0-9a-f]{40}$/);
    const again = on();
    await again.svc.sendOtp(REP as never, 'c1', { newOutletName: ' ravi  kirana', newOutletBeat: 'ANDHERI MON', mobile: '9876543210' } as never);
    expect(again.prisma.otpCode.create.mock.calls[0][0].data.referenceId).toBe(ref); // same outlet, any spacing / case
    await expect(on().svc.sendOtp(REP as never, 'c1', { newOutletName: 'Ravi Kirana', mobile: '9876543210' } as never)).rejects.toThrow('Enter the beat name.');
    await expect(on().svc.sendOtp(REP as never, 'c1', { newOutletBeat: 'Mon', mobile: '9876543210' } as never)).rejects.toThrow('Enter the outlet name.');
  });

  it('ON: a mobile already linked to a no-ID outlet names it by its name, never by its internal key', async () => {
    const t = on({ outlet: null, other: { outletCode: '', boundMobile: '9876543210', name: 'Ravi Kirana' } });
    await expect(t.svc.sendOtp(REP as never, 'c1', { ...NEW, mobile: '9876543210' } as never)).rejects.toThrow(
      'This mobile is already linked to outlet — (new, no ID yet) Ravi Kirana for this campaign — one mobile per outlet.',
    );
  });

  it('"Outlet name is free text" (owner 2026-12-16): OFF by default ⇒ the strict rule; ON for THIS client ⇒ any characters, cleaned, ≤ 100', async () => {
    const FREE_NAME = 'Sharma (Main) #2 @Gate+1';
    const mobile = '9876543210';
    const FREE_ON = { ...ON, scratchFreeOutletName: true };
    // OFF (absent from the client's features): refused exactly as before, on the name box.
    const off = await on().svc.sendOtp(REP as never, 'c1', { newOutletName: FREE_NAME, newOutletBeat: 'Mon', mobile } as never).catch((x) => x);
    expect(off).toBeInstanceOf(UnprocessableEntityException);
    expect((off.getResponse() as { details: { field: string } }).details.field).toBe('newOutletName');
    // A non-boolean value is still OFF.
    await expect(on({ features: { ...ON, scratchFreeOutletName: 'true' } }).svc.sendOtp(REP as never, 'c1', { newOutletName: FREE_NAME, newOutletBeat: 'Mon', mobile } as never)).rejects.toBeInstanceOf(UnprocessableEntityException);
    // ON: accepted; line breaks / invisible characters cleaned; read from the caller's own client.
    const t = on({ features: FREE_ON });
    await expect(t.svc.sendOtp(REP as never, 'c1', { newOutletName: '  Sharma (Main)\n#2\u200B @Gate+1 ', newOutletBeat: 'Mon', mobile } as never)).resolves.toMatchObject({ sent: true });
    expect(t.prisma.client.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'pladis' } }));
    const ref = t.prisma.otpCode.create.mock.calls[0][0].data.referenceId;
    const again = on({ features: FREE_ON });
    await again.svc.sendOtp(REP as never, 'c1', { newOutletName: FREE_NAME, newOutletBeat: 'Mon', mobile } as never);
    expect(again.prisma.otpCode.create.mock.calls[0][0].data.referenceId).toBe(ref); // same outlet key after cleaning
    for (const name of ['Shop 9876543210', 'bestdeals.in', 'शर्मा किराना 😀']) {
      await expect(on({ features: FREE_ON }).svc.sendOtp(REP as never, 'c1', { newOutletName: name, newOutletBeat: 'Mon', mobile } as never)).resolves.toMatchObject({ sent: true });
    }
    const long = await on({ features: FREE_ON }).svc.sendOtp(REP as never, 'c1', { newOutletName: 'x'.repeat(101), newOutletBeat: 'Mon', mobile } as never).catch((x) => x);
    expect(long).toBeInstanceOf(UnprocessableEntityException);
    expect((long as Error).message).toBe('The outlet name is longer than 100 characters — shorten it.');
  });

  describe('submit: the new outlet is created with no ID, mapped only when an ISR creates it (owner 2026-12-08)', () => {
    const fullRedeem = (user: typeof REP, features: unknown = ON) => {
      const t = setup({ features });
      const p = t.prisma;
      p.salesUser.findMany = jest.fn().mockResolvedValue(edges);
      p.scratchOutlet.findFirst = jest.fn().mockResolvedValue(null);
      p.scratchOutlet.create = jest.fn(async ({ data }: any) => ({ id: 'o-new', cumulativeCases: '0', cardsIssued: 0, clubId: null, uploadMobile: null, boundMobile: null, nameSource: data.nameSource, ...data }));
      p.scratchOutlet.update = jest.fn().mockResolvedValue({});
      p.$queryRaw = jest.fn(async (strings: TemplateStringsArray) => {
        const q = strings.join('');
        if (q.includes('"nameKey" IS NULL')) return []; // name-key fill: nothing to fill
        return q.includes('scratch_cards') ? [{ id: 'card1' }] : [{ id: 'c1' }];
      });
      p.scratchOutlet.findMany = jest.fn().mockResolvedValue([]); // no same-name + beat outlet; nothing to fill
      p.scratchRedemption.findUnique = jest.fn().mockResolvedValue(null);
      p.scratchRedemption.count = jest.fn().mockResolvedValue(0);
      p.scratchRedemption.create = jest.fn().mockResolvedValue({ id: 'r-new', ref: 'SC-PL25-000001' });
      p.scratchRedemption.groupBy = jest.fn().mockResolvedValue([]);
      p.scratchRedemption.findFirst = jest.fn().mockResolvedValueOnce(null).mockResolvedValue({
        id: 'r-new', clientId: 'pladis', ref: 'SC-PL25-000001', createdAt: new Date(), cardCount: 1, casesBefore: '0', casesAfter: '12', outletMobile: '9876543210',
        outletProgress: 'LINK_SENT', linkIssuedAt: new Date(), linkSendCount: 1, linkTokenHash: 'h', redeemedBySalesUserId: 'su-rep', otpCodeId: 'otp1',
        outlet: { id: 'o-new', outletCode: '', outletCodeKey: '~NO-ID~x', name: 'Ravi Kirana', inList: false, beatName: 'Andheri Mon' }, club: { id: 'k1', name: 'Silver' }, messages: [],
      });
      p.scratchClub = { findMany: jest.fn().mockResolvedValue([{ id: 'k1', name: 'Silver', sortOrder: 1, minCases: '10', capPerOutlet: 3, bands: [{ minCases: '10', cards: 1 }] }]) };
      p.scratchCard.updateMany = jest.fn().mockResolvedValue({ count: 1 });
      p.otpCode.findFirst = jest.fn().mockResolvedValue({ id: 'otp1' });
      p.auditLog = { create: jest.fn().mockResolvedValue({}) };
      p.clientDomain = { findMany: jest.fn().mockResolvedValue([]) };
      const draw = { resolveZoneKey: jest.fn().mockResolvedValue('Z'), assignValuesToCards: jest.fn().mockResolvedValue({ zoneKey: 'Z', totalPaise: 1000n, forcedOffRatio: 0 }) };
      const messenger = { sendLinkMessages: jest.fn().mockResolvedValue([]) };
      const svc = new ScratchRedeemService(p as never, t.msg91 as never, draw as never, messenger as never);
      return { svc, p };
    };
    const dto = { idempotencyKey: 'key-12345678', mobile: '9876543210', otpRef: 'otp1', cumulativeCases: '12', ...NEW };

    it('ISR creator ⇒ mapped to that ISR; ID blank + synthetic key; beat stored; view says no ID yet', async () => {
      const { svc, p } = fullRedeem(REP);
      const r = await svc.redeem(REP as never, 'c1', dto as never);
      const data = p.scratchOutlet.create.mock.calls[0][0].data;
      expect(data).toMatchObject({ outletCode: '', name: 'Ravi Kirana', nameSource: 'REP', beatName: 'Andheri Mon', mappedSalesUserId: 'su-rep', inList: false });
      expect(data.outletCodeKey).toMatch(/^~NO-ID~[0-9a-f]{36}$/);
      expect(r.redemption).toMatchObject({ outletCode: '', noIdYet: true, outletName: 'Ravi Kirana' });
      expect(p.auditLog.create.mock.calls[0][0].data.newValues).toMatchObject({ outletId: 'o-new', newOutletNoId: true });
    });

    it('a manager (SO) creator ⇒ left UNMAPPED', async () => {
      const { svc, p } = fullRedeem(SO);
      await svc.redeem(SO as never, 'c1', dto as never);
      expect(p.scratchOutlet.create.mock.calls[0][0].data).toMatchObject({ outletCode: '', mappedSalesUserId: null });
    });

    it('free outlet name ON (owner 2026-12-16): the new outlet is saved with the cleaned free name and its canonical key', async () => {
      const { svc, p } = fullRedeem(REP, { ...ON, scratchFreeOutletName: true });
      await svc.redeem(REP as never, 'c1', { ...dto, newOutletName: 'Sharma (Main)\t#2 @Gate+1 😀' } as never);
      expect(p.scratchOutlet.create.mock.calls[0][0].data).toMatchObject({ name: 'Sharma (Main) #2 @Gate+1 😀', nameKey: 'sharma main 2 gate 1', nameSource: 'REP' });
    });

    it('free outlet name ON, mapping OFF: the typed optional name may hold any characters', async () => {
      const { svc, p } = fullRedeem(REP, { scratchCards: true, scratchFreeOutletName: true });
      await svc.redeem(REP as never, 'c1', { ...dto, newOutletName: undefined, newOutletBeat: undefined, outletCode: '123456', outletName: 'Shop 9876543210 (bestdeals.in)' } as never);
      expect(p.scratchOutlet.create.mock.calls[0][0].data).toMatchObject({ outletCode: '123456', name: 'Shop 9876543210 (bestdeals.in)' });
    });

    it('switch OFF: a typed new outlet is created exactly as before (code + key, no beat / mapping fields)', async () => {
      const { svc, p } = fullRedeem(REP, { scratchCards: true });
      await svc.redeem(REP as never, 'c1', { ...dto, newOutletName: undefined, newOutletBeat: undefined, outletCode: '123456', outletName: 'Sharma' } as never);
      const data = p.scratchOutlet.create.mock.calls[0][0].data;
      expect(data).toMatchObject({ outletCode: '123456', outletCodeKey: '123456', name: 'Sharma' });
      expect(data).not.toHaveProperty('beatName');
      expect(data).not.toHaveProperty('mappedSalesUserId');
    });
  });
});

describe('ScratchRedeemService — mapping switch, audit fixes 2026-12-08', () => {
  const ON = { scratchCards: true, scratchOutletMapping: true };
  const edges = [
    { id: 'su-ho', reportingToId: null, userId: 'u-ho', isActive: true, deletedAt: null },
    { id: 'su-rep', reportingToId: 'su-ho', userId: 'u-rep', isActive: true, deletedAt: null },
    { id: 'su-other', reportingToId: 'su-ho', userId: 'u-o', isActive: true, deletedAt: null },
    { id: 'su-isr3', reportingToId: 'su-other', userId: 'u-i3', isActive: true, deletedAt: null },
    { id: 'su-orphan', reportingToId: 'su-gone', userId: 'u-x', isActive: true, deletedAt: null }, // chain broken
  ];
  const on = (over: Parameters<typeof setup>[0] = {}, same: unknown[] = []) => {
    const t = setup({ features: ON, ...over });
    t.prisma.salesUser.findMany = jest.fn().mockResolvedValue(edges);
    // The lazy key fill ($queryRaw: nothing to fill), then the canonical-key duplicate query.
    t.prisma.$queryRaw = jest.fn().mockResolvedValue([]);
    t.prisma.scratchOutlet.findMany = jest.fn(async ({ where }: any) => (where.nameKey ? same : []));
    return t;
  };
  const NEW = { newOutletName: 'Ravi  Kirana', newOutletBeat: 'andheri mon', mobile: '9876543210' };

  it('duplicate bypass: a NEW outlet whose name + beat is already in the list is refused — "pick it from the search"', async () => {
    const t = on({}, [{ id: 'o1', mappedSalesUserId: null }]);
    await expect(t.svc.sendOtp(REP as never, 'c1', NEW as never)).rejects.toThrow('This outlet is already in the list — pick it from the search.');
    expect(t.msg91.sendOtp).not.toHaveBeenCalled();
    const q = t.prisma.scratchOutlet.findMany.mock.calls.find((c: any) => c[0].where.nameKey)[0].where;
    // Canonical keys (case / space / punctuation-insensitive); an existing outlet with NO beat matches any beat.
    expect(q).toEqual({ clientId: 'pladis', campaignId: 'c1', nameKey: 'ravi kirana', OR: [{ beatKey: 'andheri mon' }, { beatKey: null }, { beatKey: '' }] });
    await expect(on({}, [{ id: 'o1', mappedSalesUserId: null }]).svc.quote(REP as never, 'c1', { ...NEW, cumulativeCases: '10' } as never)).rejects.toThrow(/already in the list/);
    // One-screen redeem (2026-12-09): shown next to Outlet ("Search again"), not next to the new-outlet name box.
    const e = await on({}, [{ id: 'o1', mappedSalesUserId: null }]).svc.sendOtp(REP as never, 'c1', NEW as never).catch((x) => x);
    expect((e.getResponse() as { details: { field: string } }).details.field).toBe('outlet');
    // Other new-outlet name problems stay on the name box.
    const bad = await on().svc.sendOtp(REP as never, 'c1', { ...NEW, newOutletName: 'Visit www.win.com' } as never).catch((x) => x);
    expect((bad.getResponse() as { details: { field: string } }).details.field).toBe('newOutletName');
  });

  it('duplicate of an outlet mapped to ANOTHER ISR ⇒ the mapped-to-another-ISR refusal (no hint it exists for someone else)', async () => {
    const t = on({}, [{ id: 'o1', mappedSalesUserId: 'su-isr3' }]);
    await expect(t.svc.sendOtp({ ...REP, role: 'SALES_SO' } as never, 'c1', NEW as never)).rejects.toThrow('This outlet is mapped to another ISR — only they or their managers can give it cards.');
  });

  it('a typed outlet ID that is not in the list is refused (switch ON) — before the format check', async () => {
    const t = on({ outlet: null });
    await expect(t.svc.sendOtp(REP as never, 'c1', { outletCode: 'AB', mobile: '9876543210' })).rejects.toThrow('Pick the outlet from the search, or add it as a new outlet.');
  });

  it('a picked outlet that vanished (or got its ID) ⇒ 409 "The outlet changed — search again", never created', async () => {
    const t = on();
    t.prisma.scratchOutlet.findFirst = jest.fn().mockResolvedValueOnce({ outletCode: '', outletCodeKey: '~NO-ID~abc' }).mockResolvedValue(null);
    const e = await t.svc.sendOtp(REP as never, 'c1', { outletId: 'o2', mobile: '9876543210' } as never).catch((x) => x);
    expect(e).toBeInstanceOf(ConflictException);
    expect((e as Error).message).toBe('The outlet changed — search again.');
  });

  it('SALES_HO may redeem every mapped outlet — an orphaned subtree included', async () => {
    const HO = { ...REP, role: 'SALES_HO', sub: 'u-ho' };
    const t = on({ outlet: { outletCode: '123456', uploadMobile: null, boundMobile: null, mappedSalesUserId: 'su-orphan' } });
    t.prisma.salesUser.findFirst = jest.fn().mockResolvedValue({ id: 'su-ho', isActive: true });
    await expect(t.svc.sendOtp(HO as never, 'c1', { outletCode: '123456', mobile: '9876543210' })).resolves.toMatchObject({ sent: true });
    const so = on({ outlet: { outletCode: '123456', uploadMobile: null, boundMobile: null, mappedSalesUserId: 'su-orphan' } });
    so.prisma.salesUser.findFirst = jest.fn().mockResolvedValue({ id: 'su-ho', isActive: true });
    await expect(so.svc.sendOtp({ ...HO, role: 'SALES_STATE_HEAD' } as never, 'c1', { outletCode: '123456', mobile: '9876543210' })).rejects.toThrow(/mapped to another ISR/);
  });
});

describe('ScratchRedeemService — canonical-key duplicate check (audit 2026-12-08)', () => {
  const ON = { scratchCards: true, scratchOutletMapping: true };
  const keyed = (rows: Array<{ id: string; name: string | null; beatName: string | null; mappedSalesUserId?: string | null }>) => {
    const t = setup({ features: ON });
    t.prisma.salesUser.findMany = jest.fn().mockResolvedValue([{ id: 'su-rep', reportingToId: null, userId: 'u-rep', isActive: true, deletedAt: null }]);
    // A tiny in-memory "table" with the SAME key rule the API writes (outletTextKey).
    const { outletTextKey } = require('../outlets/outlet-mapping');
    const table = rows.map((r) => ({ ...r, nameKey: null as string | null, beatKey: null as string | null, mappedSalesUserId: r.mappedSalesUserId ?? null }));
    // The fill reads unkeyed rows with $queryRaw (id order, SKIP LOCKED); the check reads by key.
    t.prisma.$queryRaw = jest.fn(async (strings: TemplateStringsArray) =>
      strings.join('').includes('"nameKey" IS NULL') ? table.filter((r) => (r.nameKey == null && r.name != null) || (r.beatKey == null && r.beatName != null)) : [],
    );
    t.prisma.scratchOutlet.findMany = jest.fn(async ({ where }: any) => table.filter((r) => r.nameKey === where.nameKey && where.OR.some((o: any) => o.beatKey === r.beatKey)));
    t.prisma.$executeRaw = jest.fn(async (_s: unknown, ids: string[], nks: string[], bks: string[]) => {
      if (Array.isArray(ids)) ids.forEach((id, i) => Object.assign(table.find((r) => r.id === id)!, { nameKey: nks[i] ?? null, beatKey: bks[i] ?? null }));
      return 1;
    });
    void outletTextKey;
    return t;
  };
  const send = (t: ReturnType<typeof setup>, name: string, beat: string) => t.svc.sendOtp(REP as never, 'c1', { newOutletName: name, newOutletBeat: beat, mobile: '9876543210' } as never);
  const REFUSED = 'This outlet is already in the list — pick it from the search.';

  it.each([
    ['Sharma Stores.', 'Mon'],
    ['Sharma-Stores', 'mon'],
    ['Sharma Stores', 'MON'],
    ['	Sharma Stores', ' Mon '],
  ])('"%s" / "%s" matches the listed "Sharma Stores" (beat Mon) — refused', async (name, beat) => {
    await expect(send(keyed([{ id: 'o1', name: 'Sharma Stores', beatName: 'Mon' }]), name, beat)).rejects.toThrow(REFUSED);
  });

  it('an existing outlet with a BLANK beat matches the same name under ANY typed beat', async () => {
    await expect(send(keyed([{ id: 'o1', name: 'Sharma Stores', beatName: null }]), 'sharma stores', 'Tue')).rejects.toThrow(REFUSED);
    await expect(send(keyed([{ id: 'o1', name: 'Sharma Stores', beatName: '   ' }]), 'sharma stores', 'Tue')).rejects.toThrow(REFUSED);
  });

  it('a different beat with a beat set is NOT a match (a real second shop); keys were filled lazily', async () => {
    const t = keyed([{ id: 'o1', name: 'Sharma Stores', beatName: 'Mon' }]);
    await expect(send(t, 'Sharma Stores', 'Tue')).resolves.toMatchObject({ sent: true });
    expect(t.prisma.$executeRaw).toHaveBeenCalled();
  });
});

describe('ScratchRedeemService — NOID- is never an Outlet ID (re-audit N7)', () => {
  it('switch ON: a typed "NOID-…" code is refused; switch OFF: unchanged', async () => {
    const t = setup({ features: { scratchCards: true, scratchOutletMapping: true } });
    await expect(t.svc.sendOtp(REP as never, 'c1', { outletCode: 'NOID-clabc', mobile: '9876543210' })).rejects.toThrow('Pick the outlet from the search, or add it as a new outlet.');
  });
});

// ── ZTMSE phase 1 (owner 2026-12-10): the zonal admin NEVER redeems ────────────────────────────────────────────────
describe('ScratchRedeemService — the zonal admin (ZONAL_ADMIN) is refused at every redeem step', () => {
  const ZTMSE = { sub: 'u-ztmse', role: 'ZONAL_ADMIN', clientId: 'pladis', phone: '', name: 'Zed' };
  const MSG = 'A ZTMSE gives and takes back cards in their zone but cannot redeem — give the cards to a rep.';
  const zonalSetup = () => {
    const t = setup();
    // loadZonalByUser: the login's live position is a ZONAL position named "ZTMSE" (no zone needed to be refused).
    t.prisma.salesUser.findFirst = jest.fn(async () => ({ id: 'su-z', zoneZnmId: null, isActive: true, hierarchyLevel: { code: 'ZONAL', name: 'ZTMSE' } }));
    return t;
  };
  const steps: Array<[string, (t: ReturnType<typeof setup>) => Promise<unknown>]> = [
    ['campaigns', (t) => t.svc.campaigns(ZTMSE as never)],
    ['send OTP', (t) => t.svc.sendOtp(ZTMSE as never, 'c1', { outletCode: '123456', mobile: '9876543210' })],
    ['verify OTP', (t) => t.svc.verifyOtp(ZTMSE as never, 'c1', { outletCode: '123456', mobile: '9876543210', otp: '123456' } as never)],
    ['quote', (t) => t.svc.quote(ZTMSE as never, 'c1', { outletCode: '123456', mobile: '9876543210', cumulativeCases: '10' } as never)],
    ['submit', (t) => t.svc.redeem(ZTMSE as never, 'c1', { outletCode: '123456', mobile: '9876543210', cumulativeCases: '10', otp: '123456', idempotencyKey: 'k' } as never)],
    ['my redemptions', (t) => t.svc.mine(ZTMSE as never, 'c1', {} as never)],
    ['resend', (t) => t.svc.resend(ZTMSE as never, 'r1', { channels: ['WHATSAPP'] } as never)],
  ];
  it.each(steps)('%s → 403 in the client’s own name, nothing sent or written', async (_n, run) => {
    const t = zonalSetup();
    await expect(run(t)).rejects.toThrow(ForbiddenException);
    await expect(run(zonalSetup())).rejects.toThrow(MSG);
    expect(t.msg91.sendOtp).not.toHaveBeenCalled();
    expect(t.prisma.otpCode.create).not.toHaveBeenCalled();
    expect(t.prisma.$transaction).not.toHaveBeenCalled();
  });
  it('a SALES-role login sitting on a ZONAL position is refused too (defence in depth at salesUserOf)', async () => {
    const t = zonalSetup();
    await expect(t.svc.sendOtp(REP as never, 'c1', { outletCode: '123456', mobile: '9876543210' })).rejects.toThrow(MSG);
    expect(t.msg91.sendOtp).not.toHaveBeenCalled();
  });
  it('no zonal position found ⇒ the generic name, still refused', async () => {
    const t = setup();
    t.prisma.salesUser.findFirst = jest.fn(async () => null);
    await expect(t.svc.quote(ZTMSE as never, 'c1', {} as never)).rejects.toThrow('A Zonal admin gives and takes back cards in their zone but cannot redeem');
  });
});

// ── "One redemption per outlet per campaign" (owner 2026-12-15, tenant-scoped — Pladis) ─────────────────────────────
describe('ScratchRedeemService — one redemption per outlet per campaign (scratchOneRedemptionPerOutlet)', () => {
  const ONCE_MSG = 'This outlet has already been given cards in this campaign — one redemption per outlet.';
  const OFF = { scratchCards: true };
  const ON = { scratchCards: true, scratchOneRedemptionPerOutlet: true };
  const REDEEMED = { id: 'o1', outletCode: '123456', outletCodeKey: '123456', name: 'Ravi Kirana', beatName: 'B1', uploadMobile: null, boundMobile: '9876543210', clubId: 'k1', cumulativeCases: '10', cardsIssued: 1, mappedSalesUserId: null };
  const clubs = [{ id: 'k1', name: 'Silver', sortOrder: 1, minCases: '10', capPerOutlet: 3, bands: [{ minCases: '10', cards: 1 }, { minCases: '20', cards: 2 }] }];
  const fieldOf = (e: any) => (e.getResponse() as { details: { field: string } }).details.field;
  const isOnceSql = (strings: unknown) => Array.isArray(strings) && strings.join('').includes('scratch_redemptions r');
  /** The once-only EXISTS calls of a $queryRaw mock: [targets Sql, twin Sql]. */
  const onceCalls = (m: jest.Mock) => m.mock.calls.filter((c) => isOnceSql(c[0])).map((c) => ({ targets: c[3] as { sql: string; values: unknown[] }, twin: c[6] as { sql: string; values: unknown[] } }));
  /** A $queryRaw mock: the once-only EXISTS answers `given`; anything else goes to `other`. */
  const raw = (given: boolean, other: (q: string) => unknown = () => []) =>
    jest.fn(async (strings: TemplateStringsArray) => (isOnceSql(strings) ? [{ given }] : other(strings.join(''))));

  /** send-OTP / quote: the outlet (by key) is REDEEMED; `given` = the shop already has a redemption in this campaign. */
  const pre = (features: unknown, given = true) => {
    const t = setup({ features, outlet: REDEEMED });
    t.prisma.scratchClub = { findMany: jest.fn().mockResolvedValue(clubs) };
    t.prisma.scratchRedemption.groupBy = jest.fn().mockResolvedValue([]);
    t.prisma.$queryRaw = raw(given);
    return t;
  };

  /** Full submit for a typed outlet ID (REDEEMED, or a new one when `outlet` is null). */
  const fullSubmit = (features: unknown, given: boolean, outlet: Record<string, unknown> | null = REDEEMED) => {
    const t = setup({ features });
    const p = t.prisma;
    p.scratchOutlet.findFirst = jest.fn(async ({ where }: any) => (where.outletCodeKey === '123456' ? outlet : null));
    p.scratchOutlet.create = jest.fn(async ({ data }: any) => ({ id: 'o-new', cumulativeCases: '0', cardsIssued: 0, clubId: null, uploadMobile: null, boundMobile: null, ...data }));
    p.scratchOutlet.update = jest.fn().mockResolvedValue({});
    p.$queryRaw = raw(given, (q) => (q.includes('"nameKey" IS NULL') ? [] : q.includes('scratch_cards') ? [{ id: 'card1' }] : [{ id: 'c1' }]));
    p.scratchRedemption.findUnique = jest.fn().mockResolvedValue(null);
    p.scratchRedemption.count = jest.fn().mockResolvedValue(7);
    p.scratchRedemption.create = jest.fn().mockResolvedValue({ id: 'r-new', ref: 'SC-PL25-000008' });
    p.scratchRedemption.groupBy = jest.fn().mockResolvedValue([]);
    p.scratchRedemption.findFirst = jest.fn().mockResolvedValueOnce(null).mockResolvedValue({
      id: 'r-new', clientId: 'pladis', ref: 'SC-PL25-000008', createdAt: new Date(), cardCount: 1, casesBefore: '10', casesAfter: '20', outletMobile: '9876543210',
      outletProgress: 'LINK_SENT', linkIssuedAt: new Date(), linkSendCount: 1, linkTokenHash: 'h', redeemedBySalesUserId: 'su-rep', otpCodeId: 'otp1',
      outlet: { id: 'o1', outletCode: '123456', outletCodeKey: '123456', name: null, inList: true, beatName: null }, club: { id: 'k1', name: 'Silver' }, messages: [],
    });
    p.scratchOutlet.findMany = jest.fn().mockResolvedValue([]);
    p.scratchClub = { findMany: jest.fn().mockResolvedValue(clubs) };
    p.scratchCard.updateMany = jest.fn().mockResolvedValue({ count: 1 });
    p.otpCode.findFirst = jest.fn().mockResolvedValue({ id: 'otp1' });
    p.auditLog = { create: jest.fn().mockResolvedValue({}) };
    p.clientDomain = { findMany: jest.fn().mockResolvedValue([]) };
    const draw = { resolveZoneKey: jest.fn().mockResolvedValue('Z'), assignValuesToCards: jest.fn().mockResolvedValue({ zoneKey: 'Z', totalPaise: 1000n, forcedOffRatio: 0 }) };
    const messenger = { sendLinkMessages: jest.fn().mockResolvedValue([]) };
    const svc = new ScratchRedeemService(p as never, t.msg91 as never, draw as never, messenger as never);
    return { svc, p };
  };
  const dto = { idempotencyKey: 'key-12345678', outletCode: '123456', mobile: '9876543210', otpRef: 'otp1', cumulativeCases: '20' };
  const lockKeysOf = (p: any) => p.$executeRaw.mock.calls.map((c: unknown[]) => c[1]).filter((k: unknown) => typeof k === 'string' && /^scratch:(o|m|once|once-root):/.test(k));

  it('switch OFF (today, pinned): a second redemption with HIGHER cases is allowed — send-OTP, quote, submit; no once-only query, today’s locks, ONE features read per step', async () => {
    const s = pre(OFF);
    await expect(send(s)).resolves.toMatchObject({ sent: true });
    expect(s.prisma.client.findUnique).toHaveBeenCalledTimes(2); // live check + the switches (as before: live + mapping)
    const q = pre(OFF);
    const quote = await q.svc.quote(REP as never, 'c1', { outletCode: '123456', mobile: '9876543210', cumulativeCases: '20' });
    expect(quote).toMatchObject({ ok: true, cardCount: 1, alreadyIssued: 1, casesBefore: '10', casesAfter: '20' });
    expect(onceCalls(q.prisma.$queryRaw)).toHaveLength(0);
    expect(q.prisma.client.findUnique).toHaveBeenCalledTimes(3); // live + switches + tier-hidden (SALES_ISR) — as before

    const { svc, p } = fullSubmit(OFF, true);
    await expect(svc.redeem(REP as never, 'c1', dto as never)).resolves.toMatchObject({ replayed: false, redemption: { id: 'r-new' } });
    expect(p.scratchRedemption.create).toHaveBeenCalledTimes(1);
    expect(onceCalls(p.$queryRaw)).toHaveLength(0);
    expect(lockKeysOf(p)).toEqual(['scratch:m:c1:9876543210', 'scratch:o:c1:123456']); // exactly today's
  });

  it('switch ON: send-OTP refused (409, field "outlet", plain words); no OTP created or sent; ONE features read', async () => {
    const t = pre(ON);
    const e = await send(t).catch((x) => x);
    expect(e).toBeInstanceOf(ConflictException);
    expect(e.message).toBe(ONCE_MSG);
    expect(fieldOf(e)).toBe('outlet');
    expect(t.msg91.sendOtp).not.toHaveBeenCalled();
    expect(t.prisma.otpCode.create).not.toHaveBeenCalled();
    expect(t.prisma.client.findUnique).toHaveBeenCalledTimes(2);
    // Scoped to (tenant, THIS campaign) and the outlet row; its no-ID name + beat twin is checked too (it has an ID).
    const call = t.prisma.$queryRaw.mock.calls.find((c: any) => isOnceSql(c[0]));
    expect(call.slice(1, 3)).toEqual(['pladis', 'c1']);
    const { targets, twin } = onceCalls(t.prisma.$queryRaw)[0];
    expect(targets.values).toEqual(['o1']);
    expect(twin.sql).toMatch(/"outletCode" = ''/);
    expect(twin.values).toEqual(['ravi kirana', 'b1']);
  });

  it('switch ON: the EXISTS covers the same-shop group (the outlet it points to + every outlet pointing to the same shop) and every redemption row', async () => {
    const t = pre(ON);
    await send(t).catch(() => null);
    const sql = (t.prisma.$queryRaw.mock.calls.find((c: any) => isOnceSql(c[0]))[0] as string[]).join('?');
    expect(sql).toMatch(/COALESCE\("tdsSameAsOutletId", id\) AS root/);
    expect(sql).toMatch(/o\.id IN \(SELECT id FROM t\) OR o\.id IN \(SELECT root FROM t\) OR o\."tdsSameAsOutletId" IN \(SELECT root FROM t\)/);
  });

  it('switch ON: quote refused — higher cases AND the same cases (never "NOTHING_NEW")', async () => {
    for (const cases of ['30', '10']) {
      const e = await pre(ON).svc.quote(REP as never, 'c1', { outletCode: '123456', mobile: '9876543210', cumulativeCases: cases }).catch((x) => x);
      expect(e).toBeInstanceOf(ConflictException);
      expect(e.message).toBe(ONCE_MSG);
      expect(fieldOf(e)).toBe('outlet');
    }
  });

  it('switch ON: a shop with NO redemption yet in this campaign (listed, or redeemed only in an older campaign) is allowed', async () => {
    await expect(send(pre(ON, false))).resolves.toMatchObject({ sent: true });
    await expect(pre(ON, false).svc.quote(REP as never, 'c1', { outletCode: '123456', mobile: '9876543210', cumulativeCases: '20' })).resolves.toMatchObject({ ok: true, cardCount: 1 });
    const { svc, p } = fullSubmit(ON, false);
    await expect(svc.redeem(REP as never, 'c1', dto as never)).resolves.toMatchObject({ replayed: false });
    expect(p.scratchRedemption.create).toHaveBeenCalledTimes(1);
  });

  it('switch ON: submit refused INSIDE the transaction, after the outlet + mobile + shop locks (one sorted order); nothing written', async () => {
    const { svc, p } = fullSubmit(ON, true, { ...REDEEMED, tdsSameAsOutletId: null });
    const e = await svc.redeem(REP as never, 'c1', dto as never).catch((x) => x);
    expect(e).toBeInstanceOf(ConflictException);
    expect(e.message).toBe(ONCE_MSG);
    expect(fieldOf(e)).toBe('outlet');
    const keys = lockKeysOf(p);
    expect(keys).toEqual(['scratch:m:c1:9876543210', 'scratch:o:c1:123456', 'scratch:once-root:c1:o1', 'scratch:once:c1:ravi kirana|b1'].sort());
    expect(p.scratchRedemption.create).not.toHaveBeenCalled();
    expect(p.scratchCard.updateMany).not.toHaveBeenCalled();
    expect(p.scratchOutlet.update).not.toHaveBeenCalled();
  });

  it('switch ON: a no-ID outlet marked "same shop as X" locks X’s root (so it waits for X, and X for it)', async () => {
    const noId = { ...REDEEMED, id: 'o-noid', outletCode: '', outletCodeKey: '123456', tdsSameAsOutletId: 'o-x' };
    const { svc, p } = fullSubmit(ON, true, noId);
    await svc.redeem(REP as never, 'c1', dto as never).catch(() => null);
    expect(lockKeysOf(p)).toContain('scratch:once-root:c1:o-x');
    // A no-ID outlet has no ID twin of its own — only its row + group.
    expect(onceCalls(p.$queryRaw)[0].twin.sql).toBe('');
  });

  it('switch ON: the same request (same idempotency key) still REPLAYS — a retry is never refused', async () => {
    const { svc, p } = fullSubmit(ON, true);
    p.scratchRedemption.findFirst = jest.fn().mockResolvedValue({
      id: 'r1', clientId: 'pladis', ref: 'SC-PL25-000001', createdAt: new Date(), cardCount: 2, casesBefore: '0', casesAfter: '20', outletMobile: '9876543210',
      outletProgress: 'LINK_SENT', linkIssuedAt: new Date(), linkSendCount: 1, linkTokenHash: 'h', redeemedBySalesUserId: 'su-rep', otpCodeId: 'otp1',
      outlet: { id: 'o1', outletCode: '123456', outletCodeKey: '123456', name: null, inList: true, beatName: null }, club: { id: 'k1', name: 'Silver' }, messages: [],
    });
    await expect(svc.redeem(REP as never, 'c1', dto as never)).resolves.toMatchObject({ replayed: true, redemption: { id: 'r1' } });
  });

  it('a DB error reading the switches ⇒ refused with plain words (never guessed as OFF)', async () => {
    const t = pre(ON);
    t.prisma.client.findUnique = jest.fn().mockResolvedValueOnce({ features: ON, status: 'ACTIVE' }).mockRejectedValueOnce(new Error('db down'));
    const e = await send(t).catch((x) => x);
    expect(e.getStatus()).toBe(503);
    expect(e.message).toBe("Couldn't check this outlet — try again.");
    expect(fieldOf(e)).toBe('outlet');
    expect(t.msg91.sendOtp).not.toHaveBeenCalled();
  });

  it('verify-OTP: a DB error reading the switches ⇒ the same 503 "Couldn\'t check this outlet" (audit m5 — never falls back to strict / mapping off)', async () => {
    const t = pre(ON);
    t.prisma.client.findUnique = jest.fn().mockRejectedValue(new Error('db down'));
    const e = await t.svc.verifyOtp(REP as never, 'c1', { outletCode: '123456', mobile: '9876543210', otp: '111111' }).catch((x) => x);
    expect(e.getStatus()).toBe(503);
    expect(e.message).toBe("Couldn't check this outlet — try again.");
  });

  describe('no-ID outlets (with "Outlet beats + ISR mapping"): identity = name + beat', () => {
    const MAP_ON = { ...ON, scratchOutletMapping: true };
    const NEW = { newOutletName: 'Ravi  Kirana', newOutletBeat: 'andheri mon', mobile: '9876543210' };
    const mapped = (features: unknown, given: boolean) => {
      const t = setup({ features });
      t.prisma.salesUser.findMany = jest.fn().mockResolvedValue([{ id: 'su-rep', reportingToId: null, userId: 'u-rep', isActive: true, deletedAt: null }]);
      t.prisma.$queryRaw = raw(given);
      t.prisma.scratchOutlet.findMany = jest.fn(async ({ where }: any) => (where.nameKey ? [{ id: 'o-noid', mappedSalesUserId: null }] : []));
      t.prisma.scratchClub = { findMany: jest.fn().mockResolvedValue(clubs) };
      t.prisma.scratchRedemption.groupBy = jest.fn().mockResolvedValue([]);
      return t;
    };

    it('ON: a NEW outlet whose name + beat match a shop already given cards ⇒ the once-only refusal at send-OTP and quote (no 5-row cap: the EXISTS matches by keys)', async () => {
      const t = mapped(MAP_ON, true);
      const e = await t.svc.sendOtp(REP as never, 'c1', NEW as never).catch((x) => x);
      expect(e).toBeInstanceOf(ConflictException);
      expect(e.message).toBe(ONCE_MSG);
      expect(fieldOf(e)).toBe('outlet');
      const { targets } = onceCalls(t.prisma.$queryRaw)[0];
      expect(targets.sql).toMatch(/"nameKey" = \? AND \("beatKey" = \? OR "beatKey" IS NULL OR "beatKey" = ''\)/);
      expect(targets.sql).not.toMatch(/LIMIT/i);
      expect(targets.values).toEqual(['ravi kirana', 'andheri mon']);
      await expect(mapped(MAP_ON, true).svc.quote(REP as never, 'c1', { ...NEW, cumulativeCases: '20' } as never)).rejects.toThrow(ONCE_MSG);
    });

    it('free outlet names (owner 2026-12-16, "match on the exact text"): a second "🛒" in the same beat is the same shop — refused by once-per-outlet and by "already in the list"', async () => {
      const FREE_ON = { ...MAP_ON, scratchFreeOutletName: true };
      const CART = { newOutletName: '🛒', newOutletBeat: 'andheri mon', mobile: '9876543210' };
      const t = mapped(FREE_ON, true);
      const e = await t.svc.sendOtp(REP as never, 'c1', CART as never).catch((x) => x);
      expect(e).toBeInstanceOf(ConflictException);
      expect(e.message).toBe(ONCE_MSG);
      expect(onceCalls(t.prisma.$queryRaw)[0].targets.values).toEqual(['~exact~🛒', 'andheri mon']);
      const t2 = mapped(FREE_ON, false);
      await expect(t2.svc.sendOtp(REP as never, 'c1', CART as never)).rejects.toThrow('This outlet is already in the list — pick it from the search.');
      expect(t2.prisma.scratchOutlet.findMany.mock.calls.find((c: any) => c[0].where.nameKey)[0].where.nameKey).toBe('~exact~🛒');
      // A blank-looking name (Braille blank only) is no name at all.
      await expect(mapped(FREE_ON, false).svc.sendOtp(REP as never, 'c1', { ...CART, newOutletName: '\u2800\u2800' } as never)).rejects.toThrow('Enter the outlet name.');
    });

    it('ON: a match with NO redemption yet keeps the existing "pick it from the search" refusal', async () => {
      await expect(mapped(MAP_ON, false).svc.sendOtp(REP as never, 'c1', NEW as never)).rejects.toThrow('This outlet is already in the list — pick it from the search.');
    });

    it('OFF: a name + beat match keeps today’s "pick it from the search" refusal (no once-only query)', async () => {
      const t = mapped({ scratchCards: true, scratchOutletMapping: true }, true);
      await expect(t.svc.sendOtp(REP as never, 'c1', NEW as never)).rejects.toThrow('This outlet is already in the list — pick it from the search.');
      expect(onceCalls(t.prisma.$queryRaw)).toHaveLength(0);
    });

    it('ON: a no-ID outlet picked from the search (by id) whose shop was given cards is refused', async () => {
      const t = mapped(MAP_ON, true);
      t.prisma.scratchOutlet.findFirst = jest
        .fn()
        .mockResolvedValueOnce({ outletCode: '', outletCodeKey: '~NO-ID~abc' })
        .mockResolvedValueOnce({ id: 'o-noid', outletCode: '', outletCodeKey: '~NO-ID~abc', name: 'Ravi Kirana', beatName: 'B1', uploadMobile: null, boundMobile: '9876543210', mappedSalesUserId: null, clubId: 'k1', cumulativeCases: '10', cardsIssued: 1 })
        .mockResolvedValue(null);
      await expect(t.svc.sendOtp(REP as never, 'c1', { outletId: 'o-noid', mobile: '9876543210' } as never)).rejects.toThrow(ONCE_MSG);
      expect(onceCalls(t.prisma.$queryRaw)[0].targets.values).toEqual(['o-noid']);
    });

    it('ON: submit of a NEW no-ID outlet also locks its canonical name + beat (parallel adds of the same shop serialise)', async () => {
      const { svc, p } = fullSubmit(MAP_ON, false, null);
      p.salesUser.findMany = jest.fn().mockResolvedValue([{ id: 'su-rep', reportingToId: null, userId: 'u-rep', isActive: true, deletedAt: null }]);
      await expect(svc.redeem(REP as never, 'c1', { idempotencyKey: 'key-12345678', otpRef: 'otp1', cumulativeCases: '10', ...NEW } as never)).resolves.toMatchObject({ replayed: false });
      const keys = lockKeysOf(p);
      expect(keys).toContain('scratch:once:c1:ravi kirana|andheri mon');
      expect([...keys].sort()).toEqual(keys); // one sorted order — deadlock-free
    });
  });
});
