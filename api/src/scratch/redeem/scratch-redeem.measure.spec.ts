import { BadRequestException } from '@nestjs/common';
import { ScratchRedeemService } from './scratch-redeem.service';

/** The campaign MEASURE at redeem (scratch/measure.ts, owner 2026-12-17 — Pladis: purchase value in ₹). */

const REP = { sub: 'u-rep', role: 'SALES_SO', clientId: 'pladis', phone: '', name: 'Rep' };
const now = Date.now();
const INR = { otp: { msg91TemplateId: 'otp-scratch' }, measure: 'VALUE_INR' };
const CASES = { otp: { msg91TemplateId: 'otp-scratch' } };

function setup(settings: unknown, opts: { outlet?: Record<string, unknown> | null; features?: unknown } = {}) {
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
    settings,
  };
  const prisma = {
    scratchCampaign: {
      findFirst: jest.fn().mockResolvedValue(campaign),
      findMany: jest.fn().mockResolvedValue([{ ...campaign, clubs: [{ id: 'k1', name: 'Silver', minCases: '10000', capPerOutlet: 3, sortOrder: 1 }] }]),
    },
    client: { findUnique: jest.fn().mockResolvedValue({ features: opts.features ?? { scratchCards: true }, status: 'ACTIVE' }) },
    salesUser: { findFirst: jest.fn().mockResolvedValue({ id: 'su-rep', isActive: true }) },
    scratchCard: { count: jest.fn().mockResolvedValue(4), groupBy: jest.fn().mockResolvedValue([{ clubId: 'k1', _count: { _all: 4 } }]) },
    scratchOutlet: {
      findFirst: jest
        .fn()
        .mockImplementationOnce(async () => (opts.outlet === undefined ? null : opts.outlet))
        .mockImplementation(async () => null),
    },
    scratchClub: {
      findMany: jest.fn().mockResolvedValue([
        { id: 'k1', name: 'Silver', sortOrder: 1, minCases: '10000', capPerOutlet: 3, bands: [{ minCases: '10000', cards: 1 }, { minCases: '25000', cards: 2 }] },
      ]),
    },
    scratchRedemption: { findFirst: jest.fn(), groupBy: jest.fn().mockResolvedValue([]), findMany: jest.fn().mockResolvedValue([]) },
    user: { findFirst: jest.fn().mockResolvedValue(null) },
    $executeRaw: jest.fn().mockResolvedValue(1),
  } as Record<string, any>;
  prisma.$transaction = jest.fn(async (fn: (tx: unknown) => unknown) => fn(prisma));
  return { svc: new ScratchRedeemService(prisma as never, {} as never, {} as never, {} as never), prisma };
}

const Q = (cumulativeCases: string) => ({ outletCode: '123456', mobile: '9876543210', cumulativeCases });

describe('redeem — the campaign measure', () => {
  it('GET campaigns: every campaign carries its measure (VALUE_INR / CASES default)', async () => {
    const inr = await setup(INR).svc.campaigns(REP as never);
    expect(inr.campaigns[0].measure).toBe('VALUE_INR');
    const cases = await setup(CASES).svc.campaigns(REP as never);
    expect(cases.campaigns[0].measure).toBe('CASES');
  });

  it('quote (VALUE_INR): "₹ 30,000" is read as rupees and the reply says measure VALUE_INR', async () => {
    const r = await setup(INR).svc.quote(REP as never, 'c1', Q('₹ 30,000'));
    expect(r).toMatchObject({ ok: true, cardCount: 2, casesAfter: '30000', measure: 'VALUE_INR' });
  });

  it('quote (VALUE_INR): below the lowest club ⇒ the refusal in ₹ words', async () => {
    const r = await setup(INR).svc.quote(REP as never, 'c1', Q('5,000'));
    expect(r).toMatchObject({ ok: false, code: 'BELOW_LOWEST_CLUB', measure: 'VALUE_INR', message: '₹5,000 is below the lowest club (Silver starts at ₹10,000).' });
  });

  it('quote (VALUE_INR): junk ⇒ 400 next to the field, rupee wording', async () => {
    const e = await setup(INR).svc.quote(REP as never, 'c1', Q('lots')).catch((x) => x);
    expect(e).toBeInstanceOf(BadRequestException);
    expect(e.message).toBe('Enter the total purchase value in rupees (up to 2 decimals), e.g. 15,000.');
    expect((e.getResponse() as any).details).toMatchObject({ field: 'cases' });
  });

  it('quote (VALUE_INR, tier hidden for an ISR): the neutral refusal never says cases', async () => {
    const t = setup(INR, { features: { scratchCards: true, scratchHideTier: true } });
    const r = await t.svc.quote({ ...REP, role: 'SALES_ISR' } as never, 'c1', Q('5,000'));
    expect(r).toMatchObject({ ok: false, code: 'TOO_FEW_CASES', measure: 'VALUE_INR', message: 'This purchase value is too low for any cards in this campaign.' });
  });

  it('quote (CASES): a comma value is still refused with the OLD message; the cases refusal is unchanged', async () => {
    const e = await setup(CASES).svc.quote(REP as never, 'c1', Q('1,000')).catch((x) => x);
    expect(e.message).toBe('Enter the cumulative cases as a number (up to 2 decimals), e.g. 14.5.');
    const r = await setup(CASES).svc.quote(REP as never, 'c1', Q('50'));
    expect(r).toMatchObject({ ok: false, code: 'BELOW_LOWEST_CLUB', measure: 'CASES', message: '50 cases is below the lowest club (Silver starts at 10000 cases).' });
  });

  it('submit (VALUE_INR): the typed value is parsed in rupees before anything else', async () => {
    const e = await setup(INR).svc.redeem(REP as never, 'c1', { ...Q('1,0000'), otp: '123456', idempotencyKey: 'k1' } as never).catch((x) => x);
    expect(e).toBeInstanceOf(BadRequestException);
    expect(e.message).toBe('Enter the total purchase value in rupees (up to 2 decimals), e.g. 15,000.');
  });

  it('quote + submit (VALUE_INR): the rep\'s RAW typed text — misplaced separators refused, real groupings accepted', async () => {
    const FORMAT = 'Enter the total purchase value in rupees (up to 2 decimals), e.g. 15,000.';
    for (const bad of ['1500,50', '1,0000', '150 00']) {
      const q = await setup(INR).svc.quote(REP as never, 'c1', Q(bad)).catch((x) => x);
      expect(q).toBeInstanceOf(BadRequestException);
      expect(q.message).toBe(FORMAT);
      const s = await setup(INR).svc.redeem(REP as never, 'c1', { ...Q(bad), otp: '123456', idempotencyKey: 'k1' } as never).catch((x) => x);
      expect(s).toBeInstanceOf(BadRequestException);
      expect(s.message).toBe(FORMAT);
    }
    const ok: Array<[string, string]> = [
      ['1,00,000', '100000'],
      ['100,000', '100000'],
      ['₹ 1,00,000.50', '100000.5'],
      ['Rs. 15000', '15000'],
      ['INR 15000', '15000'],
    ];
    for (const [typed, after] of ok) {
      const r = await setup(INR).svc.quote(REP as never, 'c1', Q(typed));
      expect(r).toMatchObject({ measure: 'VALUE_INR', casesAfter: after });
    }
  });

  it('My redemptions: each row carries the measure', async () => {
    const t = setup(INR);
    t.prisma.scratchRedemption.findMany = jest.fn().mockResolvedValue([
      {
        id: 'r1', clientId: 'pladis', ref: 'SC-PL25-000001', createdAt: new Date(), cardCount: 2, casesBefore: '0', casesAfter: '30000', outletMobile: '9876543210',
        outletProgress: 'LINK_SENT', linkIssuedAt: new Date(), linkSendCount: 1, linkTokenHash: 'h', redeemedBySalesUserId: 'su-rep', otpCodeId: 'o',
        outlet: { outletCode: '123456', outletCodeKey: '123456', name: null, inList: true }, club: { id: 'k1', name: 'Silver' }, messages: [],
        campaign: { settings: INR },
      },
    ]);
    const r = await t.svc.mine(REP as never, 'c1', {} as never);
    expect(r.items[0]).toMatchObject({ casesAfter: '30000', measure: 'VALUE_INR' });
  });
});
