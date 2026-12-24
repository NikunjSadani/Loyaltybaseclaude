import { ConflictException, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ScratchSetupService } from './scratch-setup.service';

const user = { sub: 'gifsy-1', role: 'GIFSY_ADMIN', clientId: 'pladisindia', assumed: true, phone: '', name: '' };
const D = (n: number) => new Prisma.Decimal(n);
const DAY = 86_400_000;

const READY_SETTINGS = {
  gradient: { from: '#FF0000', to: '#00FF00' },
  productLabel: 'Biscuits',
  termsUrl: 'https://pladisindia.gifsy.in/terms',
  payoutPromiseText: 'Paid within 7 days.',
  otp: { msg91TemplateId: 'otp1' },
  whatsapp: {
    link: { templateName: 'l', bodyVars: ['link'] },
    linkResend: { templateName: 'lr', bodyVars: ['link'] },
    amountRevealed: { templateName: 'ar', bodyVars: ['totalAmount'] },
    approved: { templateName: 'ap', bodyVars: ['totalAmount'] },
    credited: { templateName: 'cr', bodyVars: ['totalAmount'] },
  },
  sms: { link: { dltTemplateId: 'dlt1', registeredUrlPrefix: 'https://pladisindia.gifsy.in/sc/', vars: { var1: 'link' } } },
};

function campaign(over: Record<string, unknown> = {}) {
  return {
    id: 'c1',
    clientId: 'pladisindia',
    code: 'PL25',
    name: 'Pladis 25',
    startsAt: new Date(Date.now() - DAY),
    endsAt: new Date(Date.now() + 30 * DAY),
    redemptionOn: false,
    outletIdPattern: null,
    outletIdMinLen: null,
    outletIdMaxLen: null,
    cardPrefix: 'PL',
    settings: {},
    createdById: 'gifsy-1',
    createdAt: new Date(),
    updatedAt: new Date(),
    ...over,
  };
}

function club(over: Record<string, unknown> = {}) {
  return {
    id: 'k1',
    clientId: 'pladisindia',
    campaignId: 'c1',
    name: 'Silver',
    sortOrder: 1,
    minCases: D(10),
    capPerOutlet: 3,
    hasCards: false,
    createdAt: new Date(),
    updatedAt: new Date(),
    bands: [
      { id: 'b1', clientId: 'pladisindia', clubId: 'k1', minCases: D(10), cards: 1, createdAt: new Date(), updatedAt: new Date() },
      { id: 'b2', clientId: 'pladisindia', clubId: 'k1', minCases: D(20), cards: 2, createdAt: new Date(), updatedAt: new Date() },
    ],
    ...over,
  };
}

function makePrisma(state: { campaign?: ReturnType<typeof campaign> | null; clubs?: ReturnType<typeof club>[]; cardCount?: number; outletsOverCap?: unknown[]; outletCount?: number; moveCount?: number; denoms?: { clubId: string; totalCount: number }[] }) {
  const p: Record<string, any> = {
    $queryRaw: jest.fn(async () => []),
    auditLog: { create: jest.fn(async () => ({})) },
    clientDomain: { findMany: jest.fn(async () => [{ domain: 'pladisindia.gifsy.in', isPrimary: true }]) },
    scratchCampaign: {
      findFirst: jest.fn(async ({ where }: any) => (state.campaign && where.id === state.campaign.id && where.clientId === state.campaign.clientId ? state.campaign : null)),
      findMany: jest.fn(async () => (state.campaign ? [{ ...state.campaign, _count: { clubs: 1, cards: 0 } }] : [])),
      create: jest.fn(async ({ data }: any) => campaign({ ...data, id: 'new' })),
      update: jest.fn(async ({ data }: any) => ({ ...state.campaign, ...data })),
    },
    scratchClub: {
      findMany: jest.fn(async () => state.clubs ?? []),
      findFirst: jest.fn(async ({ where }: any) => (state.clubs ?? []).find((k) => k.id === where.id && k.clientId === where.clientId) ?? null),
      findFirstOrThrow: jest.fn(async ({ where }: any) => (state.clubs ?? []).find((k) => k.id === where.id)),
      create: jest.fn(async ({ data }: any) => club({ ...data, id: 'knew', bands: data.bands.create.map((b: any, i: number) => ({ ...b, id: `nb${i}` })) })),
      update: jest.fn(async ({ where, data }: any) => ({ ...(state.clubs ?? []).find((k) => k.id === where.id), ...data })),
      delete: jest.fn(async () => ({})),
    },
    scratchBand: {
      findFirst: jest.fn(async ({ where }: any) => {
        for (const k of state.clubs ?? []) for (const b of k.bands) if (b.id === where.id && b.clientId === where.clientId) return { clubId: k.id };
        return null;
      }),
      update: jest.fn(async () => ({})),
      create: jest.fn(async () => ({})),
      delete: jest.fn(async () => ({})),
    },
    scratchCard: { count: jest.fn(async () => state.cardCount ?? 0) },
    scratchAllocation: { count: jest.fn(async () => state.moveCount ?? 0) },
    scratchOutlet: {
      findMany: jest.fn(async () => state.outletsOverCap ?? []),
      count: jest.fn(async () => state.outletCount ?? 0),
    },
    scratchDenomination: { findMany: jest.fn(async () => state.denoms ?? []) },
  };
  p.$transaction = jest.fn(async (fn: (tx: unknown) => unknown) => fn(p));
  return p;
}

const svc = (p: unknown) => new ScratchSetupService(p as never);
const errorText = async (pr: Promise<unknown>) => {
  try {
    await pr;
  } catch (e) {
    return e;
  }
  throw new Error('expected a rejection');
};

describe('ScratchSetupService — campaigns', () => {
  beforeAll(() => {
    process.env.TENANT_LINK_ENV = 'production';
  });
  afterAll(() => {
    delete process.env.TENANT_LINK_ENV;
  });

  it('lists only the caller tenant campaigns', async () => {
    const p = makePrisma({ campaign: campaign() });
    await svc(p).listCampaigns('pladisindia');
    expect(p.scratchCampaign.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { clientId: 'pladisindia' } }));
  });

  it('getCampaign of another tenant ⇒ 404', async () => {
    const p = makePrisma({ campaign: campaign({ clientId: 'deoleo' }) });
    await expect(svc(p).getCampaign('pladisindia', 'c1', 'https://x')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('create: IST day bounds, tenant from the JWT, audit row in the same tx', async () => {
    const p = makePrisma({});
    await svc(p).createCampaign(user, { code: 'PL25', name: ' Pladis ', startDate: '2026-12-01', endDate: '2026-12-31', cardPrefix: 'PL' });
    const data = p.scratchCampaign.create.mock.calls[0][0].data;
    expect(data.clientId).toBe('pladisindia');
    expect(data.name).toBe('Pladis');
    expect(data.startsAt.toISOString()).toBe('2026-11-30T18:30:00.000Z');
    expect(data.endsAt.toISOString()).toBe('2026-12-31T18:29:59.999Z');
    expect(p.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ action: 'CREATE', entityType: 'ScratchCampaign' }) }));
  });

  it('create refuses listing EVERY problem (format + settings + dates)', async () => {
    const p = makePrisma({});
    const e = (await errorText(
      svc(p).createCampaign(user, {
        code: 'PL25', name: 'x', startDate: '2026-12-01', endDate: '2026-12-31', cardPrefix: 'PL',
        outletIdPattern: '(a)\\1', settings: { gradient: { from: 'red', to: 'blue' } },
      }),
    )) as UnprocessableEntityException;
    expect(e).toBeInstanceOf(UnprocessableEntityException);
    expect((e.getResponse() as any).details.problems.length).toBeGreaterThanOrEqual(2);
    expect(p.scratchCampaign.create).not.toHaveBeenCalled();
    await expect(
      svc(p).createCampaign(user, { code: 'PL25', name: 'x', startDate: '2026-12-31', endDate: '2026-12-01', cardPrefix: 'PL' }),
    ).rejects.toThrow(/before the start/);
  });

  it('"Hide the tier" ON: a template using the club variable is refused (listed with the reason); OFF ⇒ allowed past this rule', async () => {
    const settings = { whatsapp: { link: { templateName: 'sc_link', bodyVars: ['club', 'link'] } } };
    const on = makePrisma({}) as any;
    on.client = { findUnique: jest.fn(async () => ({ features: { scratchCards: true, scratchHideTier: true } })) };
    const e = (await errorText(
      svc(on).createCampaign(user, { code: 'PL25', name: 'x', startDate: '2026-12-01', endDate: '2026-12-31', cardPrefix: 'PL', settings }),
    )) as UnprocessableEntityException;
    expect(e).toBeInstanceOf(UnprocessableEntityException);
    expect(JSON.stringify((e.getResponse() as any).details.problems)).toMatch(/club \(tier\) variable/);
    expect(on.scratchCampaign.create).not.toHaveBeenCalled();
    const off = makePrisma({}) as any;
    off.client = { findUnique: jest.fn(async () => ({ features: { scratchCards: true } })) };
    const r = await svc(off).createCampaign(user, { code: 'PL25', name: 'x', startDate: '2026-12-01', endDate: '2026-12-31', cardPrefix: 'PL', settings }).catch((x) => x);
    expect(JSON.stringify(r?.getResponse?.() ?? r)).not.toMatch(/club \(tier\) variable/);
  });

  it('create: duplicate code ⇒ 409 with a clear message', async () => {
    const p = makePrisma({});
    p.scratchCampaign.create.mockRejectedValueOnce(new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'x' }));
    await expect(
      svc(p).createCampaign(user, { code: 'PL25', name: 'x', startDate: '2026-12-01', endDate: '2026-12-31', cardPrefix: 'PL' }),
    ).rejects.toThrow(ConflictException);
  });

  it('update: card prefix + code are immutable once cards exist', async () => {
    const p = makePrisma({ campaign: campaign(), cardCount: 5 });
    const e = (await errorText(svc(p).updateCampaign(user, 'c1', { cardPrefix: 'PX', code: 'PX1' }, 'https://x'))) as UnprocessableEntityException;
    const msg = (e.getResponse() as any).message;
    expect(msg).toMatch(/prefix/);
    expect(msg).toMatch(/code/);
    expect(p.scratchCampaign.update).not.toHaveBeenCalled();
  });

  it('update: locks the campaign row FOR UPDATE first', async () => {
    const p = makePrisma({ campaign: campaign() });
    await svc(p).updateCampaign(user, 'c1', { name: 'New' }, 'https://x');
    const sql = (p.$queryRaw.mock.calls[0][0] as TemplateStringsArray).join('?');
    expect(sql).toMatch(/FROM scratch_campaigns .*FOR UPDATE/);
  });

  it('update: a switched-ON campaign cannot lose a required setting (e.g. the OTP template)', async () => {
    const p = makePrisma({ campaign: campaign({ redemptionOn: true, settings: READY_SETTINGS }) });
    const { otp: _drop, ...noOtp } = READY_SETTINGS;
    await expect(svc(p).updateCampaign(user, 'c1', { settings: noOtp }, 'https://x')).rejects.toThrow(/switch it off first.*OTP template/);
  });

  it('update: format change requires samples that match', async () => {
    const p = makePrisma({ campaign: campaign() });
    await expect(svc(p).updateCampaign(user, 'c1', { outletIdPattern: '\\d{5}', outletIdSamples: ['ABCDE'] }, 'https://x')).rejects.toThrow(/ABCDE/);
  });

  describe('outlet-ID sample IDs are kept for the human format text (F-c)', () => {
    it('create stores the samples in settings.outletIdSamples and the format text never shows the regex', async () => {
      const p = makePrisma({});
      const v = await svc(p).createCampaign(user, {
        code: 'PL25', name: 'x', startDate: '2026-12-01', endDate: '2026-12-31', cardPrefix: 'PL',
        outletIdPattern: '(AB|CD)\\d{4}', outletIdSamples: [' AB1234 ', 'CD9876'],
      });
      expect(p.scratchCampaign.create.mock.calls[0][0].data.settings.outletIdSamples).toEqual(['AB1234', 'CD9876']);
      expect(v.outletIdFormatText).toBe('e.g. AB1234, CD9876');
    });

    it('the preset reads "5–10 digits"', async () => {
      const p = makePrisma({ campaign: campaign({ outletIdPattern: '\\d{5,10}' }) });
      const r = await svc(p).getCampaign('pladisindia', 'c1', 'https://x');
      expect(r.campaign.outletIdFormatText).toBe('5–10 digits');
    });

    it('a settings-only save keeps the stored samples (a client copy is ignored)', async () => {
      const p = makePrisma({ campaign: campaign({ outletIdPattern: '(AB|CD)\\d{4}', settings: { outletIdSamples: ['AB1234'] } }) });
      await svc(p).updateCampaign(user, 'c1', { settings: { productLabel: 'Biscuits', outletIdSamples: ['HACK'] } as never }, 'https://x');
      expect(p.scratchCampaign.update.mock.calls[0][0].data.settings).toEqual({ productLabel: 'Biscuits', outletIdSamples: ['AB1234'] });
    });

    it('a format save replaces the samples; clearing the pattern drops them', async () => {
      const p = makePrisma({ campaign: campaign({ outletIdPattern: '(AB|CD)\\d{4}', settings: { productLabel: 'B', outletIdSamples: ['AB1234'] } }) });
      await svc(p).updateCampaign(user, 'c1', { outletIdPattern: '(XY)\\d{2}', outletIdSamples: ['XY12'] }, 'https://x');
      expect(p.scratchCampaign.update.mock.calls[0][0].data.settings).toEqual({ productLabel: 'B', outletIdSamples: ['XY12'] });
      await svc(p).updateCampaign(user, 'c1', { outletIdPattern: null }, 'https://x');
      expect(p.scratchCampaign.update.mock.calls[1][0].data.settings).toEqual({ productLabel: 'B' });
    });
  });
});

describe('ScratchSetupService — switch (§5.1 switch-on checks)', () => {
  beforeAll(() => {
    process.env.TENANT_LINK_ENV = 'production';
  });
  afterAll(() => {
    delete process.env.TENANT_LINK_ENV;
  });

  it('refuses switch-on listing everything missing (settings, clubs)', async () => {
    const p = makePrisma({ campaign: campaign(), clubs: [] });
    const e = (await errorText(svc(p).switchCampaign(user, 'c1', true, 'https://x'))) as UnprocessableEntityException;
    const problems: string[] = (e.getResponse() as any).details.problems;
    expect(problems.join(' ')).toMatch(/OTP template/);
    expect(problems.join(' ')).toMatch(/Add at least one club/);
    expect(p.scratchCampaign.update).not.toHaveBeenCalled();
  });

  it('refuses when a club has no cards', async () => {
    const p = makePrisma({ campaign: campaign({ settings: READY_SETTINGS }), clubs: [club()] });
    await expect(svc(p).switchCampaign(user, 'c1', true, 'https://x')).rejects.toThrow(/has no cards yet/);
  });

  it('refuses when the link prefix is not the DLT-registered one (staging host vs prod prefix)', async () => {
    process.env.TENANT_LINK_ENV = 'staging';
    const p = makePrisma({ campaign: campaign({ settings: READY_SETTINGS }), clubs: [club({ hasCards: true })] });
    await expect(svc(p).switchCampaign(user, 'c1', true, 'https://x')).rejects.toThrow(/uat-pladisindia/);
    process.env.TENANT_LINK_ENV = 'production';
  });

  it('switches on when ready, audits, and returns warnings', async () => {
    const p = makePrisma({ campaign: campaign({ settings: READY_SETTINGS }), clubs: [club({ hasCards: true })] });
    const r = await svc(p).switchCampaign(user, 'c1', true, 'https://x');
    expect(r.changed).toBe(true);
    expect(p.scratchCampaign.update).toHaveBeenCalledWith({ where: { id: 'c1' }, data: { redemptionOn: true } });
    expect(p.auditLog.create).toHaveBeenCalled();
    expect((p.$queryRaw.mock.calls[0][0] as TemplateStringsArray).join('?')).toMatch(/FOR UPDATE/);
  });

  it('switch-off always works, no checks', async () => {
    const p = makePrisma({ campaign: campaign({ redemptionOn: true }), clubs: [] });
    const r = await svc(p).switchCampaign(user, 'c1', false, 'https://x');
    expect(r.changed).toBe(true);
  });
});

describe('ScratchSetupService — clubs + bands (M7 identity lock, in-place bands)', () => {
  it('create refuses a cap over 6 / bad bands / ladder conflicts with every reason', async () => {
    const p = makePrisma({ campaign: campaign(), clubs: [club()] });
    await expect(
      svc(p).createClub(user, 'c1', { name: 'silver', sortOrder: 1, minCases: 10, capPerOutlet: 3, bands: [{ minCases: 12, cards: 1 }] }),
    ).rejects.toThrow(/named.*same minimum cases|same minimum cases|sort order/);
  });

  it('create writes club + bands with the tenant id', async () => {
    const p = makePrisma({ campaign: campaign(), clubs: [club()] });
    await svc(p).createClub(user, 'c1', { name: 'Gold', sortOrder: 2, minCases: 25, capPerOutlet: 6, bands: [{ minCases: 25, cards: 3 }, { minCases: 50, cards: 6 }] });
    const data = p.scratchClub.create.mock.calls[0][0].data;
    expect(data.clientId).toBe('pladisindia');
    expect(data.bands.create.every((b: any) => b.clientId === 'pladisindia')).toBe(true);
  });

  it('a club WITH cards: name / sortOrder / minCases locked (409), cap still editable', async () => {
    const p = makePrisma({ campaign: campaign(), clubs: [club({ hasCards: true })] });
    await expect(svc(p).updateClub(user, 'k1', { minCases: 12 })).rejects.toBeInstanceOf(ConflictException);
    await expect(svc(p).updateClub(user, 'k1', { name: 'Platinum' })).rejects.toThrow(/name/);
    p.scratchOutlet.findMany.mockResolvedValueOnce([{ outletCode: 'O1', cardsIssued: 3 }]);
    const r = await svc(p).updateClub(user, 'k1', { capPerOutlet: 2 });
    expect(r.outletsOverCap).toEqual([{ outletCode: 'O1', cardsIssued: 3 }]);
  });

  it('lowering the cap below a band is refused by the band rule', async () => {
    const p = makePrisma({ campaign: campaign(), clubs: [club()] });
    await expect(svc(p).updateClub(user, 'k1', { capPerOutlet: 1 })).rejects.toThrow(/between 1 and 1/);
  });

  it('changing the club minimum (no cards) moves the first band with it', async () => {
    const p = makePrisma({ campaign: campaign(), clubs: [club()] });
    const r = await svc(p).updateClub(user, 'k1', { minCases: 12 });
    expect(r.firstBandMoved).toBe('12');
    expect(p.scratchBand.update).toHaveBeenCalledWith({ where: { id: 'b1' }, data: { minCases: new Prisma.Decimal('12.00') } });
  });

  it('delete is refused while the club has cards or outlets', async () => {
    await expect(svc(makePrisma({ campaign: campaign(), clubs: [club({ hasCards: true })] })).deleteClub(user, 'k1')).rejects.toThrow(/has cards/);
    await expect(svc(makePrisma({ campaign: campaign(), clubs: [club()], moveCount: 1 })).deleteClub(user, 'k1')).rejects.toThrow(/allocated before, so it cannot be deleted/);
    await expect(svc(makePrisma({ campaign: campaign(), clubs: [club()], outletCount: 2 })).deleteClub(user, 'k1')).rejects.toThrow(/2 outlet/);
    const p = makePrisma({ campaign: campaign(), clubs: [club()] });
    await svc(p).deleteClub(user, 'k1');
    expect(p.scratchClub.delete).toHaveBeenCalledWith({ where: { id: 'k1' } });
  });

  it('club of another tenant ⇒ 404', async () => {
    const p = makePrisma({ campaign: campaign(), clubs: [club({ clientId: 'deoleo' })] });
    await expect(svc(p).updateClub(user, 'k1', { capPerOutlet: 2 })).rejects.toBeInstanceOf(NotFoundException);
  });

  it('bands: add / change / remove re-validate the whole list (also allowed when the club has cards)', async () => {
    const p = makePrisma({ campaign: campaign(), clubs: [club({ hasCards: true })] });
    await svc(p).addBand(user, 'k1', { minCases: 30, cards: 3 });
    expect(p.scratchBand.create).toHaveBeenCalled();
    await expect(svc(p).addBand(user, 'k1', { minCases: 30, cards: 1 })).rejects.toThrow(/fewer cards/);
    await expect(svc(p).deleteBand(user, 'b1')).rejects.toThrow(/first band/i);
    await svc(p).updateBand(user, 'b2', { cards: 3 });
    expect(p.scratchBand.update).toHaveBeenCalled();
    expect(p.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ entityType: 'ScratchBand' }) }));
  });

  it('band of another tenant ⇒ 404', async () => {
    const p = makePrisma({ campaign: campaign(), clubs: [club()] });
    p.scratchBand.findFirst.mockResolvedValueOnce(null);
    await expect(svc(p).deleteBand(user, 'b1')).rejects.toBeInstanceOf(NotFoundException);
  });
});
