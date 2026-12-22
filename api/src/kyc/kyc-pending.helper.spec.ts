import {
  loadPendingKycs, routedApproverCandidates, presentPendingKyc, kycDuplicatePendingMessage, KYC_DUPLICATE_PENDING_MESSAGE,
  type PendingKycRecord,
} from './kyc-pending.helper';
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
  userId: 'u-isr', submitterManagerChain: [], user: { name: 'Ishaan' }, outletId: 'o1', outlet: { name: 'Store One', outletCode: 'OC1' }, ...extra,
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
        submittedByName: 'Ishaan', awaitingName: 'Sunil', awaitingRole: 'Sales Officer', genericRole: 'SO',
        outletId: 'o1', outletName: 'Store One', outletCode: 'OC1', routedApproverIds: ['so'],
      });
    });

    it('2026-12-21: routedApproverIds = the assertRoutedApprover walk, NOT role-filtered (multi-level → SO, ASM, RSM); Gifsy → []', async () => {
      const m = await loadPendingKycs(fakePrisma([sub('PENDING_ASM_APPROVAL')]), { ...base, multiLevel: async () => true });
      expect(m.get('cp1')?.routedApproverIds).toEqual(['so', 'asm', 'rsm']);
      const g = await loadPendingKycs(fakePrisma([sub('PENDING_GIFSY')]), { ...base, multiLevel: async () => true });
      expect(g.get('cp1')?.routedApproverIds).toEqual([]);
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

    it('I2: EXACTLY the create() guard predicate — partnerId + in-flight statuses, NO submitter-tenant filter', async () => {
      // A KYC filed by a Gifsy admin (User row in another client) must still be detected.
      const prisma = fakePrisma([]);
      await loadPendingKycs(prisma, { ...base, excludeSubmissionId: 'k-self', multiLevel: async () => false });
      const where = prisma.kycSubmission.findMany.mock.calls[0][0].where;
      expect(where).toEqual({
        partnerId: { in: ['cp1'] },
        status: { in: ['SUBMITTED', 'UNDER_REVIEW', 'PENDING_SO_APPROVAL', 'PENDING_ASM_APPROVAL', 'PENDING_RSM_APPROVAL', 'PENDING_GIFSY'] },
        id: { not: 'k-self' },
      });
    });

    it('I2: a KYC submitted by a Gifsy admin (not in the hierarchy) → detected, waiting on the Gifsy KYC team', async () => {
      const prisma = fakePrisma([sub('SUBMITTED', { userId: 'gifsy-admin', user: { name: 'Gifsy Ops' } })]);
      const m = await loadPendingKycs(prisma, { ...base, multiLevel: async () => false });
      expect(m.get('cp1')).toMatchObject({ status: 'SUBMITTED', awaitingRole: 'Gifsy KYC team', awaitingName: null });
    });
  });

  describe('presentPendingKyc (I3 redaction, N1 filed-via)', () => {
    const rec: PendingKycRecord = {
      kycId: 'k1', status: 'PENDING_SO_APPROVAL', submittedAt: '2026-12-01T00:00:00.000Z', submittedByName: 'Ishaan',
      awaitingName: 'Sunil', awaitingRole: 'Sales Officer', genericRole: 'SO', outletId: 'o1', outletName: 'Store One', outletCode: 'OC1',
      routedApproverIds: ['so', 'asm'],
    };
    it('2026-12-21: awaitingYou = canFirstApprove(TOKEN role, status) AND routed AND openable with names', () => {
      const at = (viewer: { salesUserId: string | null; tokenRole: string } | null, canOpen = true, canSeeNames = true) =>
        presentPendingKyc(rec, { forOutletId: 'o1', canOpen, canSeeNames, viewer }).awaitingYou;
      expect(at({ salesUserId: 'so', tokenRole: 'SALES_SO' })).toBe(true);
      // Routed, but the TOKEN role can't act on PENDING_SO_APPROVAL → the guard would 403 → no button.
      expect(at({ salesUserId: 'asm', tokenRole: 'SALES_ASM' })).toBe(false);
      // Token role says SO but the node isn't routed (another branch) → false.
      expect(at({ salesUserId: 'other-so', tokenRole: 'SALES_SO' })).toBe(false);
      expect(at(null)).toBe(false);
      expect(at({ salesUserId: null, tokenRole: 'SALES_SO' })).toBe(false);
      expect(at({ salesUserId: 'so', tokenRole: 'SALES_SO' }, false)).toBe(false);
      expect(at({ salesUserId: 'so', tokenRole: 'SALES_SO' }, true, false)).toBe(false);
      // The internal id list is never part of the public shape.
      expect('routedApproverIds' in presentPendingKyc(rec, { forOutletId: 'o1', canOpen: true, canSeeNames: true })).toBe(false);
    });
    it('openable staff view → full names + link; same outlet → no filedVia', () => {
      expect(presentPendingKyc(rec, { forOutletId: 'o1', canOpen: true, canSeeNames: true })).toEqual({
        kycId: 'k1', status: 'PENDING_SO_APPROVAL', submittedAt: '2026-12-01T00:00:00.000Z', submittedByName: 'Ishaan',
        awaitingName: 'Sunil', awaitingRole: 'Sales Officer', filedViaOutlet: null, awaitingYou: false,
      });
    });
    it('caller cannot open → no link, no names, generic role ("the SO")', () => {
      expect(presentPendingKyc(rec, { forOutletId: 'o1', canOpen: false, canSeeNames: true })).toMatchObject({
        kycId: '', submittedByName: null, awaitingName: null, awaitingRole: 'SO',
      });
    });
    it('outlet-owner login → never staff names', () => {
      expect(presentPendingKyc(rec, { forOutletId: 'o1', canOpen: true, canSeeNames: false })).toMatchObject({
        submittedByName: null, awaitingName: null, awaitingRole: 'SO',
      });
    });
    it('N1: filed via ANOTHER outlet of the owner → filedViaOutlet (name hidden when redacted, code kept)', () => {
      expect(presentPendingKyc(rec, { forOutletId: 'o2', canOpen: true, canSeeNames: true }).filedViaOutlet).toEqual({ name: 'Store One', code: 'OC1' });
      expect(presentPendingKyc(rec, { forOutletId: 'o2', canOpen: false, canSeeNames: true }).filedViaOutlet).toEqual({ name: null, code: 'OC1' });
    });
    it('N1: the server message names the other outlet when filed via it', () => {
      expect(kycDuplicatePendingMessage(null)).toBe(KYC_DUPLICATE_PENDING_MESSAGE);
      expect(kycDuplicatePendingMessage('OC1')).toBe(
        "This outlet's owner already has a KYC waiting for approval (filed via outlet OC1) — it can't be submitted again until that's decided.",
      );
    });
  });
});
