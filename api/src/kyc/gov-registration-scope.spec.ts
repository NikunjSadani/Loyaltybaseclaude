import { govRegistrationInScope, loadGovRegistrationDocs, loadGovRegistrationFlags } from './gov-registration-scope';
import { GOV_REG_DOC_TYPES } from '../common/gov-registration';

const gifsy = { sub: 'g1', role: 'GIFSY_ADMIN', clientId: 'gifsy' } as never;
const assumed = { sub: 'g1', role: 'GIFSY_ADMIN', clientId: 'deoleo', assumed: true } as never;
const clientAdmin = { sub: 'c1', role: 'CLIENT_ADMIN', clientId: 'bajaj' } as never;

function deps(features: Record<string, unknown>) {
  const tenant = { resolveClient: jest.fn(async (id: string) => ({ features: features[id] ?? {} })) };
  const prisma = {
    client: {
      findMany: jest.fn(async () => Object.values(features).map((f) => ({ features: f }))),
      // round 3 #2: the record / pinned tenant's flag is a FRESH client.features read (not TenantService.resolveClient)
      findUnique: jest.fn(async (a: { where: { id: string } }) =>
        a.where.id in features ? { features: features[a.where.id] } : null,
      ),
    },
  };
  return { tenant, prisma };
}

describe('govRegistrationInScope', () => {
  const features = { deoleo: {}, bajaj: { kycGovRegistrationDoc: true } };

  it('record tenant decides', async () => {
    const { tenant, prisma } = deps(features);
    expect(await govRegistrationInScope(prisma as never, tenant as never, gifsy, 'bajaj')).toBe(true);
    expect(await govRegistrationInScope(prisma as never, tenant as never, gifsy, 'deoleo')).toBe(false);
    expect(prisma.client.findMany).not.toHaveBeenCalled();
    expect(tenant.resolveClient).not.toHaveBeenCalled();
  });

  it('round 3 #2: an unknown / inactive client is its stored value (absent → OFF), never an error', async () => {
    const { tenant, prisma } = deps(features);
    expect(await govRegistrationInScope(prisma as never, tenant as never, gifsy, 'gone')).toBe(false);
  });

  it('tenant-pinned caller → own tenant; un-assumed GIFSY → any tenant', async () => {
    const { tenant, prisma } = deps(features);
    expect(await govRegistrationInScope(prisma as never, tenant as never, assumed)).toBe(false);
    expect(await govRegistrationInScope(prisma as never, tenant as never, clientAdmin)).toBe(true);
    expect(await govRegistrationInScope(prisma as never, tenant as never, gifsy)).toBe(true);
    const deoleoOnly = deps({ deoleo: {} });
    expect(await govRegistrationInScope(deoleoOnly.prisma as never, deoleoOnly.tenant as never, gifsy)).toBe(false);
  });

  it('read error → false (fail closed, never invents columns)', async () => {
    const tenant = { resolveClient: jest.fn().mockRejectedValue(new Error('boom')) };
    const prisma = {
      client: { findMany: jest.fn().mockRejectedValue(new Error('boom')), findUnique: jest.fn().mockRejectedValue(new Error('boom')) },
    };
    expect(await govRegistrationInScope(prisma as never, tenant as never, clientAdmin)).toBe(false);
    expect(await govRegistrationInScope(prisma as never, tenant as never, gifsy)).toBe(false);
  });
});

describe('loadGovRegistrationFlags', () => {
  it('one query; unknown ids → false; empty → no query', async () => {
    const prisma = {
      client: {
        findMany: jest.fn().mockResolvedValue([
          { id: 'bajaj', features: { kycGovRegistrationDoc: true } },
          { id: 'deoleo', features: { kycGovRegistrationDoc: 'true' } },
        ]),
      },
    };
    const m = await loadGovRegistrationFlags(prisma as never, ['bajaj', 'deoleo', 'bajaj', 'gone']);
    expect(prisma.client.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.client.findMany.mock.calls[0][0].where).toEqual({ id: { in: ['bajaj', 'deoleo', 'gone'] } });
    expect([...m.entries()]).toEqual([['bajaj', true], ['deoleo', false], ['gone', false]]);

    const none = { client: { findMany: jest.fn() } };
    expect((await loadGovRegistrationFlags(none as never, [])).size).toBe(0);
    expect(none.client.findMany).not.toHaveBeenCalled();
  });
});

describe('loadGovRegistrationDocs', () => {
  it('one query over the six types, newest first, grouped per submission', async () => {
    const t1 = new Date(Date.now() - 1000);
    const t2 = new Date(Date.now() - 5000);
    const prisma = {
      kycDocument: {
        findMany: jest.fn().mockResolvedValue([
          { kycSubmissionId: 's1', documentType: 'GOVREG_FSSAI_LICENSE', metadata: { govRegistrationNumber: '1' }, createdAt: t1 },
          { kycSubmissionId: 's1', documentType: 'GST_CERTIFICATE', metadata: null, createdAt: t2 },
        ]),
      },
    };
    const m = await loadGovRegistrationDocs(prisma as never, ['s1', 's2']);
    const args = prisma.kycDocument.findMany.mock.calls[0][0];
    expect(args.where).toEqual({ kycSubmissionId: { in: ['s1', 's2'] }, documentType: { in: [...GOV_REG_DOC_TYPES] } });
    expect(args.orderBy).toEqual([{ createdAt: 'desc' }, { id: 'desc' }]);
    expect(m.get('s1')).toEqual([
      { documentType: 'GOVREG_FSSAI_LICENSE', metadata: { govRegistrationNumber: '1' }, createdAt: t1 },
      { documentType: 'GST_CERTIFICATE', metadata: null, createdAt: t2 },
    ]);
    expect(m.get('s2')).toEqual([]);

    const none = { kycDocument: { findMany: jest.fn() } };
    expect((await loadGovRegistrationDocs(none as never, [])).size).toBe(0);
    expect(none.kycDocument.findMany).not.toHaveBeenCalled();
  });
});
