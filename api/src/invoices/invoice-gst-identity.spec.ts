/**
 * KYC-GOV-REGISTRATION-DESIGN.md §9.2 — the invoice GST identity resolver (Lane D, MONEY PATH; owner D1/D1b/D2/D3 +
 * audit fixes A/B/C, 2026-11-28), plus §11.4-9: a payout-cancellation re-issue (payout-cancel.ts, unchanged) keeps the
 * GROUP GSTIN + source keys and its GST.
 */
import { Logger } from '@nestjs/common';
import {
  GST_STATE_NAMES,
  createInvoiceGstResolver,
  gstSourceSnapshotKeys,
  maskGstin,
  needsGroupGstin,
  placeOfSupplyFor,
  recordInvoiceGstFlags,
  resolveInvoiceGstIdentity,
  type GroupGstinCache,
} from './invoice-gst-identity';
import { applyCancellation } from '../credits/payout-cancel';

const GSTIN = '19ABCDE1234F1Z5'; // PAN ABCDE1234F

type Member = { id: string; gstNumber: string | null; gstRegistrationType?: string | null; kycSubmissions?: { approvedAt: Date }[] };
const typed = (id: string, gstNumber: string, t: string | null = 'REGULAR', approvedAt = '2026-01-01'): Member => ({
  id, gstNumber, gstRegistrationType: t, kycSubmissions: [{ approvedAt: new Date(approvedAt) }],
});
function db(opts: { parent?: { id: string; gstNumber: string | null; partnerCode?: string; gstRegistrationType?: string | null } | null; members?: Member[]; flagOn?: boolean; earlier?: unknown } = {}) {
  return {
    channelPartner: {
      findFirst: jest.fn(async (_a?: any) => opts.parent ?? null),
      findMany: jest.fn(async (_a?: any) => opts.members ?? []),
    },
    client: { findUnique: jest.fn(async (_a?: any): Promise<{ features: unknown }> => ({ features: opts.flagOn ? { kycGovRegistrationDoc: true } : null })) },
    autoInvoice: {
      findFirst: jest.fn(async (_a?: any) => null),
      // The freeze reads NON-VOID invoices of the outlet + month (per outlet, or batched via prefetchFreeze).
      findMany: jest.fn(async (a?: any) => {
        if (!opts.earlier) return [];
        const codes: string[] = typeof a?.where?.outletCode === 'string' ? [a.where.outletCode] : a?.where?.outletCode?.in ?? [];
        return codes.map((outletCode) => ({ outletCode, snapshot: opts.earlier }));
      }),
    },
  };
}
/** A parent-GSTIN group whose type was set Regular by an approved outlet holding it. */
const regGroup = (t = 'REGULAR') => ({ parent: { id: 'PP', gstNumber: GSTIN }, members: [typed('m1', GSTIN, t)] });
const partner = (over: Partial<{ gstNumber: string | null; gstRegistrationType: string | null; panNumber: string | null }> = {}) => ({
  gstNumber: null,
  gstRegistrationType: 'REGULAR',
  panNumber: 'ABCDE1234F',
  ...over,
});

describe('resolveInvoiceGstIdentity (§9.2 rules in order)', () => {
  let warn: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => warn.mockRestore());

  const resolve = (d: ReturnType<typeof db>, p: ReturnType<typeof partner>, featureOn = true, outletParentId: string | null = 'PARENT', cache: GroupGstinCache = new Map()) =>
    resolveInvoiceGstIdentity(d as never, { clientId: 'bajaj', featureOn, partner: p, outletParentId }, cache);

  it('1. flag OFF → the partner values exactly, OWN, no lookup', async () => {
    const d = db(regGroup());
    const p = partner({ gstNumber: '' });
    expect(await resolve(d, p, false)).toEqual({ gstNumber: '', gstRegistrationType: 'REGULAR', gstinSource: 'OWN', gstinSourcePartnerId: null, flagReason: null });
    expect(d.channelPartner.findFirst).not.toHaveBeenCalled();
  });

  it('2. own GSTIN → OWN (raw value kept), no lookup', async () => {
    const d = db(regGroup());
    expect(await resolve(d, partner({ gstNumber: '27ABCDE1234F1Z5' }))).toMatchObject({ gstNumber: '27ABCDE1234F1Z5', gstinSource: 'OWN', flagReason: null });
    expect(d.channelPartner.findFirst).not.toHaveBeenCalled();
  });

  it('3. no parent → NONE, no flag, no lookup', async () => {
    const d = db();
    expect(await resolve(d, partner(), true, null)).toMatchObject({ gstNumber: null, gstinSource: 'NONE', flagReason: null });
    expect(d.channelPartner.findFirst).not.toHaveBeenCalled();
  });

  it.each([[null], ['SOMETHING']])('4. registration type %s → NONE, no flag, no lookup', async (t) => {
    const d = db(regGroup());
    expect(await resolve(d, partner({ gstRegistrationType: t }))).toMatchObject({ gstNumber: null, gstinSource: 'NONE', flagReason: null });
    expect(d.channelPartner.findFirst).not.toHaveBeenCalled();
  });

  it('5. group without a valid GSTIN → NONE; flagged only for REGULAR (Composition / Unregistered lose nothing)', async () => {
    const reg = await resolve(db({ parent: null }), partner());
    expect(reg).toMatchObject({ gstNumber: null, gstRegistrationType: 'REGULAR', gstinSource: 'NONE', gstinSourcePartnerId: null });
    expect(reg.flagReason).toMatch(/group has no valid GSTIN/);
    expect((await resolve(db({ parent: null }), partner({ gstRegistrationType: 'COMPOSITE' }))).flagReason).toBeNull();
    expect((await resolve(db({ parent: null }), partner({ gstRegistrationType: 'UNREGISTERED' }))).flagReason).toBeNull();
  });

  it('6. group GSTIN PAN ≠ child PAN → NONE + warn; flagged (masked PANs) only for REGULAR', async () => {
    const r = await resolve(db(regGroup()), partner({ panNumber: 'PQRST6789K' }));
    expect(r).toMatchObject({ gstNumber: null, gstinSource: 'NONE' });
    expect(r.flagReason).toMatch(/PAN \(…789K\) does not match the PAN inside its group's GSTIN \(…234F\)/);
    expect(r.flagReason).not.toContain('PQRST6789K');
    expect(warn).toHaveBeenCalledTimes(1);
    expect((await resolve(db(regGroup()), partner({ panNumber: 'PQRST6789K', gstRegistrationType: 'COMPOSITE' }))).flagReason).toBeNull();
    expect((await resolve(db(regGroup()), partner({ panNumber: null }))).gstinSource).toBe('NONE');
  });

  it('7 (audit B). UNREGISTERED child, PAN matches, group HAS a GSTIN → NONE + "review its GST Registration Type" (masked GSTIN)', async () => {
    const r = await resolve(db(regGroup()), partner({ gstRegistrationType: 'UNREGISTERED' }));
    expect(r).toMatchObject({ gstNumber: null, gstRegistrationType: 'UNREGISTERED', gstinSource: 'NONE' });
    expect(r.flagReason).toBe('Outlet set to Unregistered but its group has GSTIN 19…F1Z5 — review its GST Registration Type');
  });

  it('8 (D2). group GSTIN with no registration type yet → NONE + "approve an outlet holding <masked GSTIN>" (REGULAR and COMPOSITE children)', async () => {
    for (const t of ['REGULAR', 'COMPOSITE']) {
      // Member-sourced GSTIN (no parent GSTIN) held by a member without a type → "approve an outlet holding …".
      const r = await resolve(db({ parent: null, members: [typed('m1', GSTIN, null)] }), partner({ gstRegistrationType: t }));
      expect(r).toMatchObject({ gstNumber: null, gstinSource: 'NONE' });
      expect(r.flagReason).toBe("Group GSTIN's registration type not set yet — approve an outlet holding 19…F1Z5");
    }
  });

  it('8 (owner 2026-11-28). PARENT-sourced GSTIN with no type (none on the parent, no typed member) → "Gifsy must set it on the parent"', async () => {
    const d = db({ parent: { id: 'PP', gstNumber: GSTIN, partnerCode: 'PAR-001', gstRegistrationType: null } as any, members: [] });
    const r = await resolve(d, partner());
    expect(r).toMatchObject({ gstNumber: null, gstinSource: 'NONE' });
    expect(r.flagReason).toBe("Parent PAR-001's GST Registration Type isn't set — Gifsy must set Regular/Composition on the parent");
    // Once Gifsy sets it on the parent, the group type follows the parent → invoiced on the parent GSTIN.
    const set = db({ parent: { id: 'PP', gstNumber: GSTIN, partnerCode: 'PAR-001', gstRegistrationType: 'REGULAR' } as any, members: [] });
    expect(await resolve(set, partner())).toMatchObject({ gstNumber: GSTIN, gstRegistrationType: 'REGULAR', gstinSource: 'GROUP', flagReason: null });
  });

  it('9 (A + D3). match → the group GSTIN with the GROUP type (child type ignored), GROUP + source + place of supply', async () => {
    expect(await resolve(db({ parent: { id: 'PP', gstNumber: ` ${GSTIN.toLowerCase()} ` }, members: [typed('m1', GSTIN, 'COMPOSITE')] }), partner({ panNumber: ' abcde1234f ' }))).toEqual({
      gstNumber: GSTIN,
      gstRegistrationType: 'COMPOSITE',
      gstinSource: 'GROUP',
      gstinSourcePartnerId: 'PP',
      flagReason: null,
      placeOfSupply: { stateCode: '19', state: 'West Bengal' },
    });
  });

  it('memoized per (tenant, parent): one lookup per parent per run; another tenant with the same parentId is looked up separately', async () => {
    const d = db(regGroup());
    const cache: GroupGstinCache = new Map();
    await resolve(d, partner(), true, 'PARENT', cache);
    await resolve(d, partner(), true, 'PARENT', cache);
    await resolve(d, partner(), true, 'OTHER', cache);
    await resolveInvoiceGstIdentity(d as never, { clientId: 'deoleo', featureOn: true, partner: partner(), outletParentId: 'PARENT' }, cache);
    expect(d.channelPartner.findFirst.mock.calls.map((c: any[]) => [c[0].where.clientId, c[0].where.id])).toEqual([
      ['bajaj', 'PARENT'],
      ['bajaj', 'OTHER'],
      ['deoleo', 'PARENT'],
    ]);
  });

  it('a null group result is memoized too', async () => {
    const d = db({ parent: null });
    const cache: GroupGstinCache = new Map();
    await resolve(d, partner(), true, 'PARENT', cache);
    await resolve(d, partner(), true, 'PARENT', cache);
    expect(d.channelPartner.findFirst).toHaveBeenCalledTimes(1);
    expect(d.channelPartner.findMany).toHaveBeenCalledTimes(1);
  });
});

describe('createInvoiceGstResolver (one per run) + D1b freeze', () => {
  it('reads the tenant flag at most ONCE, and only for a grouped outlet', async () => {
    const d = db({ ...regGroup(), flagOn: true });
    const r = createInvoiceGstResolver(d as never);
    await r('bajaj', partner({ gstNumber: GSTIN }), null);
    await r('bajaj', partner(), null);
    expect(d.client.findUnique).not.toHaveBeenCalled();
    expect((await r('bajaj', partner(), 'PARENT')).gstinSource).toBe('GROUP');
    expect((await r('bajaj', partner(), 'PARENT')).gstinSource).toBe('GROUP');
    expect(d.client.findUnique).toHaveBeenCalledTimes(1);
    expect(d.client.findUnique).toHaveBeenCalledWith({ where: { id: 'bajaj' }, select: { features: true } });
    expect(d.channelPartner.findFirst).toHaveBeenCalledTimes(1);
  });

  it('flag OFF (absent / false / null / non-boolean) → partner values, no group lookup, NO freeze read', async () => {
    for (const features of [null, {}, { kycGovRegistrationDoc: false }, { kycGovRegistrationDoc: 'true' }]) {
      const d = db({ ...regGroup(), earlier: { retailerGstin: '27ZZZZZ9999Z1Z5' } });
      d.client.findUnique.mockResolvedValue({ features } as never);
      const r = await createInvoiceGstResolver(d as never)('deoleo', partner(), 'PARENT', { outletCode: 'O1', period: '2026-05' });
      expect(r).toEqual({ gstNumber: null, gstRegistrationType: 'REGULAR', gstinSource: 'OWN', gstinSourcePartnerId: null, flagReason: null });
      expect(d.channelPartner.findFirst).not.toHaveBeenCalled();
      expect(d.autoInvoice.findMany).not.toHaveBeenCalled();
    }
  });

  it('D1b: a grouped outlet whose month is already invoiced reuses that invoice’s GSTIN / type / source / place of supply — even its OWN GSTIN now', async () => {
    const earlier = { retailerGstin: '27ABCDE1234F1Z5', gstRegistrationType: 'REGULAR', retailerGstinSource: 'GROUP', retailerGstinSourcePartnerId: 'OLD', placeOfSupplyStateCode: '27', placeOfSupply: 'Maharashtra' };
    const d = db({ ...regGroup(), flagOn: true, earlier });
    const r = createInvoiceGstResolver(d as never);
    expect(await r('bajaj', partner(), 'PARENT', { outletCode: 'O1', period: '2026-05' })).toEqual({
      gstNumber: '27ABCDE1234F1Z5', gstRegistrationType: 'REGULAR', gstinSource: 'GROUP', gstinSourcePartnerId: 'OLD', flagReason: null,
      placeOfSupply: { stateCode: '27', state: 'Maharashtra' },
    });
    expect(d.autoInvoice.findMany).toHaveBeenCalledWith({
      where: { clientId: 'bajaj', outletCode: 'O1', period: '2026-05', voidedAt: null }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: { outletCode: true, snapshot: true },
    });
    expect(d.channelPartner.findFirst).not.toHaveBeenCalled();
  });

  it.each([
    ['OWN-GSTIN', { retailerGstin: '29ABCDE1234F1Z5', gstRegistrationType: 'REGULAR' }],
    ['no-GSTIN (NONE)', { retailerGstin: null, gstRegistrationType: 'REGULAR' }],
    ['flagged', { retailerGstin: null, gstRegistrationType: 'REGULAR', retailerGstinFlag: 'why' }],
    ['GROUP but flagged', { retailerGstin: '27ABCDE1234F1Z5', retailerGstinSource: 'GROUP', retailerGstinFlag: 'why' }],
    ['GROUP with a malformed GSTIN', { retailerGstin: '27BAD', retailerGstinSource: 'GROUP' }],
  ])('round 2 items 1–2: a %s first invoice is NEVER frozen → resolved live (today’s group)', async (_l, earlier) => {
    const d = db({ ...regGroup(), flagOn: true, earlier });
    expect(await createInvoiceGstResolver(d as never)('bajaj', partner(), 'PARENT', { outletCode: 'O1', period: '2026-05' })).toEqual({
      gstNumber: GSTIN, gstRegistrationType: 'REGULAR', gstinSource: 'GROUP', gstinSourcePartnerId: 'PP', flagReason: null,
      placeOfSupply: { stateCode: '19', state: 'West Bengal' },
    });
  });

  it('round 4: the freeze uses the EARLIEST USABLE GROUP invoice — a flagged first invoice is skipped, the later group one pins the month', async () => {
    const d = db({ parent: null, members: [], flagOn: true }) as any; // the live group no longer resolves (parent gone)
    d.autoInvoice.findMany = jest.fn(async (_a?: any) => [
      { outletCode: 'O1', snapshot: { retailerGstin: null, gstRegistrationType: 'REGULAR', retailerGstinFlag: 'type not set' } }, // INV-1
      { outletCode: 'O1', snapshot: { retailerGstin: GSTIN, gstRegistrationType: 'REGULAR', retailerGstinSource: 'GROUP', retailerGstinSourcePartnerId: 'PP' } }, // INV-2
      { outletCode: 'O1', snapshot: { retailerGstin: '27ABCDE1234F1Z5', gstRegistrationType: 'REGULAR', retailerGstinSource: 'GROUP' } }, // later — never used
    ]);
    const r = createInvoiceGstResolver(d as never);
    await r.prefetchFreeze('bajaj', '2026-12', ['O1']);
    expect(await r('bajaj', partner(), 'PARENT', { outletCode: 'O1', period: '2026-12' })).toMatchObject({ gstNumber: GSTIN, gstinSource: 'GROUP', gstinSourcePartnerId: 'PP', flagReason: null });
    expect(d.autoInvoice.findMany.mock.calls[0][0].where).toEqual({ clientId: 'bajaj', period: '2026-12', outletCode: { in: ['O1'] }, voidedAt: null });
    expect(d.channelPartner.findFirst).not.toHaveBeenCalled();
  });

  it('round 4: a VOID invoice never pins its GSTIN (the query excludes voided invoices → resolved live)', async () => {
    const d = db({ ...regGroup(), flagOn: true }) as any;
    // The DB applies `voidedAt: null` — model it: the only GROUP 27… invoice is VOID, so nothing is returned.
    const all = [{ outletCode: 'O1', voidedAt: new Date(), snapshot: { retailerGstin: '27ABCDE1234F1Z5', retailerGstinSource: 'GROUP', gstRegistrationType: 'REGULAR' } }];
    d.autoInvoice.findMany = jest.fn(async (a: any) => all.filter((x) => (a.where.voidedAt === null ? x.voidedAt == null : true)));
    const r = createInvoiceGstResolver(d as never);
    expect(await r('bajaj', partner(), 'PARENT', { outletCode: 'O1', period: '2026-12' })).toMatchObject({ gstNumber: GSTIN, gstinSource: 'GROUP', gstinSourcePartnerId: 'PP' });
  });

  it('round 3 money #1 — OWN GSTIN WINS: an outlet with its own GSTIN is resolved OWN before any freeze (no invoice read at all)', async () => {
    const earlier = { retailerGstin: '19ABCDE1234F1Z5', gstRegistrationType: 'REGULAR', retailerGstinSource: 'GROUP', retailerGstinSourcePartnerId: 'OLD' };
    const d = db({ ...regGroup(), flagOn: true, earlier });
    const r = createInvoiceGstResolver(d as never);
    expect(await r('bajaj', partner({ gstNumber: '27ABCDE1234F1Z5' }), 'PARENT', { outletCode: 'O1', period: '2026-05' })).toEqual({
      gstNumber: '27ABCDE1234F1Z5', gstRegistrationType: 'REGULAR', gstinSource: 'OWN', gstinSourcePartnerId: null, flagReason: null,
    });
    expect(d.autoInvoice.findMany).not.toHaveBeenCalled();
    expect(d.channelPartner.findFirst).not.toHaveBeenCalled();
  });

  it('round 2 item 4: a frozen GROUP identity re-checks the invoiced PAN (e.g. the payee PAN snapshot) — mismatch → no GSTIN + flag + warn', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      const d = db({ ...regGroup(), flagOn: true, earlier: { retailerGstin: '27ABCDE1234F1Z5', gstRegistrationType: 'REGULAR', retailerGstinSource: 'GROUP' } });
      const r = await createInvoiceGstResolver(d as never)('bajaj', partner({ panNumber: 'PQRST6789K' }), 'PARENT', { outletCode: 'O1', period: '2026-05' });
      expect(r).toMatchObject({ gstNumber: null, gstinSource: 'NONE', gstinSourcePartnerId: null });
      expect(r.flagReason).toBe("the PAN being invoiced (…789K) does not match the PAN inside the GSTIN this month's invoices use (…234F) — correct the PAN, or give the outlet its own GSTIN");
      expect(warn).toHaveBeenCalled();
      expect(d.channelPartner.findFirst).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('round 2 item 7: prefetchFreeze = ONE query for all outlets of a period; later lookups never query per outlet', async () => {
    const earlier = { retailerGstin: '27ABCDE1234F1Z5', gstRegistrationType: 'REGULAR', retailerGstinSource: 'GROUP', retailerGstinSourcePartnerId: 'OLD' };
    const d = {
      ...db({ ...regGroup(), flagOn: true }),
    } as any;
    d.autoInvoice.findMany = jest.fn(async (_a?: any) => [
      { outletCode: 'O1', snapshot: earlier },
      { outletCode: 'O1', snapshot: { retailerGstin: 'LATER' } }, // a later invoice of O1 — ignored (earliest wins)
    ]);
    const r = createInvoiceGstResolver(d as never);
    await r.prefetchFreeze('bajaj', '2026-05', ['O1', 'O2', 'O1']);
    expect(d.autoInvoice.findMany).toHaveBeenCalledWith({
      where: { clientId: 'bajaj', period: '2026-05', outletCode: { in: ['O1', 'O2'] }, voidedAt: null }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: { outletCode: true, snapshot: true },
    });
    expect((await r('bajaj', partner(), 'PARENT', { outletCode: 'O1', period: '2026-05' })).gstNumber).toBe('27ABCDE1234F1Z5');
    expect((await r('bajaj', partner(), 'PARENT', { outletCode: 'O2', period: '2026-05' })).gstNumber).toBe(GSTIN); // none → live
    expect(d.autoInvoice.findMany).toHaveBeenCalledTimes(1); // the prefetch only — never per outlet
    // A flag-OFF tenant / an empty list: no invoice query at all.
    const off = db({ ...regGroup() }) as any;
    off.autoInvoice.findMany = jest.fn();
    await createInvoiceGstResolver(off as never).prefetchFreeze('deoleo', '2026-05', ['O1']);
    await createInvoiceGstResolver(off as never).prefetchFreeze('deoleo', '2026-05', []);
    expect(off.autoInvoice.findMany).not.toHaveBeenCalled();
  });

  it('D1b: no earlier invoice → resolved live; no freeze key → never reads invoices', async () => {
    const d = db({ ...regGroup(), flagOn: true });
    expect((await createInvoiceGstResolver(d as never)('bajaj', partner(), 'PARENT', { outletCode: 'O1', period: '2026-05' })).gstinSource).toBe('GROUP');
    const d2 = db({ ...regGroup(), flagOn: true, earlier: { retailerGstin: 'X' } });
    await createInvoiceGstResolver(d2 as never)('bajaj', partner(), 'PARENT');
    expect(d2.autoInvoice.findMany).not.toHaveBeenCalled();
  });

  it('a flag read error propagates (never silently invoices without the group GSTIN)', async () => {
    const d = db();
    d.client.findUnique.mockRejectedValue(new Error('db down'));
    await expect(createInvoiceGstResolver(d as never)('bajaj', partner(), 'PARENT')).rejects.toThrow('db down');
  });

  it('flags are per tenant', async () => {
    const d = db(regGroup());
    d.client.findUnique.mockImplementation((async (a: any) => ({ features: a.where.id === 'bajaj' ? { kycGovRegistrationDoc: true } : {} })) as never);
    const r = createInvoiceGstResolver(d as never);
    expect((await r('bajaj', partner(), 'PARENT')).gstinSource).toBe('GROUP');
    expect((await r('deoleo', partner(), 'PARENT')).gstinSource).toBe('OWN');
  });
});

describe('helpers', () => {
  it('needsGroupGstin: grouped REGULAR / COMPOSITE / UNREGISTERED outlet without its own GSTIN', () => {
    expect(needsGroupGstin(partner(), 'P')).toBe(true);
    expect(needsGroupGstin(partner({ gstRegistrationType: 'COMPOSITE' }), 'P')).toBe(true);
    expect(needsGroupGstin(partner({ gstRegistrationType: 'UNREGISTERED' }), 'P')).toBe(true);
    expect(needsGroupGstin(partner({ gstNumber: '  ' }), 'P')).toBe(true);
    expect(needsGroupGstin(partner({ gstNumber: GSTIN }), 'P')).toBe(false);
    expect(needsGroupGstin(partner(), null)).toBe(false);
    expect(needsGroupGstin(partner({ gstRegistrationType: null }), 'P')).toBe(false);
  });
  it('snapshot keys: GROUP → source + place of supply; flagged → retailerGstinFlag; else nothing', () => {
    expect(gstSourceSnapshotKeys({ gstinSource: 'GROUP', gstinSourcePartnerId: 'PP', gstNumber: '27ABCDE1234F1Z5' })).toEqual({
      retailerGstinSource: 'GROUP', retailerGstinSourcePartnerId: 'PP', placeOfSupplyStateCode: '27', placeOfSupply: 'Maharashtra',
    });
    expect(gstSourceSnapshotKeys({ gstinSource: 'NONE', gstinSourcePartnerId: null, flagReason: 'r' })).toEqual({ retailerGstinFlag: 'r' });
    expect(gstSourceSnapshotKeys({ gstinSource: 'OWN', gstinSourcePartnerId: null })).toEqual({});
    expect(gstSourceSnapshotKeys(null)).toEqual({});
  });
  it('place of supply + GSTIN mask', () => {
    expect(placeOfSupplyFor('33ABCDE1234F1Z5')).toEqual({ stateCode: '33', state: 'Tamil Nadu' });
    expect(placeOfSupplyFor('00ABCDE1234F1Z5')).toEqual({ stateCode: '00', state: null });
    expect(Object.keys(GST_STATE_NAMES)).toContain('36');
    expect(maskGstin(GSTIN)).toBe('19…F1Z5');
  });
  it('recordInvoiceGstFlags: one EXPORT row per run with period + invoice kind per flag; nothing (no query) for an empty list', async () => {
    const d = { auditLog: { create: jest.fn(async (_a?: any) => ({})), findMany: jest.fn(async (_a?: any) => [] as any[]) } };
    await recordInvoiceGstFlags(d as never, { clientId: 'bajaj', source: 'PAID', entityId: 'd1', period: '2026-05', flags: [] });
    expect(d.auditLog.create).not.toHaveBeenCalled();
    expect(d.auditLog.findMany).not.toHaveBeenCalled();
    const now = Date.UTC(2026, 10, 28, 12, 0); // 28 Nov 17:30 IST
    await recordInvoiceGstFlags(d as never, { clientId: 'bajaj', source: 'PAID', entityId: 'd1', period: '2026-05', nowMs: now, flags: [{ outletCode: 'O1', reason: 'r' }, { outletCode: 'O1', reason: 'r' }] });
    expect(d.auditLog.create).toHaveBeenCalledWith({
      data: {
        action: 'EXPORT', entityType: 'INVOICE_GST_FLAGS', entityId: 'd1', actorId: null,
        metadata: { clientId: 'bajaj', source: 'PAID', period: '2026-05', flags: [{ outletCode: 'O1', reason: 'r', period: '2026-05', invoiceKind: 'TDS' }] },
      },
    });
    // Same-day window = from IST midnight, tenant-scoped.
    expect(d.auditLog.findMany.mock.calls[0][0].where).toEqual({
      entityType: 'INVOICE_GST_FLAGS', createdAt: { gte: new Date(Date.UTC(2026, 10, 27, 18, 30)) }, metadata: { path: ['clientId'], equals: 'bajaj' },
    });
  });

  it('round 2 item 3: a flag already recorded TODAY (same tenant + outlet + period + kind + reason) is not written again; new ones are', async () => {
    const prior = [{ metadata: { clientId: 'bajaj', period: '2026-05', flags: [{ outletCode: 'O1', reason: 'r', period: '2026-05', invoiceKind: 'SERVICE' }] } }];
    const d = { auditLog: { create: jest.fn(async (_a?: any) => ({})), findMany: jest.fn(async (_a?: any) => prior) } };
    await recordInvoiceGstFlags(d as never, { clientId: 'bajaj', source: 'GENERATE', entityId: 'bajaj:2026-05', period: '2026-05', flags: [{ outletCode: 'O1', reason: 'r' }] });
    expect(d.auditLog.create).not.toHaveBeenCalled();
    // A different kind (TDS) / outlet / reason is new.
    await recordInvoiceGstFlags(d as never, { clientId: 'bajaj', source: 'PAID', entityId: 'd1', period: '2026-05', flags: [{ outletCode: 'O1', reason: 'r' }, { outletCode: 'O2', reason: 'r' }] });
    expect(d.auditLog.create.mock.calls[0][0].data.metadata.flags.map((f: any) => [f.outletCode, f.invoiceKind])).toEqual([['O1', 'TDS'], ['O2', 'TDS']]);
  });
});

// ── §11.4-9: cancellation re-issue (payout-cancel.ts is verify-only — unchanged) ─────────────────────────────────
describe('§11.4-9 payout cancellation re-issue keeps the GROUP GSTIN + source keys; GST reimbursement follows', () => {
  type Row = Record<string, any>;
  const period = (() => {
    const d = new Date();
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  })();
  const inList = (v: unknown, f: any): boolean => {
    if (f === undefined) return true;
    if (f && typeof f === 'object' && !(f instanceof Date)) {
      if ('in' in f) return f.in.includes(v);
      if ('not' in f) return v !== f.not;
    }
    return v === f;
  };
  const match = (row: Row, where: Row): boolean =>
    Object.entries(where).every(([k, f]) => (k === 'OR' ? (f as Row[]).some((o) => match(row, o)) : inList(row[k], f)));

  function fake(w: { entries: Row[]; invoices: Row[]; gst: Row[] }) {
    const tx: any = {
      $queryRaw: jest.fn(async () => []),
      $executeRaw: jest.fn(async () => 1),
      creditPayoutEntry: {
        findMany: jest.fn(async ({ where }: any) => w.entries.filter((e) => match(e, where))),
        updateMany: jest.fn(async ({ where, data }: any) => {
          const hit = w.entries.filter((e) => match(e, where));
          hit.forEach((e) => Object.assign(e, data));
          return { count: hit.length };
        }),
      },
      payoutReversalAllocation: { findMany: jest.fn(async () => []) },
      creditReversal: { findMany: jest.fn(async () => []) },
      tdsDeductionEntry: { findMany: jest.fn(async () => []) },
      tdsCreditApplication: { findMany: jest.fn(async () => []) },
      tdsRecoveryEntry: { findMany: jest.fn(async () => []) },
      autoInvoice: {
        findMany: jest.fn(async ({ where }: any) => w.invoices.filter((r) => match(r, where))),
        findFirst: jest.fn(async ({ where }: any) => w.invoices.find((r) => match(r, where)) ?? null),
        count: jest.fn(async ({ where }: any) => w.invoices.filter((r) => match(r, where)).length),
        create: jest.fn(async ({ data }: any) => {
          const row = { id: `new-${w.invoices.length + 1}`, voidedAt: null, lockedAt: null, ...data };
          w.invoices.push(row);
          return { id: row.id };
        }),
        updateMany: jest.fn(async ({ where, data }: any) => {
          const hit = w.invoices.filter((r) => match(r, where));
          hit.forEach((r) => Object.assign(r, data));
          return { count: hit.length };
        }),
      },
      gstReimbursement: {
        findMany: jest.fn(async ({ where }: any) => w.gst.filter((r) => match(r, where))),
        create: jest.fn(async ({ data }: any) => {
          w.gst.push(data);
          return data;
        }),
        updateMany: jest.fn(async ({ where, data }: any) => {
          const hit = w.gst.filter((r) => match(r, where));
          hit.forEach((r) => Object.assign(r, data));
          return { count: hit.length };
        }),
      },
      auditLog: { create: jest.fn(async ({ data }: any) => data) },
      creditField: { findMany: jest.fn(async () => [{ id: 'f-vis' }]) },
    };
    return tx;
  }
  const entry = (over: Row) => ({
    clientId: 'bajaj', batchId: 'b1', outletId: 'C1', outletName: 'C1 Store', fieldId: 'f-vis', fieldName: 'Visibility', period,
    amountPaise: 10000n, status: 'PENDING', downloadId: null, failureReason: null, attemptedAt: null, autoInvoiceId: null,
    tdsSection: 'SEC_194C', tdsDeductedPaise: 0n, payeePan: null, createdAt: new Date(), batch: { batchCode: 'CB-1' }, download: null,
    ...over,
  });

  it.each([
    ['inter-state group GSTIN (27) → IGST', '27ABCDE1234F1Z5', 'IGST'],
    ['intra-state group GSTIN (19) → CGST+SGST', '19ABCDE1234F1Z5', 'CGST_SGST'],
  ])('%s', async (_l, gstin, gstType) => {
    const snapshot = {
      outletCode: 'C1', firmName: 'C1 Ent', panNumber: 'ABCDE1234F', retailerGstin: gstin, gstRegistrationType: 'REGULAR',
      retailerGstinSource: 'GROUP', retailerGstinSourcePartnerId: 'PARENT-P', description: 'old',
    };
    const w = {
      entries: [entry({ id: 'v1' }), entry({ id: 'v2', batchId: 'b2', status: 'PROCESSING', downloadId: 'd1', amountPaise: 25000n })],
      invoices: [{ id: 'm1', clientId: 'bajaj', invoiceNumber: 'TGSL-VIS-C1-OLD', outletCode: 'C1', period, status: 'GENERATED', invoiceKind: 'SERVICE', voidedAt: null, lockedAt: null, totalPaise: 41300n, partnerId: 'p-C1', snapshot }],
      gst: [{ autoInvoiceId: 'm1', status: 'HELD', gstPaise: 6300n }],
    };
    const tx = fake(w);
    await applyCancellation(tx, { clientId: 'bajaj', actorId: 'g1', reason: 'Wrong upload', items: [{ id: 'v1', expectedStatus: 'PENDING', expectedAmountPaise: 10000n }], source: 'SCREEN' });
    const fresh = w.invoices[1];
    expect(fresh).toMatchObject({ status: 'GENERATED', invoiceKind: 'SERVICE', subtotalPaise: 25000n, gstPaise: 4500n, gstType, partnerId: 'p-C1' });
    // The frozen snapshot (GROUP GSTIN + source keys) is carried onto the re-issue.
    expect(fresh.snapshot).toMatchObject({ retailerGstin: gstin, retailerGstinSource: 'GROUP', retailerGstinSourcePartnerId: 'PARENT-P', reissuedFrom: 'TGSL-VIS-C1-OLD' });
    // Old HELD GST void; a new HELD row at the recomputed GST.
    expect(w.gst.map((g) => [g.status, g.gstPaise])).toEqual([['VOID', 6300n], ['HELD', 4500n]]);
  });
});
