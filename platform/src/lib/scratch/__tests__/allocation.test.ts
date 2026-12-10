// @vitest-environment node
/// <reference types="vitest/globals" />
/**
 * lib/scratch/allocation (WP-W4): fetch URLs/bodies, picker grouping (removed users separate — M3; inactive people
 * listed with a reason, never silently dropped), availability and count checks.
 * Run: npx vitest run src/lib/scratch/__tests__/allocation.test.ts
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  allocateTargets,
  availableToAllocate,
  canGiveInZone,
  countProblem,
  isHolderActor,
  zoneBanner,
  hasRemovedTeamFigures,
  newRequestKey,
  personLabel,
  removedPeopleOf,
  retrieveSources,
  scratchAllocationApi,
  type ScratchTeamPerson,
  type ScratchTeamView,
} from '../allocation';

const person = (id: string, extra: Partial<ScratchTeamPerson> = {}): ScratchTeamPerson => ({
  id,
  name: `Name ${id}`,
  employeeCode: `E${id}`,
  levelName: 'SO',
  levelCode: 'SO',
  level: 4,
  reportingToId: null,
  reportingToName: null,
  isActive: true,
  removed: false,
  balances: { g: { received: 0, allocated: 0, held: 0, selfRedeemed: 0, teamRedeemed: 0 } },
  ...extra,
});
const held = (n: number) => ({ g: { received: n, allocated: 0, held: n, selfRedeemed: 0, teamRedeemed: 0 } });

const view = (over: Partial<ScratchTeamView> = {}): ScratchTeamView => ({
  campaign: { id: 'c1', name: 'Diwali', code: 'DIW', liveState: 'LIVE', live: true, closedMessage: null },
  clubs: [{ id: 'g', name: 'Gold', sortOrder: 1 }],
  actor: { kind: 'SALES', canMove: true, me: person('me', { balances: held(7) }) },
  pool: null,
  members: [person('a', { balances: held(2) }), person('b'), person('c', { isActive: false })],
  removedHolders: [person('r', { removed: true, balances: held(3) })],
  removedHeldTotal: 3,
  ...over,
});

describe('scratchAllocationApi', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ ok: 1 }) })));
  });

  it('allocate / retrieve POST JSON to the campaign routes; preview is a GET with the query', async () => {
    await scratchAllocationApi.allocate('c/1', { idempotencyKey: 'k1234567', clubId: 'g', toSalesUserId: 'a', count: 2 });
    await scratchAllocationApi.retrieve('c1', { idempotencyKey: 'k1234567', clubId: 'g', fromSalesUserId: 'r', count: 1 });
    await scratchAllocationApi.previewRetrieval('c1', { clubId: 'g', fromSalesUserId: 'r x', count: 1 });
    const f = fetch as unknown as ReturnType<typeof vi.fn>;
    expect(f.mock.calls[0][0]).toBe('/api/scratch/campaigns/c%2F1/allocations');
    expect(JSON.parse(f.mock.calls[0][1].body)).toEqual({ idempotencyKey: 'k1234567', clubId: 'g', toSalesUserId: 'a', count: 2 });
    expect(f.mock.calls[1][0]).toBe('/api/scratch/campaigns/c1/retrievals');
    expect(f.mock.calls[2][0]).toBe('/api/scratch/campaigns/c1/retrievals/preview?clubId=g&fromSalesUserId=r%20x&count=1');
    expect(f.mock.calls[2][1]).toBeUndefined();
  });
});

describe('pickers', () => {
  it('allocate targets: active team only; inactive listed with a reason (not silently dropped)', () => {
    const { options, excluded } = allocateTargets(view());
    expect(options.map((o) => o.person.id)).toEqual(['a', 'b']);
    expect(excluded).toEqual([{ person: expect.objectContaining({ id: 'c' }), reason: expect.stringMatching(/inactive/) }]);
  });

  it('retrieve sources: holders of the club, removed users in their own group', () => {
    const s = retrieveSources(view(), 'g');
    expect(s.team.map((o) => o.person.id)).toEqual(['a']);
    expect(s.removed.map((o) => o.person.id)).toEqual(['r']);
    expect(s.removed[0].label).toMatch(/\(removed\) — holds 3/);
  });

  it('labels carry code + level so namesakes differ', () => {
    expect(personLabel({ name: 'Ravi', employeeCode: 'E1', levelName: 'SO', removed: false })).toBe('Ravi · E1 · SO');
  });
});

describe('availability + count', () => {
  it('SALES hand out what they hold; operators hand out the pool', () => {
    expect(availableToAllocate(view(), 'g')).toBe(7);
    expect(availableToAllocate(view({ actor: { kind: 'POOL', canMove: true, me: null }, pool: { g: { inPool: 40, allocatedFromPool: 0 } } }), 'g')).toBe(40);
  });

  it('countProblem', () => {
    expect(countProblem('', 5)).toMatch(/whole number/);
    expect(countProblem('2.5', 5)).toMatch(/whole number/);
    expect(countProblem('0', 5)).toMatch(/at least 1/);
    expect(countProblem('6', 5)).toMatch(/Only 5 cards/);
    expect(countProblem('5', 5)).toBeNull();
  });

  it('newRequestKey is unique and server-valid', () => {
    const a = newRequestKey();
    expect(a).not.toBe(newRequestKey());
    expect(a).toMatch(/^[A-Za-z0-9_-]{8,100}$/);
  });
});

describe('removedPeople (server 2026-12-07+)', () => {
  it('hasRemovedTeamFigures only when the server sent removedPeople (an empty list counts)', () => {
    expect(hasRemovedTeamFigures(view())).toBe(false);
    expect(hasRemovedTeamFigures(view({ removedPeople: [] }))).toBe(true);
  });

  it('removedPeopleOf = removedPeople ∪ removedHolders, each person once (removedPeople wins)', () => {
    const mgr = person('m', { removed: true });
    const r2 = person('r', { removed: true, balances: held(3), name: 'from removedPeople' });
    expect(removedPeopleOf(view()).map((p) => p.id)).toEqual(['r']);
    const both = removedPeopleOf(view({ removedPeople: [mgr, r2] }));
    expect(both.map((p) => p.id)).toEqual(['m', 'r']);
    expect(both[1].name).toBe('from removedPeople');
  });

  it('allocate targets never include removed people, even when removedPeople is sent', () => {
    const v = view({ removedPeople: [person('m', { removed: true })] });
    expect(allocateTargets(v).options.map((o) => o.person.id)).toEqual(['a', 'b']);
  });
});

describe('zonal admin (ZTMSE, 2026-12-10)', () => {
  const zonal = (status: 'OK' | 'NO_ZONE' | 'ZNM_INACTIVE' | 'ZNM_REMOVED' | 'ZNM_INVALID', znm = true) =>
    view({
      actor: {
        kind: 'ZONAL',
        canMove: true,
        me: person('zt', { isZonal: true, levelName: 'ZTMSE', levelCode: 'ZONAL', balances: held(9) }),
        zone: { znm: znm ? { id: 'z', name: 'Zara', employeeCode: 'E-Z', removed: status === 'ZNM_REMOVED' } : null, status, label: 'ZTMSE' },
      },
    });

  it('a ZTMSE hands out its OWN held stock (never the pool)', () => {
    expect(availableToAllocate(zonal('OK'), 'g')).toBe(9);
    expect(isHolderActor(zonal('OK'))).toBe(true);
    expect(isHolderActor(view({ actor: { kind: 'POOL', canMove: true, me: null }, pool: { g: { inPool: 4, allocatedFromPool: 0 } } }))).toBe(false);
  });

  it('giving needs a usable zone (OK / vacant ZNM); everyone else is never blocked', () => {
    expect(canGiveInZone(zonal('OK'))).toBe(true);
    expect(canGiveInZone(zonal('ZNM_INACTIVE'))).toBe(true);
    expect(canGiveInZone(zonal('ZNM_REMOVED'))).toBe(false);
    expect(canGiveInZone(zonal('NO_ZONE', false))).toBe(false);
    expect(canGiveInZone(zonal('ZNM_INVALID', false))).toBe(false);
    expect(canGiveInZone(view())).toBe(true);
  });

  it('banner: names the zone, or says plainly that it is not set (never silent); nothing for other roles', () => {
    expect(zoneBanner(zonal('OK'))).toEqual({ tone: 'info', text: expect.stringMatching(/^Your zone: Zara \(E-Z\)/) });
    expect(zoneBanner(zonal('NO_ZONE', false))!.text).toMatch(/^Zone not set — ask head office/);
    expect(zoneBanner(zonal('ZNM_INVALID', false))!.tone).toBe('warn');
    expect(zoneBanner(zonal('ZNM_REMOVED'))!.text).toMatch(/has been removed.*cannot give/);
    expect(zoneBanner(zonal('ZNM_INACTIVE'))!.text).toMatch(/vacant or inactive/);
    expect(zoneBanner(view())).toBeNull();
  });
});
