import { gstinApprovedAt, resolveGroupGstin, validGstinOrNull } from './group-gstin';

const GST_PARENT = '19ABCDE1234F1Z5';
const GST_SIB = '27ABCDE1234F1Z1';

const at = (d: string) => new Date(d);
const sub = (approvedAt: string, proposedPartner?: unknown) => ({ approvedAt: at(approvedAt), proposedPartner });
function db(parent: unknown, members: unknown[] = []) {
  return {
    channelPartner: {
      findFirst: jest.fn(async (_a?: any) => parent),
      findMany: jest.fn(async (_a?: any) => members),
    },
  };
}

describe('resolveGroupGstin (§4.3 + owner D1 / D2, 2026-11-28)', () => {
  it('validGstinOrNull: trims + upper-cases; malformed → null', () => {
    expect(validGstinOrNull(` ${GST_PARENT.toLowerCase()} `)).toBe(GST_PARENT);
    expect(validGstinOrNull('19ABCDE1234F1X5')).toBeNull();
    expect(validGstinOrNull('')).toBeNull();
    expect(validGstinOrNull(null)).toBeNull();
  });

  it('D1: the approved, ACTIVE parent with a valid GSTIN wins; tenant-scoped queries; pan = gstin[2..12]', async () => {
    const d = db({ id: 'par1', gstNumber: GST_PARENT }, [{ id: 'm1', gstNumber: GST_PARENT, gstRegistrationType: 'REGULAR', kycSubmissions: [sub('2026-01-05')] }]);
    expect(await resolveGroupGstin(d as never, 'bajaj', 'par1')).toEqual({
      gstin: GST_PARENT, pan: 'ABCDE1234F', sourcePartnerId: 'par1', registrationType: 'REGULAR', registrationTypeSourcePartnerId: 'm1',
      sourceIsParent: true, sourcePartnerCode: null, // parent-sourced only
    });
    expect(d.channelPartner.findFirst.mock.calls[0][0]).toEqual({
      where: { id: 'par1', clientId: 'bajaj', isParent: true, onboardedAt: { not: null }, deletedAt: null, isActive: true },
      select: { id: true, gstNumber: true, gstRegistrationType: true, partnerCode: true },
    });
    expect(d.channelPartner.findMany.mock.calls[0][0].where).toEqual({
      clientId: 'bajaj',
      isParent: false,
      deletedAt: null,
      isActive: true,
      gstNumber: { not: null },
      // coordinator 2026-11-28: a Gifsy-re-opened (RE_KYC_REQUIRED) approved KYC still counts as a live member
      kycSubmissions: { some: { status: { in: ['APPROVED', 'RE_KYC_REQUIRED'] } } },
      outlets: { some: { parentId: 'par1', deletedAt: null } },
    });
  });

  it('owner 2026-11-28: a PARENT-sourced GSTIN reports sourceIsParent + the parent partnerCode (invoice flag wording)', async () => {
    const r = await resolveGroupGstin(db({ id: 'par1', gstNumber: GST_PARENT, partnerCode: 'PAR-001', gstRegistrationType: null }, []) as never, 'bajaj', 'par1');
    expect(r).toMatchObject({ gstin: GST_PARENT, sourcePartnerId: 'par1', registrationType: null, sourceIsParent: true, sourcePartnerCode: 'PAR-001' });
  });

  it('D1: no parent GSTIN → the member whose GSTIN was APPROVED FIRST (not created first); tie → id asc', async () => {
    const members = [
      { id: 's-late', gstNumber: GST_PARENT, gstRegistrationType: 'REGULAR', kycSubmissions: [sub('2026-04-01')] },
      { id: 's-bad', gstNumber: 'not-a-gstin', gstRegistrationType: 'REGULAR', kycSubmissions: [sub('2026-01-01')] },
      { id: 's-b', gstNumber: GST_SIB, gstRegistrationType: 'COMPOSITE', kycSubmissions: [sub('2026-02-01')] },
      { id: 's-a', gstNumber: GST_SIB, gstRegistrationType: 'REGULAR', kycSubmissions: [sub('2026-02-01')] },
    ];
    const r = await resolveGroupGstin(db({ id: 'par1', gstNumber: 'bad' }, members) as never, 'bajaj', 'par1');
    // s-a and s-b tie on time → id asc picks s-a; the type comes from the first member holding THAT GSTIN (s-a).
    expect(r).toEqual({ gstin: GST_SIB, pan: 'ABCDE1234F', sourcePartnerId: 's-a', registrationType: 'REGULAR', registrationTypeSourcePartnerId: 's-a' });
  });

  it('D1: the GSTIN approval time = the oldest approved KYC of the run that kept the CURRENT GSTIN', () => {
    // A first KYC (no proposal) records no GSTIN of its own → assumed to be the current one (earliest time).
    expect(gstinApprovedAt(GST_SIB, [sub('2026-01-01'), sub('2026-05-01', { gstNumber: GST_SIB })])).toBe(at('2026-01-01').getTime());
    // An earlier KYC that staged a DIFFERENT GSTIN → the current one counts from the re-KYC that changed it.
    expect(gstinApprovedAt(GST_SIB, [sub('2026-01-01', { gstNumber: GST_PARENT }), sub('2026-05-01', { gstNumber: GST_SIB })])).toBe(at('2026-05-01').getTime());
    // A later re-KYC that did not touch the GSTIN keeps the earlier time.
    expect(gstinApprovedAt(GST_SIB, [sub('2026-03-01', { gstNumber: GST_SIB }), sub('2026-06-01', { bankName: 'x' })])).toBe(at('2026-03-01').getTime());
    // A cleared-then-restored GSTIN counts from the restore.
    expect(gstinApprovedAt(GST_SIB, [sub('2026-01-01'), sub('2026-02-01', { gstNumber: null }), sub('2026-03-01', { gstNumber: GST_SIB })])).toBe(at('2026-03-01').getTime());
    expect(gstinApprovedAt(GST_SIB, [])).toBe(Number.POSITIVE_INFINITY);
  });

  it('round 2 item 5: approval time = the APPROVED status-history row’s createdAt, before approvedAt / reviewedAt; never updatedAt / createdAt', async () => {
    const h = (d: string) => [{ createdAt: at(d) }];
    // History says 2026-03-01 although approvedAt says 2026-01-01 → history wins.
    expect(gstinApprovedAt(GST_SIB, [{ approvedAt: at('2026-01-01'), statusHistory: h('2026-03-01') } as any])).toBe(at('2026-03-01').getTime());
    // No history → approvedAt; neither → reviewedAt; an edit time (updatedAt) or draft time (createdAt) is NEVER used.
    expect(gstinApprovedAt(GST_SIB, [{ approvedAt: at('2026-01-01') } as any])).toBe(at('2026-01-01').getTime());
    expect(gstinApprovedAt(GST_SIB, [{ reviewedAt: at('2026-01-02'), updatedAt: at('2025-01-01'), createdAt: at('2025-01-01') } as any])).toBe(at('2026-01-02').getTime());
    expect(gstinApprovedAt(GST_SIB, [{ updatedAt: at('2025-01-01'), createdAt: at('2025-01-01') } as any])).toBe(Number.POSITIVE_INFINITY);
    // Ordering of members follows it: m-late has the earlier approvedAt but the LATER history row.
    const members = [
      { id: 'm-late', gstNumber: GST_SIB, gstRegistrationType: 'REGULAR', kycSubmissions: [{ approvedAt: at('2026-01-01'), statusHistory: h('2026-06-01'), updatedAt: at('2020-01-01') }] },
      { id: 'm-first', gstNumber: GST_PARENT, gstRegistrationType: 'COMPOSITE', kycSubmissions: [{ approvedAt: at('2026-05-01'), statusHistory: h('2026-02-01') }] },
    ];
    const d = db(null, members);
    expect(await resolveGroupGstin(d as never, 'bajaj', 'par1')).toMatchObject({ gstin: GST_PARENT, sourcePartnerId: 'm-first', registrationType: 'COMPOSITE' });
    const sel = d.channelPartner.findMany.mock.calls[0][0].select.kycSubmissions.select;
    expect(sel.statusHistory.select).toEqual({ metadata: true, createdAt: true });
    expect('updatedAt' in sel || 'createdAt' in sel).toBe(false);
  });

  it('D1: excludePartnerId removes that partner from the source (parent or member) and the type, and from the query', async () => {
    const members = [
      { id: 'me', gstNumber: GST_SIB, gstRegistrationType: 'REGULAR', kycSubmissions: [sub('2026-01-01')] },
      { id: 'other', gstNumber: GST_PARENT, gstRegistrationType: 'COMPOSITE', kycSubmissions: [sub('2026-02-01')] },
    ];
    const d = db(null, members);
    expect(await resolveGroupGstin(d as never, 'bajaj', 'par1', { excludePartnerId: 'me' })).toMatchObject({ gstin: GST_PARENT, sourcePartnerId: 'other', registrationType: 'COMPOSITE' });
    expect(d.channelPartner.findMany.mock.calls[0][0].where.id).toEqual({ not: 'me' });
    // The parent itself excluded → falls to the members.
    expect(await resolveGroupGstin(db({ id: 'par1', gstNumber: GST_PARENT }, []) as never, 'bajaj', 'par1', { excludePartnerId: 'par1' })).toBeNull();
  });

  it('D2: type not set until an outlet APPROVED holding the group GSTIN has Regular/Composition (parent type never counts)', async () => {
    const r = await resolveGroupGstin(db({ id: 'par1', gstNumber: GST_PARENT }, [
      { id: 'x', gstNumber: GST_SIB, gstRegistrationType: 'REGULAR', kycSubmissions: [sub('2026-01-01')] }, // other GSTIN
      { id: 'u', gstNumber: GST_PARENT, gstRegistrationType: 'UNREGISTERED', kycSubmissions: [sub('2026-01-02')] }, // no type
    ]) as never, 'bajaj', 'par1');
    expect(r).toMatchObject({ gstin: GST_PARENT, sourcePartnerId: 'par1', registrationType: null, registrationTypeSourcePartnerId: null });
  });

  it('no approved parent and no valid member → null; blank ids → null without querying', async () => {
    expect(await resolveGroupGstin(db(null, [{ id: 's1', gstNumber: '', kycSubmissions: [] }]) as never, 'bajaj', 'par1')).toBeNull();
    expect(await resolveGroupGstin(db(null, []) as never, 'bajaj', 'par1')).toBeNull();
    const d = db({ id: 'p', gstNumber: GST_PARENT });
    expect(await resolveGroupGstin(d as never, '', 'par1')).toBeNull();
    expect(await resolveGroupGstin(d as never, 'bajaj', '')).toBeNull();
    expect(d.channelPartner.findFirst).not.toHaveBeenCalled();
  });
});
