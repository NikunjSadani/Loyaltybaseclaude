import {
  loadPendingKycs, presentPendingKyc, kycDuplicatePendingMessage, KYC_DUPLICATE_PENDING_MESSAGE,
  type PendingKycRecord,
} from './kyc-pending.helper';
import { lastFieldApproverUserId, liveApproverId, NO_ACTIVE_APPROVER_MESSAGE } from './kyc-live-approver';
import type { SalesHierarchyNode } from '../sales/sales-hierarchy.loader';

const node = (id: string, reportingToId: string | null, extra: Partial<SalesHierarchyNode> = {}): SalesHierarchyNode => ({
  id, reportingToId, userId: `u-${id}`, isActive: true, deletedAt: null, ...extra,
});

// ISR → SO → ASM → RSM
const NODES = [node('rsm', null), node('asm', 'rsm'), node('so', 'asm'), node('isr', 'so')];
const PEOPLE: Record<string, { name: string; role: string; code: string; level: string }> = {
  so: { name: 'Sunil', role: 'SALES_SO', code: 'SO', level: 'Sales Officer' },
  asm: { name: 'Anita', role: 'SALES_ASM', code: 'ASM', level: 'Area Sales Manager' },
  rsm: { name: 'Ravi', role: 'SALES_STATE_HEAD', code: 'RSM', level: 'Regional Sales Manager' },
};

function fakePrisma(rows: unknown[], history: unknown[] = []) {
  return {
    kycSubmission: { findMany: jest.fn().mockResolvedValue(rows) },
    kycStatusHistory: { findMany: jest.fn().mockResolvedValue(history) },
    salesUser: {
      findMany: jest.fn().mockImplementation(async (a: { where: { id: { in: string[] } } }) =>
        a.where.id.in.filter((id) => PEOPLE[id]).map((id) => ({
          id, userId: `u-${id}`, user: { name: PEOPLE[id].name, role: PEOPLE[id].role },
          hierarchyLevel: { code: PEOPLE[id].code, name: PEOPLE[id].level },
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

  // "Follow the LIVE hierarchy" (owner 2026-12-22) — the approver walk the approve / reject guard uses.
  describe('liveApproverId / lastFieldApproverUserId (kyc-live-approver)', () => {
    it('single-stage: the first live manager above the submitter (skips an inactive / vacant-login SO)', () => {
      for (const so of [node('so', 'asm', { isActive: false }), node('so', 'asm', { vacantLogin: true })]) {
        const nodes = [node('rsm', null), node('asm', 'rsm'), so, node('isr', 'so')];
        expect(liveApproverId({ submitter: nodes[3], chain: [], nodes, multiLevel: false, lastApproverNodeId: null })).toBe('asm');
      }
    });
    it('multi-level: above the LAST approver (SO approved → ASM); nobody approved yet → above the submitter', () => {
      expect(liveApproverId({ submitter: NODES[3], chain: [], nodes: NODES, multiLevel: true, lastApproverNodeId: 'so' })).toBe('asm');
      expect(liveApproverId({ submitter: NODES[3], chain: [], nodes: NODES, multiLevel: true, lastApproverNodeId: null })).toBe('so');
    });
    it('removed submitter with a snapshot chain → the snapshot (single: first live; multi: first live after the last approver)', () => {
      const nodes = [node('rsm', null), node('asm', 'rsm'), node('so2', 'asm'), node('isr', 'so2', { deletedAt: new Date() })];
      expect(liveApproverId({ submitter: nodes[3], chain: ['so-old', 'asm', 'rsm'], nodes, multiLevel: false, lastApproverNodeId: null })).toBe('asm');
      expect(liveApproverId({ submitter: nodes[3], chain: ['so-old', 'asm', 'rsm'], nodes, multiLevel: true, lastApproverNodeId: 'asm' })).toBe('rsm');
    });
    it('nobody live above → null; unknown submitter → null', () => {
      const nodes = [
        node('rsm', null, { deletedAt: new Date() }), node('asm', 'rsm', { vacantLogin: true }),
        node('so', 'asm', { isActive: false }), node('isr', 'so'),
      ];
      expect(liveApproverId({ submitter: nodes[3], chain: [], nodes, multiLevel: false, lastApproverNodeId: null })).toBeNull();
      expect(liveApproverId({ submitter: undefined, chain: [], nodes: NODES, multiLevel: false, lastApproverNodeId: null })).toBeNull();
    });
    it('the last approver of THIS cycle only: a rejection / bounce ends the cycle', () => {
      const fa = (to: string, by: string) => ({ toStatus: to, changedByUserId: by, metadata: { stage: 'FIRST_APPROVER' } });
      expect(lastFieldApproverUserId([fa('PENDING_ASM_APPROVAL', 'u-so')])).toBe('u-so');
      expect(
        lastFieldApproverUserId([
          { toStatus: 'PENDING_SO_APPROVAL', changedByUserId: 'u-isr', metadata: null },
          fa('REJECTED', 'u-asm'),
          fa('PENDING_ASM_APPROVAL', 'u-so'),
        ]),
      ).toBeNull();
      expect(lastFieldApproverUserId([])).toBeNull();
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
        outletId: 'o1', outletName: 'Store One', outletCode: 'OC1', noActiveApprover: false,
      });
    });

    it('PENDING_ASM_APPROVAL after the SO approved (multi-level, from the history) → the ASM, not the SO', async () => {
      const prisma = fakePrisma([sub('PENDING_ASM_APPROVAL')], [
        { kycSubmissionId: 'k-PENDING_ASM_APPROVAL', toStatus: 'PENDING_ASM_APPROVAL', changedByUserId: 'u-so', metadata: { stage: 'FIRST_APPROVER' } },
      ]);
      const m = await loadPendingKycs(prisma, { ...base, multiLevel: async () => true });
      expect(m.get('cp1')).toMatchObject({ status: 'PENDING_ASM_APPROVAL', awaitingName: 'Anita', awaitingRole: 'Area Sales Manager' });
    });

    it('live hierarchy: stored level ≠ live approver → the LIVE person + level (stored ASM, SO now live → the SO)', async () => {
      const prisma = fakePrisma([sub('PENDING_ASM_APPROVAL')]);
      const m = await loadPendingKycs(prisma, { ...base, multiLevel: async () => false });
      expect(m.get('cp1')).toMatchObject({ status: 'PENDING_SO_APPROVAL', awaitingName: 'Sunil', awaitingRole: 'Sales Officer', genericRole: 'SO' });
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

    // The prod stuck case: XSR → SO position held by a vacant login (no real phone / "Vacant") → real ASM.
    it('vacant SO login → the panel names the ASM, whether the KYC is stored at SO (pre-fix routing) or at ASM', async () => {
      const nodes = [node('rsm', null), node('asm', 'rsm'), node('so', 'asm', { vacantLogin: true }), node('isr', 'so')];
      for (const stored of ['PENDING_SO_APPROVAL', 'PENDING_ASM_APPROVAL']) {
        for (const multi of [false, true]) {
          const prisma = fakePrisma([sub(stored)]);
          const m = await loadPendingKycs(prisma, { ...base, nodes, multiLevel: async () => multi });
          expect(m.get('cp1')).toMatchObject({
            status: 'PENDING_ASM_APPROVAL', awaitingName: 'Anita', awaitingRole: 'Area Sales Manager', noActiveApprover: false,
          });
        }
      }
    });

    it('nobody live above the rep → the LOUD no-approver state (staff); an outlet owner gets only the generic level', async () => {
      const nodes = [
        node('rsm', null, { deletedAt: new Date() }), node('asm', 'rsm', { isActive: false }),
        node('so', 'asm', { vacantLogin: true }), node('isr', 'so'),
      ];
      const prisma = fakePrisma([sub('PENDING_SO_APPROVAL')]);
      const rec = (await loadPendingKycs(prisma, { ...base, nodes, multiLevel: async () => false })).get('cp1')!;
      expect(rec).toMatchObject({ awaitingName: null, awaitingRole: NO_ACTIVE_APPROVER_MESSAGE, noActiveApprover: true });
      expect(presentPendingKyc(rec, { forOutletId: 'o1', canOpen: true, canSeeNames: true })).toMatchObject({
        noActiveApprover: true, awaitingRole: NO_ACTIVE_APPROVER_MESSAGE,
      });
      const owner = presentPendingKyc(rec, { forOutletId: 'o1', canOpen: true, canSeeNames: false });
      expect(owner).toMatchObject({ awaitingRole: 'SO' });
      expect(owner).not.toHaveProperty('noActiveApprover');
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
      noActiveApprover: false,
    };
    it('openable staff view → full names + link; same outlet → no filedVia', () => {
      expect(presentPendingKyc(rec, { forOutletId: 'o1', canOpen: true, canSeeNames: true })).toEqual({
        kycId: 'k1', status: 'PENDING_SO_APPROVAL', submittedAt: '2026-12-01T00:00:00.000Z', submittedByName: 'Ishaan',
        awaitingName: 'Sunil', awaitingRole: 'Sales Officer', filedViaOutlet: null,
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
