import { BadRequestException, ConflictException, UnprocessableEntityException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { MEASURE_LOCKED_MESSAGE, ScratchSetupService } from './scratch-setup.service';
import { parseCampaignSettings } from './campaign-settings';
import { readThreshold, thresholdLabel, unreachableBandWarnings, validateBands } from './club-rules';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateScratchClubDto, ScratchBandDto, UpdateScratchClubDto } from './dto/scratch-setup.dto';
import { VALUE_TOO_LARGE_MESSAGE } from '../measure';

/** The campaign MEASURE in setup (scratch/measure.ts, owner 2026-12-17): create / update / lock / thresholds. */

const user = { sub: 'gifsy-1', role: 'GIFSY_ADMIN', clientId: 'pladisindia', assumed: true, phone: '', name: '' };
const D = (n: number) => new Prisma.Decimal(n);
const DAY = 86_400_000;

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
    minCases: D(10000),
    capPerOutlet: 3,
    hasCards: false,
    createdAt: new Date(),
    updatedAt: new Date(),
    bands: [{ id: 'b1', clientId: 'pladisindia', clubId: 'k1', minCases: D(10000), cards: 1, createdAt: new Date(), updatedAt: new Date() }],
    ...over,
  };
}

function makePrisma(state: { campaign?: ReturnType<typeof campaign>; clubs?: ReturnType<typeof club>[]; cardCount?: number }) {
  const p: Record<string, any> = {
    $queryRaw: jest.fn(async () => []),
    auditLog: { create: jest.fn(async () => ({})) },
    clientDomain: { findMany: jest.fn(async () => [{ domain: 'pladisindia.gifsy.in', isPrimary: true }]) },
    client: { findUnique: jest.fn(async () => ({ features: {} })) },
    scratchCampaign: {
      findFirst: jest.fn(async ({ where }: any) => (state.campaign && where.id === state.campaign.id && where.clientId === state.campaign.clientId ? state.campaign : null)),
      findMany: jest.fn(async () => (state.campaign ? [{ ...state.campaign, _count: { clubs: 1, cards: 0 } }] : [])),
      create: jest.fn(async ({ data }: any) => campaign({ ...data, id: 'new' })),
      update: jest.fn(async ({ data }: any) => ({ ...state.campaign, ...data })),
    },
    scratchClub: {
      findMany: jest.fn(async () => state.clubs ?? []),
      count: jest.fn(async () => (state.clubs ?? []).length),
      findFirst: jest.fn(async ({ where }: any) => (state.clubs ?? []).find((k) => k.id === where.id && k.clientId === where.clientId) ?? null),
      findFirstOrThrow: jest.fn(async ({ where }: any) => (state.clubs ?? []).find((k) => k.id === where.id)),
      create: jest.fn(async ({ data }: any) => club({ ...data, id: 'knew', bands: data.bands.create.map((b: any, i: number) => ({ ...b, id: `nb${i}` })) })),
      update: jest.fn(async ({ where, data }: any) => ({ ...(state.clubs ?? []).find((k) => k.id === where.id), ...data })),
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
    scratchOutlet: { findMany: jest.fn(async () => []), count: jest.fn(async () => 0) },
    scratchDenomination: { findMany: jest.fn(async () => []) },
  };
  p.$transaction = jest.fn(async (fn: (tx: unknown) => unknown) => fn(p));
  return p;
}

const svc = (p: unknown) => new ScratchSetupService(p as never);
const NEW = { code: 'PL25', name: 'Pladis', startDate: '2026-12-01', endDate: '2026-12-31', cardPrefix: 'PL' };

describe('campaign measure — create / read', () => {
  beforeAll(() => {
    process.env.TENANT_LINK_ENV = 'production';
  });
  afterAll(() => {
    delete process.env.TENANT_LINK_ENV;
  });

  it('create with VALUE_INR stores settings.measure and returns measure', async () => {
    const p = makePrisma({});
    const v = await svc(p).createCampaign(user, { ...NEW, measure: 'VALUE_INR' });
    expect(p.scratchCampaign.create.mock.calls[0][0].data.settings).toMatchObject({ measure: 'VALUE_INR' });
    expect(v.measure).toBe('VALUE_INR');
  });

  it('create without a measure (or CASES) stores NO key — byte-identical to every older campaign', async () => {
    for (const measure of [undefined, 'CASES' as const]) {
      const p = makePrisma({});
      const v = await svc(p).createCampaign(user, { ...NEW, ...(measure ? { measure } : {}) });
      expect(p.scratchCampaign.create.mock.calls[0][0].data.settings).not.toHaveProperty('measure');
      expect(v.measure).toBe('CASES');
    }
  });

  it('a measure inside `settings` is ignored on create (server-owned)', async () => {
    const p = makePrisma({});
    const v = await svc(p).createCampaign(user, { ...NEW, settings: { measure: 'VALUE_INR' } });
    expect(v.measure).toBe('CASES');
  });

  it('list + detail return measure; detail says measureLocked once cards exist', async () => {
    const p = makePrisma({ campaign: campaign({ settings: { measure: 'VALUE_INR' } }), cardCount: 12 });
    const list = await svc(p).listCampaigns('pladisindia');
    expect(list[0].measure).toBe('VALUE_INR');
    const d = await svc(p).getCampaign('pladisindia', 'c1', 'https://x');
    expect(d.campaign.measure).toBe('VALUE_INR');
    expect(d.measureLocked).toBe(true);
    const p0 = makePrisma({ campaign: campaign(), cardCount: 0 });
    const d0 = await svc(p0).getCampaign('pladisindia', 'c1', 'https://x');
    expect(d0.campaign.measure).toBe('CASES');
    expect(d0.measureLocked).toBe(false);
  });
});

describe('campaign measure — update + lock', () => {
  it('no cards: CASES → VALUE_INR is saved (audited) and the response says so', async () => {
    const p = makePrisma({ campaign: campaign(), cardCount: 0 });
    const v = await svc(p).updateCampaign(user, 'c1', { measure: 'VALUE_INR' }, 'https://x');
    expect(p.scratchCampaign.update.mock.calls[0][0].data.settings).toMatchObject({ measure: 'VALUE_INR' });
    expect(v.measure).toBe('VALUE_INR');
    expect(p.auditLog.create.mock.calls[0][0].data.metadata).toMatchObject({ measureFrom: 'CASES', measureTo: 'VALUE_INR' });
  });

  it('no cards but clubs exist: a LOUD warning that the minimums are now read as rupees', async () => {
    const p = makePrisma({ campaign: campaign(), cardCount: 0, clubs: [club()] });
    const v = (await svc(p).updateCampaign(user, 'c1', { measure: 'VALUE_INR' }, 'https://x')) as { warnings?: string[] };
    expect(v.warnings?.[0]).toMatch(/now read as rupees/);
  });

  it('cards exist: changing the measure ⇒ 409 with the plain message, nothing saved', async () => {
    const p = makePrisma({ campaign: campaign(), cardCount: 3 });
    const e = await svc(p).updateCampaign(user, 'c1', { measure: 'VALUE_INR' }, 'https://x').catch((x) => x);
    expect(e).toBeInstanceOf(ConflictException);
    expect(e.message).toBe(MEASURE_LOCKED_MESSAGE);
    expect(MEASURE_LOCKED_MESSAGE).toBe("The measure can't be changed once cards exist for this campaign.");
    expect(p.scratchCampaign.update).not.toHaveBeenCalled();
  });

  it('cards exist: the SAME measure is a no-op (not an error) — also for absent ⇒ CASES', async () => {
    const p = makePrisma({ campaign: campaign({ settings: { measure: 'VALUE_INR' } }), cardCount: 3 });
    const v = await svc(p).updateCampaign(user, 'c1', { measure: 'VALUE_INR', name: 'Renamed' }, 'https://x');
    expect(v.measure).toBe('VALUE_INR');
    const p2 = makePrisma({ campaign: campaign(), cardCount: 3 });
    const v2 = await svc(p2).updateCampaign(user, 'c1', { measure: 'CASES' }, 'https://x');
    expect(v2.measure).toBe('CASES');
    expect(p2.scratchCampaign.update.mock.calls[0][0].data).not.toHaveProperty('settings');
  });

  it('a settings save keeps the stored measure (the templates page echoes settings without / with a stale measure)', async () => {
    const p = makePrisma({ campaign: campaign({ settings: { measure: 'VALUE_INR', productLabel: 'Old' } }), cardCount: 3 });
    await svc(p).updateCampaign(user, 'c1', { settings: { productLabel: 'New' } }, 'https://x');
    expect(p.scratchCampaign.update.mock.calls[0][0].data.settings).toEqual({ productLabel: 'New', measure: 'VALUE_INR' });
    const p2 = makePrisma({ campaign: campaign({ settings: { measure: 'VALUE_INR' } }), cardCount: 3 });
    await svc(p2).updateCampaign(user, 'c1', { settings: { productLabel: 'New', measure: 'CASES' } }, 'https://x');
    expect(p2.scratchCampaign.update.mock.calls[0][0].data.settings).toEqual({ productLabel: 'New', measure: 'VALUE_INR' });
  });

  it('parseCampaignSettings accepts (and drops) an echoed measure — never "unknown key"', () => {
    const r = parseCampaignSettings({ productLabel: 'x', measure: 'VALUE_INR' });
    expect(r.errors).toEqual([]);
    expect(r.settings).not.toHaveProperty('measure');
  });
});

describe('club / band thresholds follow the measure', () => {
  it('VALUE_INR club: "1,00,000" / "₹ 25,000.50" accepted and stored as numbers', async () => {
    const p = makePrisma({ campaign: campaign({ settings: { measure: 'VALUE_INR' } }) });
    await svc(p).createClub(user, 'c1', { name: 'Gold', sortOrder: 1, minCases: '1,00,000', capPerOutlet: 6, bands: [{ minCases: '₹1,00,000', cards: 1 }, { minCases: '₹ 2,50,000.50', cards: 3 }] });
    const data = p.scratchClub.create.mock.calls[0][0].data;
    expect(data.minCases.toString()).toBe('100000');
    expect(data.bands.create.map((b: any) => b.minCases.toString())).toEqual(['100000', '250000.5']);
  });

  it('VALUE_INR club: junk ⇒ 422 in rupee words', async () => {
    const p = makePrisma({ campaign: campaign({ settings: { measure: 'VALUE_INR' } }) });
    const e = await svc(p).createClub(user, 'c1', { name: 'Gold', sortOrder: 1, minCases: 'lots', capPerOutlet: 6, bands: [{ minCases: 1000, cards: 1 }] }).catch((x) => x);
    expect(e).toBeInstanceOf(UnprocessableEntityException);
    expect(e.message).toMatch(/Club minimum purchase value must be an amount in rupees/);
  });

  it('CASES club: a comma string is refused EXACTLY as before (the old IsNumber 400); a plain numeric string still works', async () => {
    const p = makePrisma({ campaign: campaign() });
    const e = await svc(p).createClub(user, 'c1', { name: 'Gold', sortOrder: 1, minCases: '1,000', capPerOutlet: 6, bands: [{ minCases: '₹5', cards: 1 }] }).catch((x) => x);
    expect(e).toBeInstanceOf(BadRequestException);
    expect(e.getResponse()).toEqual({
      statusCode: 400,
      error: 'Bad Request',
      message: ['minCases must be a number conforming to the specified constraints', 'bands.0.minCases must be a number conforming to the specified constraints'],
    });
    expect(e.message).not.toMatch(/rupee|₹/);
    expect(p.scratchClub.create).not.toHaveBeenCalled();
    const p2 = makePrisma({ campaign: campaign() });
    await svc(p2).createClub(user, 'c1', { name: 'Gold', sortOrder: 1, minCases: '10', capPerOutlet: 6, bands: [{ minCases: 10, cards: 1 }] });
    expect(p2.scratchClub.create.mock.calls[0][0].data.minCases.toString()).toBe('10');
  });

  it('VALUE_INR addBand: typed amount accepted; a bad band message says ₹, not cases', async () => {
    const p = makePrisma({ campaign: campaign({ settings: { measure: 'VALUE_INR' } }), clubs: [club()] });
    await svc(p).addBand(user, 'k1', { minCases: '₹20,000', cards: 2 });
    expect(p.scratchBand.create.mock.calls[0][0].data.minCases.toString()).toBe('20000');
    const p2 = makePrisma({ campaign: campaign({ settings: { measure: 'VALUE_INR' } }), clubs: [club()] });
    const e = await svc(p2).addBand(user, 'k1', { minCases: '20,000', cards: 9 }).catch((x) => x);
    expect(e.message).toMatch(/The band at ₹20,000 gives 9 cards/);
    expect(e.message).not.toMatch(/cases/);
  });

  it('VALUE_INR club with cards: the locked-minimum refusal says "minimum purchase value"', async () => {
    const p = makePrisma({ campaign: campaign({ settings: { measure: 'VALUE_INR' } }), clubs: [club({ hasCards: true })] });
    await expect(svc(p).updateClub(user, 'k1', { minCases: '15,000' })).rejects.toThrow(/minimum purchase value cannot change/);
  });

  it('club-rules pure wording: CASES unchanged, VALUE_INR in ₹', () => {
    expect(thresholdLabel('club')).toBe('Club minimum cases');
    expect(thresholdLabel('band', 'VALUE_INR')).toBe('Band minimum purchase value');
    expect(readThreshold('1,00,000', 'x', 'VALUE_INR')).toEqual({ value: 100000 });
    expect(readThreshold('1,00,000', 'x', 'CASES')).toEqual({ error: 'minCases must be a number conforming to the specified constraints', badRequest: true });
    expect(validateBands({ minCases: 10, capPerOutlet: 3 }, [{ minCases: 12, cards: 1 }])).toEqual([
      "The first band must start at the club's minimum cases (10), not 12.",
    ]);
    expect(validateBands({ minCases: 10000, capPerOutlet: 3 }, [{ minCases: 12000, cards: 1 }], 'VALUE_INR')).toEqual([
      "The first band must start at the club's minimum purchase value (₹10,000), not ₹12,000.",
    ]);
    expect(
      unreachableBandWarnings(
        [
          { name: 'Silver', minCases: 10000, bands: [{ minCases: 10000, cards: 1 }, { minCases: 100000, cards: 2 }] },
          { name: 'Gold', minCases: 100000, bands: [{ minCases: 100000, cards: 3 }] },
        ],
        'VALUE_INR',
      ),
    ).toEqual(['Club "Silver": the band at ₹1,00,000 can never be reached — at ₹1,00,000 an outlet is in club "Gold".']);
  });
});

describe('CASES thresholds behave EXACTLY as before the measure (old @IsNumber + enableImplicitConversion)', () => {
  /** The global ValidationPipe's options (api/src/main.ts) applied to a body → the flattened error messages. */
  async function pipe<T extends object>(cls: new () => T, body: unknown): Promise<string[]> {
    const inst = plainToInstance(cls, body, { enableImplicitConversion: true });
    const errs = await validate(inst as object, { whitelist: true, forbidNonWhitelisted: true });
    const out: string[] = [];
    const walk = (es: typeof errs, prefix: string) =>
      es.forEach((e) => {
        Object.values(e.constraints ?? {}).forEach((m) => out.push(`${prefix}${m}`));
        walk(e.children ?? [], `${prefix}${e.property}.`);
      });
    walk(errs, '');
    return out;
  }

  it('readThreshold CASES: Number() semantics — "" → 0, "1e2" → 100, " 10 " → 10, true → 1, "abc" → the old 400 text', () => {
    expect(readThreshold('', 'Club minimum cases')).toEqual({ value: 0 });
    expect(readThreshold('1e2', 'Club minimum cases')).toEqual({ value: 100 });
    expect(readThreshold(' 10 ', 'Club minimum cases')).toEqual({ value: 10 });
    expect(readThreshold(true, 'Club minimum cases')).toEqual({ value: 1 });
    expect(readThreshold(false, 'Club minimum cases')).toEqual({ value: 0 });
    expect(readThreshold('abc', 'Band minimum cases', 'CASES', 'bands.2.minCases')).toEqual({
      error: 'bands.2.minCases must be a number conforming to the specified constraints',
      badRequest: true,
    });
    expect(readThreshold('Infinity', 'x')).toMatchObject({ badRequest: true });
    expect(readThreshold(null, 'Club minimum cases')).toEqual({ error: 'Club minimum cases must be a number.' });
  });

  it('service CASES: "" / "1e2" / true are stored as 0 / 100 / 1 — the values the old implicit conversion gave', async () => {
    const p = makePrisma({ campaign: campaign() });
    await svc(p).createClub(user, 'c1', { name: 'Gold', sortOrder: 1, minCases: '1e2', capPerOutlet: 6, bands: [{ minCases: '100', cards: 1 }] });
    expect(p.scratchClub.create.mock.calls[0][0].data.minCases.toString()).toBe('100');
    const p2 = makePrisma({ campaign: campaign() });
    await svc(p2).createClub(user, 'c1', { name: 'Gold', sortOrder: 1, minCases: '', capPerOutlet: 6, bands: [{ minCases: false as never, cards: 1 }] });
    expect(p2.scratchClub.create.mock.calls[0][0].data.minCases.toString()).toBe('0');
    const p3 = makePrisma({ campaign: campaign() });
    await svc(p3).createClub(user, 'c1', { name: 'Gold', sortOrder: 1, minCases: true as never, capPerOutlet: 6, bands: [{ minCases: '1', cards: 1 }] });
    expect(p3.scratchClub.create.mock.calls[0][0].data.minCases.toString()).toBe('1');
  });

  it('service CASES: addBand "abc" ⇒ the old 400 body, never rupee wording', async () => {
    const p = makePrisma({ campaign: campaign(), clubs: [club()] });
    const e = await svc(p).addBand(user, 'k1', { minCases: 'abc', cards: 2 }).catch((x) => x);
    expect(e).toBeInstanceOf(BadRequestException);
    expect((e.getResponse() as any).message).toEqual(['minCases must be a number conforming to the specified constraints']);
  });

  it('DTO: numbers / strings / booleans pass; null, arrays, objects, missing ⇒ the old IsNumber message (nested path kept)', async () => {
    const ok = { name: 'Gold', sortOrder: 1, capPerOutlet: 6 };
    expect(await pipe(CreateScratchClubDto, { ...ok, minCases: '1,00,000', bands: [{ minCases: true, cards: 1 }] })).toEqual([]);
    expect(await pipe(CreateScratchClubDto, { ...ok, minCases: 10, bands: [{ minCases: '', cards: 1 }] })).toEqual([]);
    expect(await pipe(CreateScratchClubDto, { ...ok, minCases: null, bands: [{ minCases: [5], cards: 1 }] })).toEqual([
      'minCases must be a number conforming to the specified constraints',
      'bands.0.minCases must be a number conforming to the specified constraints',
    ]);
    expect(await pipe(ScratchBandDto, { cards: 1 })).toEqual(['minCases must be a number conforming to the specified constraints']);
    expect(await pipe(ScratchBandDto, { minCases: {}, cards: 1 })).toEqual(['minCases must be a number conforming to the specified constraints']);
    expect(await pipe(UpdateScratchClubDto, { minCases: null })).toEqual([]); // optional: null skipped, as before
    // a string is never converted by the pipe any more — the service reads it in the campaign's measure
    const inst = plainToInstance(ScratchBandDto, { minCases: '1,00,000', cards: 1 }, { enableImplicitConversion: true });
    expect(inst.minCases).toBe('1,00,000');
  });
});

describe('VALUE_INR thresholds: empty is refused, too-large passes through', () => {
  it('empty / whitespace / symbol-only ⇒ refused with a clear message (never ₹0); a deliberate 0 / "0" stays allowed', () => {
    for (const v of ['', '   ', '₹', 'Rs', 'Rs.', 'INR', ' ₹ ', null]) {
      expect(readThreshold(v, 'Club minimum purchase value', 'VALUE_INR')).toEqual({ error: 'Enter the club minimum purchase value in rupees, e.g. 1,00,000.' });
    }
    expect(readThreshold('0', 'x', 'VALUE_INR')).toEqual({ value: 0 });
    expect(readThreshold('₹0', 'x', 'VALUE_INR')).toEqual({ value: 0 });
    expect(readThreshold(0, 'x', 'VALUE_INR')).toEqual({ value: 0 });
    expect(readThreshold(true, 'Band minimum purchase value', 'VALUE_INR')).toEqual({
      error: 'Band minimum purchase value must be an amount in rupees (up to 2 decimals), e.g. 1,00,000.',
    });
  });

  it('9+ integer digits ⇒ parseRupees\' VALUE_TOO_LARGE_MESSAGE, not the generic format message', () => {
    expect(readThreshold('₹ 1,00,00,00,000', 'x', 'VALUE_INR')).toEqual({ error: VALUE_TOO_LARGE_MESSAGE });
  });

  it('service: an empty club minimum ⇒ 422 "Enter the club minimum purchase value…", nothing created', async () => {
    const p = makePrisma({ campaign: campaign({ settings: { measure: 'VALUE_INR' } }) });
    const e = await svc(p).createClub(user, 'c1', { name: 'Gold', sortOrder: 1, minCases: '₹', capPerOutlet: 6, bands: [{ minCases: ' ', cards: 1 }] }).catch((x) => x);
    expect(e).toBeInstanceOf(UnprocessableEntityException);
    expect((e.getResponse() as any).details.problems).toEqual([
      'Enter the club minimum purchase value in rupees, e.g. 1,00,000.',
      'Enter the band minimum purchase value in rupees, e.g. 1,00,000.',
    ]);
    expect(p.scratchClub.create).not.toHaveBeenCalled();
    const p2 = makePrisma({ campaign: campaign({ settings: { measure: 'VALUE_INR' } }), clubs: [club()] });
    const e2 = await svc(p2).addBand(user, 'k1', { minCases: 'Rs', cards: 2 }).catch((x) => x);
    expect(e2.message).toBe('Band not saved: Enter the band minimum purchase value in rupees, e.g. 1,00,000.');
  });
});
