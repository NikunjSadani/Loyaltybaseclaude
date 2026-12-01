import { HIERARCHY_MAX_HOPS } from '../../sales/sales-hierarchy-access.helper';
import { describeZoneBreak, isZoneLevel, labelForZoneKey, tenantScopedWalkNode, zoneKeyOf, zoneLabelOf, zoneWalk, ZoneWalkNode } from './zone-of';

const n = (id: string, reportingToId: string | null, code: string | null): ZoneWalkNode => ({
  id,
  reportingToId,
  hierarchyLevel: code ? { code } : null,
});
const tree = (...nodes: ZoneWalkNode[]) => new Map(nodes.map((x) => [x.id, x]));

describe('zoneKeyOf — zone = nearest ZNM at/above the rep (§3.2, owner 2026-12-01)', () => {
  const base = [
    n('nsm', null, 'NSM'),
    n('znm-n', 'nsm', 'ZNM'),
    n('rsm', 'znm-n', 'RSM'),
    n('asm', 'rsm', 'ASM'),
    n('so', 'asm', 'SO'),
    n('xsr', 'so', 'XSR'),
  ];

  it('rep → SO → ASM → RSM → ZNM gives that ZNM id', () => {
    expect(zoneKeyOf('xsr', tree(...base))).toBe('znm-n');
  });

  it('the ZNM itself is in its own zone (at or above)', () => {
    expect(zoneKeyOf('znm-n', tree(...base))).toBe('znm-n');
  });

  it('a rep reporting straight to the NSM, and the NSM itself ⇒ UNZONED', () => {
    const t = tree(...base, n('direct', 'nsm', 'XSR'));
    expect(zoneKeyOf('direct', t)).toBe('UNZONED');
    expect(zoneKeyOf('nsm', t)).toBe('UNZONED');
  });

  // Vacancy (soft-deleted / inactive ZNM or manager) is a LOADER concern — the walk only sees reportingToId + level
  // code. That the loaders return deleted rows is proven against real Postgres in test/scratch-zone.e2e-spec.ts.

  it('a natural top (no ZNM, no manager) is UNZONED and NOT broken', () => {
    expect(zoneWalk('direct', tree(...base, n('direct', 'nsm', 'XSR')))).toEqual({ key: 'UNZONED', broken: null });
    expect(zoneWalk('xsr', tree(...base))).toEqual({ key: 'znm-n', broken: null });
  });

  it('two reps under different ZNMs get different keys', () => {
    const t = tree(...base, n('znm-s', 'nsm', 'ZNM'), n('so-s', 'znm-s', 'SO'), n('xsr-s', 'so-s', 'XSR'));
    expect(zoneKeyOf('xsr', t)).toBe('znm-n');
    expect(zoneKeyOf('xsr-s', t)).toBe('znm-s');
  });

  it('broken chain (manager not in the tenant) / unknown rep / cycle ⇒ UNZONED (key only)', () => {
    expect(zoneKeyOf('x', tree(n('x', 'ghost', 'XSR')))).toBe('UNZONED');
    expect(zoneKeyOf('nobody', tree(...base))).toBe('UNZONED');
    expect(zoneKeyOf('a', tree(n('a', 'b', 'XSR'), n('b', 'a', 'SO')))).toBe('UNZONED');
  });

  it('a broken chain is REPORTED with its reason and the broken edge — never silently "no ZNM above"', () => {
    expect(zoneWalk('x', tree(n('so', 'ghost', 'SO'), n('x', 'so', 'XSR')))).toEqual({
      key: 'UNZONED',
      broken: { reason: 'DANGLING', from: 'so', to: 'ghost' },
    });
    expect(zoneWalk('nobody', tree(...base))).toEqual({ key: 'UNZONED', broken: { reason: 'DANGLING', from: null, to: 'nobody' } });
    expect(zoneWalk('a', tree(n('a', 'b', 'XSR'), n('b', 'c', 'SO'), n('c', 'b', 'ASM')))).toEqual({
      key: 'UNZONED',
      broken: { reason: 'CYCLE', from: 'c', to: 'b' },
    });
    // self-loop
    expect(zoneWalk('s', tree(n('s', 's', 'XSR')))).toEqual({ key: 'UNZONED', broken: { reason: 'CYCLE', from: 's', to: 's' } });
  });

  /** A straight chain p0 (rep) → p1 → … → pN; pN has `topCode`. */
  const chain = (hops: number, topCode: string, topParent: string | null = null) => {
    const nodes: ZoneWalkNode[] = [];
    for (let i = 0; i <= hops; i++) nodes.push(n(`p${i}`, i < hops ? `p${i + 1}` : topParent, i === hops ? topCode : 'XSR'));
    return tree(...nodes);
  };

  it(`hop bound = HIERARCHY_MAX_HOPS (${HIERARCHY_MAX_HOPS}) managers above the rep — exactly, no off-by-one`, () => {
    // ZNM exactly MAX hops above ⇒ found.
    expect(zoneWalk('p0', chain(HIERARCHY_MAX_HOPS, 'ZNM'))).toEqual({ key: `p${HIERARCHY_MAX_HOPS}`, broken: null });
    // ZNM one hop further ⇒ NOT found; the walk reports TOO_DEEP at the edge it refused to follow.
    expect(zoneWalk('p0', chain(HIERARCHY_MAX_HOPS + 1, 'ZNM'))).toEqual({
      key: 'UNZONED',
      broken: { reason: 'TOO_DEEP', from: `p${HIERARCHY_MAX_HOPS}`, to: `p${HIERARCHY_MAX_HOPS + 1}` },
    });
    // A natural top exactly MAX hops above is a clean "no ZNM" (not broken).
    expect(zoneWalk('p0', chain(HIERARCHY_MAX_HOPS, 'NSM'))).toEqual({ key: 'UNZONED', broken: null });
  });

  it('describeZoneBreak spells the edge out in plain words with the people named', () => {
    const who = (id: string | null) => (id === 'so' ? 'Ravi · SO1' : id === 'b' ? 'B · B1' : id === 'c' ? 'C · C1' : null);
    expect(describeZoneBreak({ reason: 'DANGLING', from: 'so', to: 'ghost' }, who)).toBe(
      "Ravi · SO1 reports to someone who is not in this company's hierarchy",
    );
    expect(describeZoneBreak({ reason: 'DANGLING', from: null, to: 'nobody' }, who)).toBe(
      "This person is not in this company's hierarchy",
    );
    expect(describeZoneBreak({ reason: 'CYCLE', from: 'c', to: 'b' }, who)).toBe('Reporting loop: C · C1 reports to B · B1, who is below them');
    expect(describeZoneBreak({ reason: 'TOO_DEEP', from: 'so', to: 'b' }, who)).toBe(
      `More than ${HIERARCHY_MAX_HOPS} levels of managers above this person (stopped at Ravi · SO1)`,
    );
  });

  it('matches the level CODE (trimmed, any case), never a renamed label', () => {
    expect(isZoneLevel('ZNM')).toBe(true);
    expect(isZoneLevel(' znm ')).toBe(true);
    expect(isZoneLevel('Zonal Manager')).toBe(false);
    expect(isZoneLevel(null)).toBe(false);
  });
});

describe('tenantScopedWalkNode', () => {
  it("a level row of ANOTHER tenant never makes a person a ZNM here (matches the draw's tenant-scoped join)", () => {
    const foreign = { id: 'x', reportingToId: null, hierarchyLevel: { code: 'ZNM', clientId: 'other' } };
    expect(tenantScopedWalkNode(foreign, 't1').hierarchyLevel).toBeNull();
    const own = { ...foreign, hierarchyLevel: { code: 'ZNM', clientId: 't1' } };
    expect(tenantScopedWalkNode(own, 't1')).toBe(own);
    expect(zoneKeyOf('x', tree(tenantScopedWalkNode(foreign, 't1')))).toBe('UNZONED');
  });
});

describe('zone labels', () => {
  const live = { employeeCode: 'PLD-ZNM', isActive: true, deletedAt: null, user: { name: 'Test ZNM North' } };

  it('filled ZNM ⇒ "Name · CODE"', () => {
    expect(zoneLabelOf(live)).toBe('Test ZNM North · PLD-ZNM');
  });

  it('vacant ZNM (deleted or inactive) ⇒ the code alone', () => {
    expect(zoneLabelOf({ ...live, deletedAt: new Date() })).toBe('PLD-ZNM');
    expect(zoneLabelOf({ ...live, isActive: false })).toBe('PLD-ZNM');
    expect(zoneLabelOf({ ...live, user: null })).toBe('PLD-ZNM');
  });

  it('stored key ⇒ label; UNZONED ⇒ "No zone"; unknown / legacy key shown as-is', () => {
    const m = new Map([['znm-1', live]]);
    expect(labelForZoneKey('znm-1', m)).toBe('Test ZNM North · PLD-ZNM');
    expect(labelForZoneKey('UNZONED', m)).toBe('No zone');
    expect(labelForZoneKey(null, m)).toBe('No zone');
    expect(labelForZoneKey('NORTH', m)).toBe('NORTH');
  });
});
