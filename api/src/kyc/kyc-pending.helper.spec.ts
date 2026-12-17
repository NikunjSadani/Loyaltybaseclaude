import { loadPendingKycs, routedApproverCandidates, KYC_DUPLICATE_PENDING_MESSAGE } from './kyc-pending.helper';
import type { SalesHierarchyNode } from '../sales/sales-hierarchy.loader';

const node = (id: string, reportingToId: string | null, extra: Partial<SalesHierarchyNode> = {}): SalesHierarchyNode => ({
  id, reportingToId, userId: `u-${id}`, isActive: true, deletedAt: null, ...extra,
});

// ISR → SO → ASM → RSM
const NODES = [node('rsm', null), node('asm', 'rsm'), node('so', 'asm'), node('isr', 'so')];
const PEOPLE: Record<string, { name: string; role: string; level: string }> = {
  so: { name: 'Sunil', role: 'SALES_SO', level: 'Sales Officer' },
  asm: { name: 'Anita', role: 'SALES_ASM', level: 'Area Sales Manager' },
  rsm: { name: 'Ravi', role: 'SALES_STATE_HEAD', level: 'Regional Sales Manager' },
};

function fakePrisma(rows: unknown[]) {
  return {
    kycSubmission: { findMany: jest.fn().mockResolvedValue(rows) },
    salesUser: {
      findMany: jest.fn().mockImplementation(async (a: { where: { id: { in: string[] } } }) =>
        a.where.id.in.filter((id) => PEOPLE[id]).map((id) => ({
          id, user: { name: PEOPLE[id].name, role: PEOPLE[id].role }, hierarchyLevel: { name: PEOPLE[id].level },
        })),
      ),
    },
  };
}

const sub = (status: string, extra: Record<string, unknown> = {}) => ({
  id: `k-${status}`, partnerId: 'cp1', status, submittedAt: new Date('2026-12-01T00:00:00Z'), createdAt: new Date('2026-12-01T00:00:00Z'),
  userId: 'u-isr', submitterManagerChain: [], user: { name: 'Ishaan' }, ...extra,
});

describe('kyc-pending.helper', () => {
  it('the duplicate-guard message names the OUTLET, not the rep', () => {
    expect(KYC_DUPLICATE_PENDING_MESSAGE).toBe(
      "This outlet already has a KYC waiting for approval — it can't be submitted again until that's decided.",
    );
  });

  describe('routedApproverCandidates (KycService.assertRoutedApprover walk)', () => {
    it('single-stage: the first ACTIVE manager (skips a vacant SO)', () => {
      const nodes = [node('rsm', null), node('asm', 'rsm'), node('so', 'asm', { isActive: false }), node('isr', 'so')];
      expect(routedApproverCandidates(nodes[3], [], nodes, false)).toEqual(['asm']);
    });
    it('multi-level: every live+active manager up the chain, nearest first (walks THROUGH a deleted one)', () => {
      const nodes = [node('rsm', null), node('asm', 'rsm'), node('so', 'asm', { deletedAt: new Date() }), node('isr', 'so')];
      expect(routedApproverCandidates(nodes[3], [], nodes, true)).toEqual(['asm', 'rsm']);
    });
    it('removed submitter with a snapshot chain → the snapshot, not the live links', () => {
      const nodes = [node('rsm', null), node('asm', 'rsm'), node('so2', 'asm'), node('isr', 'so2', { deletedAt: new Date() })];
      expect(routedApproverCandidates(nodes[3], ['so-old', 'asm'], nodes, false)).toEqual(['asm']);
    });
    it('unknown submitter → nobody', () => {
      expect(routedApproverCandidates(undefined, [], NODES, false)).toEqual([]);
    });
  });

  describe('loadPendingKycs', () => {
    const base = { clientId: 'bajaj', partnerIds: ['cp1'], nodes: NODES };

    it('PENDING_SO_APPROVAL (single-stage) → the SO by name + designation', async () => {
      const prisma = fakePrisma([sub('PENDING_SO_APPROVAL')]);
      const m = await loadPendingKycs(prisma, { ...base, multiLevel: async () => false });
      expect(m.get('cp1')).toEqual({
        kycId: 'k-PENDING_SO_APPROVAL', status: 'PENDING_SO_APPROVAL', submittedAt: '2026-12-01T00:00:00.000Z',
        submittedByName: 'Ishaan', awaitingName: 'Sunil', awaitingRole: 'Sales Officer',
      });
    });

    it('PENDING_ASM_APPROVAL after the SO approved (multi-level) → the ASM, not the SO', async () => {
      const prisma = fakePrisma([sub('PENDING_ASM_APPROVAL')]);
      const m = await loadPendingKycs(prisma, { ...base, multiLevel: async () => true });
      expect(m.get('cp1')).toMatchObject({ awaitingName: 'Anita', awaitingRole: 'Area Sales Manager' });
    });

    it('no eligible person (role ↔ status mismatch, single-stage) → name null + the level label', async () => {
      // single-stage: first active manager is the SO, but the status asks for the ASM → nobody the guard accepts.
      const prisma = fakePrisma([sub('PENDING_ASM_APPROVAL')]);
      const m = await loadPendingKycs(prisma, { ...base, multiLevel: async () => false });
      expect(m.get('cp1')).toMatchObject({ awaitingName: null, awaitingRole: 'ASM' });
    });

    it('PENDING_GIFSY / SUBMITTED → the Gifsy KYC team; no hierarchy or flag read', async () => {
      const multiLevel = jest.fn(async () => true);
      const nodes = jest.fn(async () => NODES);
      const prisma = fakePrisma([sub('PENDING_GIFSY')]);
      const m = await loadPendingKycs(prisma, { clientId: 'bajaj', partnerIds: ['cp1'], nodes, multiLevel });
      expect(m.get('cp1')).toMatchObject({ awaitingName: null, awaitingRole: 'Gifsy KYC team' });
      expect(multiLevel).not.toHaveBeenCalled();
      expect(nodes).not.toHaveBeenCalled();
      expect(prisma.salesUser.findMany).not.toHaveBeenCalled();
    });

    it('a flag read failure degrades to single-stage (like KycService.isMultiLevelApproval)', async () => {
      const prisma = fakePrisma([sub('PENDING_SO_APPROVAL')]);
      const m = await loadPendingKycs(prisma, { ...base, multiLevel: async () => { throw new Error('x'); } });
      expect(m.get('cp1')).toMatchObject({ awaitingName: 'Sunil' });
    });

    it('ignores rows outside the in-flight set (DRAFT / REJECTED) and takes the newest per partner', async () => {
      const prisma = fakePrisma([
        sub('DRAFT', { id: 'k-draft' }),
        sub('PENDING_GIFSY', { id: 'k-new' }),
        sub('PENDING_SO_APPROVAL', { id: 'k-old' }),
      ]);
      const m = await loadPendingKycs(prisma, { ...base, multiLevel: async () => false });
      expect(m.get('cp1')?.kycId).toBe('k-new');
    });

    it('nothing in flight → empty; no partners → no query', async () => {
      const prisma = fakePrisma([sub('REJECTED')]);
      expect((await loadPendingKycs(prisma, { ...base, multiLevel: async () => false })).size).toBe(0);
      const p2 = fakePrisma([]);
      await loadPendingKycs(p2, { ...base, partnerIds: [], multiLevel: async () => false });
      expect(p2.kycSubmission.findMany).not.toHaveBeenCalled();
    });

    it('excludeSubmissionId + tenant scope reach the query', async () => {
      const prisma = fakePrisma([]);
      await loadPendingKycs(prisma, { ...base, excludeSubmissionId: 'k-self', multiLevel: async () => false });
      const where = prisma.kycSubmission.findMany.mock.calls[0][0].where;
      expect(where).toMatchObject({ id: { not: 'k-self' }, user: { clientId: 'bajaj' }, partnerId: { in: ['cp1'] } });
    });
  });
});
