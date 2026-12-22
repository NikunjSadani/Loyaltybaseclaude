import {
  loadPendingKycs, presentPendingKyc, kycDuplicatePendingMessage, KYC_DUPLICATE_PENDING_MESSAGE,
  type PendingKycRecord,
} from './kyc-pending.helper';
import { lastFieldApproval, liveApproverId, NO_ACTIVE_APPROVER_MESSAGE } from './kyc-live-approver';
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
  describe('liveApproverId / lastFieldApproval (kyc-live-approver)', () => {
    const RANK = new Map([['rsm', 4], ['asm', 3], ['asm1', 3], ['asm2', 3], ['so', 2], ['so1', 2], ['so2', 2], ['isr', 1]]);
    it('single-stage: the first live manager above the submitter (skips an inactive / vacant-login SO)', () => {
      for (const so of [node('so', 'asm', { isActive: false }), node('so', 'asm', { vacantLogin: true })]) {
        const nodes = [node('rsm', null), node('asm', 'rsm'), so, node('isr', 'so')];
        expect(liveApproverId({ submitter: nodes[3], chain: [], nodes, multiLevel: false })).toBe('asm');
      }
    });
    it('multi-level: after an SO-level approval → the first live manager in the REP\'S chain above SO; nobody yet → above the rep', () => {
      expect(liveApproverId({ submitter: NODES[3], chain: [], nodes: NODES, multiLevel: true, approvedRank: 2, rankOf: RANK })).toBe('asm');
      expect(liveApproverId({ submitter: NODES[3], chain: [], nodes: NODES, multiLevel: true, approvedRank: null, rankOf: RANK })).toBe('so');
    });
    it('multi-level: the approving SO1 MOVED under ASM2 → ASM1 (the rep\'s chain), never ASM2', () => {
      // SO1 approved, then moved under ASM2; the rep now reports to SO2 (under ASM1). The rep's chain: so2 → asm1 → rsm.
      // SO2 is not asked (the SO stage is done); ASM1 is next — never ASM2 (outside the rep's chain).
      const nodes = [node('rsm', null), node('asm1', 'rsm'), node('asm2', 'rsm'), node('so1', 'asm2'), node('so2', 'asm1'), node('isr', 'so2')];
      expect(liveApproverId({ submitter: nodes[5], chain: [], nodes, multiLevel: true, approvedRank: 2, rankOf: RANK })).toBe('asm1');
    });
    it('multi-level: a restructure putting the SO under the REP → the rep is never the approver', () => {
      // isr ← so1 (SO1 now reports to the ISR); isr → asm → rsm.
      const nodes = [node('rsm', null), node('asm', 'rsm'), node('isr', 'asm'), node('so1', 'isr')];
      expect(liveApproverId({ submitter: nodes[2], chain: [], nodes, multiLevel: true, approvedRank: 2, rankOf: RANK })).toBe('asm');
      // …and with nobody live above the rep → null, still never the rep.
      const lonely = [node('isr', null), node('so1', 'isr')];
      expect(liveApproverId({ submitter: lonely[0], chain: [], nodes: lonely, multiLevel: true, approvedRank: 2, rankOf: RANK })).toBeNull();
    });
    it('removed submitter with a snapshot chain → the snapshot (single: first live; multi: first live above the approved level)', () => {
      const nodes = [node('rsm', null), node('asm', 'rsm'), node('so2', 'asm'), node('isr', 'so2', { deletedAt: new Date() })];
      expect(liveApproverId({ submitter: nodes[3], chain: ['so-old', 'asm', 'rsm'], nodes, multiLevel: false })).toBe('asm');
      expect(liveApproverId({ submitter: nodes[3], chain: ['so-old', 'asm', 'rsm'], nodes, multiLevel: true, approvedRank: 3, rankOf: RANK })).toBe('rsm');
    });
    it('nobody live above → null; unknown submitter → null', () => {
      const nodes = [
        node('rsm', null, { deletedAt: new Date() }), node('asm', 'rsm', { vacantLogin: true }),
        node('so', 'asm', { isActive: false }), node('isr', 'so'),
      ];
      expect(liveApproverId({ submitter: nodes[3], chain: [], nodes, multiLevel: false })).toBeNull();
      expect(liveApproverId({ submitter: undefined, chain: [], nodes: NODES, multiLevel: false })).toBeNull();
    });
    it('the last approval of THIS round only (who + at which level); a rejection / bounce ends the round', () => {
      const fa = (to: string, by: string, from = 'PENDING_SO_APPROVAL') => ({ fromStatus: from, toStatus: to, changedByUserId: by, metadata: { stage: 'FIRST_APPROVER' } });
      expect(lastFieldApproval([fa('PENDING_ASM_APPROVAL', 'u-so')])).toEqual({ userId: 'u-so', approvedRank: 2 });
      expect(
        lastFieldApproval([
          { toStatus: 'PENDING_SO_APPROVAL', changedByUserId: 'u-isr', metadata: null },
          fa('REJECTED', 'u-asm'),
          fa('PENDING_ASM_APPROVAL', 'u-so'),
        ]),
      ).toBeNull();
      expect(lastFieldApproval([])).toBeNull();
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
        outletId: 'o1', outletName: 'Store One', outletCode: 'OC1', noActiveApprover: false, approverSalesUserId: 'so',
      });
    });

    it('PENDING_ASM_APPROVAL after the SO approved (multi-level, from the history) → the ASM, not the SO', async () => {
      const prisma = fakePrisma([sub('PENDING_ASM_APPROVAL')], [
        { kycSubmissionId: 'k-PENDING_ASM_APPROVAL', fromStatus: 'PENDING_SO_APPROVAL', toStatus: 'PENDING_ASM_APPROVAL', changedByUserId: 'u-so', metadata: { stage: 'FIRST_APPROVER' } },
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
      approverSalesUserId: 'so',
    };
    it('awaitingYou (2026-12-21, rebuilt on the live hierarchy 2026-12-22) = the viewer IS the live approver (canAct) AND openable with names', () => {
      const at = (viewer: { salesUserId: string | null; tokenRole?: string } | null, canOpen = true, canSeeNames = true, r = rec) =>
        presentPendingKyc(r, { forOutletId: 'o1', canOpen, canSeeNames, viewer }).awaitingYou;
      expect(at({ salesUserId: 'so', tokenRole: 'SALES_SO' })).toBe(true);
      // The token role no longer matters (the approve guard checks the PERSON): an NSM who is the live approver → true.
      expect(at({ salesUserId: 'nsm' }, true, true, { ...rec, approverSalesUserId: 'nsm', status: 'PENDING_RSM_APPROVAL' })).toBe(true);
      // Another manager up the chain (not the live approver) → false, whatever their role.
      expect(at({ salesUserId: 'asm', tokenRole: 'SALES_ASM' })).toBe(false);
      expect(at({ salesUserId: 'other-so', tokenRole: 'SALES_SO' })).toBe(false);
      expect(at(null)).toBe(false);
      expect(at({ salesUserId: null, tokenRole: 'SALES_SO' })).toBe(false);
      expect(at({ salesUserId: 'so', tokenRole: 'SALES_SO' }, false)).toBe(false);
      expect(at({ salesUserId: 'so', tokenRole: 'SALES_SO' }, true, false)).toBe(false);
      // Nobody live above the rep → never "your approval".
      expect(at({ salesUserId: 'so' }, true, true, { ...rec, noActiveApprover: true, approverSalesUserId: null })).toBe(false);
      // The internal approver id is never part of the public shape.
      expect('approverSalesUserId' in presentPendingKyc(rec, { forOutletId: 'o1', canOpen: true, canSeeNames: true })).toBe(false);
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
