/** Card history — Gifsy edit / delete of a redemption (redemptions-admin, owner 2026-12-15). Pure buildTrail cases. */
import { buildTrail, PersonRef, TrailCardIn } from './card-history.rules';

const person = (id: string | null): PersonRef | null => (id ? ({ id, name: id === 'su1' ? 'Ravi Kumar' : id } as unknown as PersonRef) : null);
const t = (h: number) => new Date(Date.UTC(2026, 11, 10, h));

const card = (over: Partial<TrailCardIn> = {}): TrailCardIn => ({
  id: 'k1',
  createdAt: t(0),
  amountPaise: null,
  revealedAt: null,
  approvalStatus: null,
  approvedAt: null,
  approvedById: null,
  approvalRemark: null,
  approvalSubRemark: null,
  payoutStatus: 'NONE',
  utr: null,
  paidAt: null,
  payoutFailureReason: null,
  payoutUpdatedById: null,
  updatedAt: t(9),
  stockBatch: { createdAt: t(0), createdById: 'u-admin', source: 'FORM', fileName: null },
  redemption: null,
  exportLines: [],
  ...over,
});

const deleted = {
  at: t(5),
  kind: 'DELETE' as const,
  reason: 'Wrong outlet picked',
  actorId: 'u-gifsy',
  redeemedBySalesUserId: 'su1',
  before: {
    ref: 'SC-PL25-000001',
    redeemedAt: t(2).toISOString(),
    outlet: { outletCode: '100001', name: 'Ravi Kirana' },
    cards: [{ id: 'k1', amountPaise: '5000', revealedAt: t(3).toISOString() }],
  },
  after: {},
};

const ctx = (internal: boolean, team: Set<string> | null = null) => ({
  internal,
  campaignCode: 'PL25',
  team,
  above: null,
  person,
  actor: (id: string | null) => (id === 'u-gifsy' ? 'Gifsy admin' : id),
});

describe('card history — a deleted redemption stays visible on its cards', () => {
  it('rebuilds the REDEEMED step from the snapshot, then "Deleted by Gifsy" with the reason and who got the card back', () => {
    const trail = buildTrail(card({ redemptionChanges: [deleted] }), [], ctx(true));
    expect(trail.map((e) => e.type)).toEqual(['CREATED', 'REDEEMED', 'REDEMPTION_DELETED']);
    expect(trail[1]).toMatchObject({ ref: 'SC-PL25-000001', outlet: { code: '100001', name: 'Ravi Kirana' }, amountPaise: '5000' });
    expect(trail[2]).toMatchObject({ by: 'Gifsy admin', reason: 'Wrong outlet picked', ref: 'SC-PL25-000001', returnedTo: { id: 'su1', name: 'Ravi Kumar' } });
  });

  it('SALES: an unrevealed amount of the deleted redemption is never shown; a rep outside the team ⇒ folded away', () => {
    const unrevealed = { ...deleted, before: { ...deleted.before, cards: [{ id: 'k1', amountPaise: '5000', revealedAt: null }] } };
    const mine = buildTrail(card({ redemptionChanges: [unrevealed] }), [], ctx(false, new Set(['su1'])));
    const red = mine.find((e) => e.type === 'REDEEMED')!;
    expect(red.amountPaise).toBeNull();
    expect(red.amountHidden).toBe(true);
    expect(mine.some((e) => e.type === 'REDEMPTION_DELETED')).toBe(true);
    const other = buildTrail(card({ redemptionChanges: [unrevealed] }), [], ctx(false, new Set(['su-other'])));
    expect(other.some((e) => e.type === 'REDEMPTION_DELETED' || e.type === 'REDEEMED')).toBe(false);
  });

  it('an edit shows "Edited by Gifsy" with its change lines', () => {
    const trail = buildTrail(
      card({
        redemptionChanges: [
          { at: t(6), kind: 'EDIT', reason: 'Outlet typo', actorId: 'u-gifsy', redeemedBySalesUserId: 'su1', before: { ref: 'SC-PL25-000002' }, after: { changes: ['Outlet 100001 → 100002'] } },
        ],
      }),
      [],
      ctx(true),
    );
    expect(trail.at(-1)).toMatchObject({ type: 'REDEMPTION_EDITED', reason: 'Outlet typo', ref: 'SC-PL25-000002', changes: ['Outlet 100001 → 100002'] });
  });
});
