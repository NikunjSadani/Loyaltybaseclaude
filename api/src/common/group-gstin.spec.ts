import { resolveGroupGstin, validGstinOrNull } from './group-gstin';

const GST_PARENT = '19ABCDE1234F1Z5';
const GST_SIB = '27ABCDE1234F1Z1';

function db(parent: unknown, siblings: unknown[] = []) {
  return {
    channelPartner: {
      findFirst: jest.fn().mockResolvedValue(parent),
      findMany: jest.fn().mockResolvedValue(siblings),
    },
  };
}

describe('resolveGroupGstin (KYC-GOV-REGISTRATION-DESIGN §4.3)', () => {
  it('validGstinOrNull: trims + upper-cases; malformed → null', () => {
    expect(validGstinOrNull(` ${GST_PARENT.toLowerCase()} `)).toBe(GST_PARENT);
    expect(validGstinOrNull('19ABCDE1234F1X5')).toBeNull();
    expect(validGstinOrNull('')).toBeNull();
    expect(validGstinOrNull(null)).toBeNull();
  });

  it('the approved parent with a valid GSTIN wins; pan = gstin[2..12]; tenant-scoped where', async () => {
    const d = db({ id: 'par1', gstNumber: GST_PARENT });
    expect(await resolveGroupGstin(d as never, 'bajaj', 'par1')).toEqual({ gstin: GST_PARENT, pan: 'ABCDE1234F', sourcePartnerId: 'par1' });
    expect(d.channelPartner.findFirst).toHaveBeenCalledWith({
      where: { id: 'par1', clientId: 'bajaj', isParent: true, onboardedAt: { not: null }, deletedAt: null },
      select: { id: true, gstNumber: true },
    });
    expect(d.channelPartner.findMany).not.toHaveBeenCalled();
  });

  it('parent without a (valid) GSTIN → earliest approved grouped sibling, stable order', async () => {
    const d = db({ id: 'par1', gstNumber: 'bad' }, [
      { id: 's1', gstNumber: 'not-a-gstin' },
      { id: 's2', gstNumber: GST_SIB },
      { id: 's3', gstNumber: GST_PARENT },
    ]);
    expect(await resolveGroupGstin(d as never, 'bajaj', 'par1')).toEqual({ gstin: GST_SIB, pan: 'ABCDE1234F', sourcePartnerId: 's2' });
    const args = d.channelPartner.findMany.mock.calls[0][0];
    expect(args.where).toEqual({
      clientId: 'bajaj',
      isParent: false,
      deletedAt: null,
      gstNumber: { not: null },
      kycSubmissions: { some: { status: 'APPROVED' } },
      outlets: { some: { parentId: 'par1', deletedAt: null } },
    });
    expect(args.orderBy).toEqual([{ createdAt: 'asc' }, { id: 'asc' }]);
  });

  it('no approved parent (null) and no valid sibling → null', async () => {
    expect(await resolveGroupGstin(db(null, [{ id: 's1', gstNumber: '' }]) as never, 'bajaj', 'par1')).toBeNull();
    expect(await resolveGroupGstin(db(null, []) as never, 'bajaj', 'par1')).toBeNull();
  });

  it('blank clientId / parentId → null without querying', async () => {
    const d = db({ id: 'p', gstNumber: GST_PARENT });
    expect(await resolveGroupGstin(d as never, '', 'par1')).toBeNull();
    expect(await resolveGroupGstin(d as never, 'bajaj', '')).toBeNull();
    expect(d.channelPartner.findFirst).not.toHaveBeenCalled();
  });
});
