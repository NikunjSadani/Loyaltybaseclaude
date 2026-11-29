// Parent-type children selection (dual audit A2/A3/A4/A6/A12/A13, 2026-11-29).
// Run: npx jest src/common/group-children.spec.ts --maxWorkers=1
import { classifyGroupChildren, hasOwnGstin, loadGroupChildren, type GroupChildRow } from './group-children';
import { resolveInvoiceGstIdentity } from '../invoices/invoice-gst-identity';

const PAN = 'PQRST6789K';
const row = (id: string, over: Partial<GroupChildRow> = {}): GroupChildRow => ({
  id,
  gstNumber: null,
  gstRegistrationType: 'REGULAR',
  panNumber: PAN,
  partnerCode: `CP-${id}`,
  businessName: `Biz ${id}`,
  outlets: [{ outletCode: `OUT-${id}`, name: `Store ${id}`, parentId: 'par-1' }],
  kycSubmissions: [{ status: 'APPROVED' }],
  _count: { kycSubmissions: 1 },
  ...over,
});

describe('classifyGroupChildren', () => {
  it('own valid GSTIN → ignored; other type + PAN match → toChange; same type → in sync (not listed)', () => {
    const c = classifyGroupChildren(
      [row('a'), row('b', { gstRegistrationType: 'COMPOSITE' }), row('own', { gstNumber: '27ABCDE1234F1Z5' })],
      { picked: 'COMPOSITE', groupPan: PAN },
    );
    expect(c.toChange.map((x) => x.partnerId)).toEqual(['a']);
    expect(c.toChange[0]).toMatchObject({ outletCode: 'OUT-a', outletName: 'Store a', previous: 'REGULAR', gstRegistrationType: 'COMPOSITE', kycNote: null });
    expect([...c.unregistered, ...c.noType, ...c.invalidGstin, ...c.panMismatch]).toEqual([]);
  });

  it("A2: a non-blank MALFORMED GSTIN ('NA', 14 chars) is 'own' (resolver rule) → never changed, listed masked", () => {
    expect(hasOwnGstin('NA')).toBe(true);
    const c = classifyGroupChildren(
      [row('na', { gstNumber: 'NA' }), row('x14', { gstNumber: '27ABCDE1234F1Z' })],
      { picked: 'COMPOSITE', groupPan: PAN },
    );
    expect(c.toChange).toEqual([]);
    expect(c.invalidGstin.map((x) => [x.partnerId, x.gstinMasked])).toEqual([['na', '****'], ['x14', '27…4F1Z']]);
  });

  it('A3: PAN ≠ group PAN → not changed, listed (blank PAN too); Unregistered is listed as Unregistered first', () => {
    const c = classifyGroupChildren(
      [row('p1', { panNumber: 'ZZZZZ9999Z' }), row('p2', { panNumber: null }), row('p3', { panNumber: ' pqrst6789k ' }), row('u', { gstRegistrationType: 'UNREGISTERED', panNumber: 'ZZZZZ9999Z' })],
      { picked: 'COMPOSITE', groupPan: PAN },
    );
    expect(c.panMismatch.map((x) => x.partnerId)).toEqual(['p1', 'p2']);
    expect(c.toChange.map((x) => x.partnerId)).toEqual(['p3']); // trim + upper-case like the resolver
    expect(c.unregistered.map((x) => x.partnerId)).toEqual(['u']);
  });

  it('A6: no type set → listed "no type", never changed', () => {
    const c = classifyGroupChildren([row('n', { gstRegistrationType: null })], { picked: 'REGULAR', groupPan: PAN });
    expect(c.noType.map((x) => x.partnerId)).toEqual(['n']);
    expect(c.toChange).toEqual([]);
  });

  it('A12: kycNote — never approved → "KYC not approved yet"; latest SUSPENDED → "Suspended"; approved → null', () => {
    const c = classifyGroupChildren(
      [
        row('ok'),
        row('pend', { kycSubmissions: [{ status: 'PENDING_GIFSY' }], _count: { kycSubmissions: 0 } }),
        row('none', { kycSubmissions: [], _count: { kycSubmissions: 0 } }),
        row('susp', { kycSubmissions: [{ status: 'SUSPENDED' }], _count: { kycSubmissions: 0 } }),
        row('rekyc', { kycSubmissions: [{ status: 'PENDING_GIFSY' }], _count: { kycSubmissions: 1 } }),
      ],
      { picked: 'COMPOSITE', groupPan: PAN },
    );
    expect(Object.fromEntries(c.toChange.map((x) => [x.partnerId, x.kycNote]))).toEqual({
      ok: null, pend: 'KYC not approved yet', none: 'KYC not approved yet', susp: 'Suspended', rekyc: null,
    });
  });

  it('picked null (attention read, group type not set): nothing to change; attention groups still listed', () => {
    const c = classifyGroupChildren(
      [row('a'), row('u', { gstRegistrationType: 'UNREGISTERED' }), row('n', { gstRegistrationType: null })],
      { picked: null, groupPan: PAN },
    );
    expect(c.toChange).toEqual([]);
    expect(c.unregistered).toHaveLength(1);
    expect(c.noType).toHaveLength(1);
  });
});

describe('PARITY with the invoice resolver (invoice-gst-identity.ts is NOT edited — dual audit follow-up)', () => {
  // The resolver's own decision for a child, with the group GSTIN pre-seeded in its memo (no DB call).
  const G = { gstin: '27PQRST6789K1Z2', pan: PAN, sourcePartnerId: 'par-1', registrationType: 'COMPOSITE' as const, registrationTypeSourcePartnerId: 'par-1' };
  const resolver = (r: GroupChildRow) =>
    resolveInvoiceGstIdentity({} as never, {
      clientId: 'bajaj', featureOn: true, outletParentId: 'par-1',
      partner: { gstNumber: r.gstNumber, gstRegistrationType: r.gstRegistrationType, panNumber: r.panNumber },
    }, new Map([['bajaj|par-1', G]]));
  const cases: GroupChildRow[] = [
    row('own', { gstNumber: '27ABCDE1234F1Z5' }), row('na', { gstNumber: 'NA' }), row('sp', { gstNumber: '   ' }),
    row('x14', { gstNumber: '27ABCDE1234F1Z' }), row('ok'), row('lc', { panNumber: ' pqrst6789k ' }),
    row('pan', { panNumber: 'ZZZZZ9999Z' }), row('nopan', { panNumber: null }),
  ];
  it.each(cases.map((c) => [c.id, c]))('%s: "own GSTIN" and "PAN matches" agree with the resolver', async (_id, r) => {
    const res = await resolver(r as GroupChildRow);
    const c = classifyGroupChildren([r as GroupChildRow], { picked: 'COMPOSITE', groupPan: PAN });
    const ownByUs = c.invalidGstin.length > 0 || ((r as GroupChildRow).gstNumber != null && hasOwnGstin((r as GroupChildRow).gstNumber));
    expect(hasOwnGstin((r as GroupChildRow).gstNumber)).toBe(res.gstinSource === 'OWN');
    expect(ownByUs).toBe(res.gstinSource === 'OWN');
    if (res.gstinSource !== 'OWN') {
      // The resolver invoices on the group GSTIN exactly when our PAN check passes.
      expect(c.panMismatch.length === 0).toBe(res.gstinSource === 'GROUP');
    }
  });
});

describe('out of sync (stale children from before the children sync)', () => {
  it('picked = the group type: no own GSTIN, PAN matches, Regular/Composition ≠ it → toChange (the "Out of sync" list)', () => {
    const c = classifyGroupChildren(
      [row('stale', { gstRegistrationType: 'REGULAR' }), row('ok', { gstRegistrationType: 'COMPOSITE' }), row('pan', { panNumber: 'ZZZZZ9999Z' })],
      { picked: 'COMPOSITE', groupPan: PAN },
    );
    expect(c.toChange.map((x) => x.partnerId)).toEqual(['stale']);
    expect(c.panMismatch.map((x) => x.partnerId)).toEqual(['pan']);
  });
});

describe('loadGroupChildren', () => {
  it('A4 parity: the live-member partner filter is exactly the one resolveGroupGstin applies (group-gstin.ts unchanged)', async () => {
    const { resolveGroupGstin } = await import('./group-gstin');
    const { GROUP_MEMBER_PARTNER_FILTER } = await import('./group-children');
    const findMany = jest.fn().mockResolvedValue([]);
    await resolveGroupGstin({ channelPartner: { findFirst: jest.fn().mockResolvedValue(null), findMany } } as never, 'bajaj', 'par-1');
    const w = findMany.mock.calls[0][0].where;
    for (const [k, v] of Object.entries(GROUP_MEMBER_PARTNER_FILTER)) expect(w[k]).toEqual(v);
  });

  it('A4: ONE query with the resolver live-member filter (active, not deleted, non-parent), grouped per parent', async () => {
    const findMany = jest.fn().mockResolvedValue([
      row('a', { outlets: [{ outletCode: 'A1', name: 'A', parentId: 'par-1' }] }),
      row('b', { outlets: [{ outletCode: 'B1', name: 'B', parentId: 'par-2' }] }),
    ]);
    const m = await loadGroupChildren({ channelPartner: { findMany } } as never, 'bajaj', ['par-1', 'par-2', 'par-3']);
    expect(findMany).toHaveBeenCalledTimes(1);
    const a = findMany.mock.calls[0][0];
    expect(a.where).toMatchObject({
      clientId: 'bajaj', isParent: false, deletedAt: null, isActive: true,
      outlets: { some: { parentId: { in: ['par-1', 'par-2', 'par-3'] }, deletedAt: null } },
    });
    // Latest submission only (take 1) + a filtered COUNT of approved ones — never every historical submission.
    expect(a.select.kycSubmissions).toMatchObject({ take: 1 });
    expect(a.select._count.select.kycSubmissions.where).toEqual({ status: { in: ['APPROVED', 'RE_KYC_REQUIRED'] } });
    expect(m.get('par-1')!.map((r) => r.id)).toEqual(['a']);
    expect(m.get('par-2')!.map((r) => r.id)).toEqual(['b']);
    expect(m.get('par-3')).toEqual([]);
  });
});
