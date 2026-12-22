import { labelForCode, loadOutletTypeDisplayNamesByCode } from './outlet-type-display';

/**
 * Code-keyed outlet-type display names (owner 2026-12-16 — Bajaj renamed SSS→"RLP", WHOLESALER→"BSC"; exports and
 * dashboards carry only the CODE). A tenant with no displayName (Deoleo) gets an EMPTY map ⇒ the fallback, unchanged.
 */
describe('loadOutletTypeDisplayNamesByCode + labelForCode', () => {
  const prismaWith = (rows: Array<{ displayName: string | null; outletType: { code: string } }>) => {
    const findMany = jest.fn(async () => rows);
    return { prisma: { outletTypeClientConfig: { findMany } } as never, findMany };
  };

  it('reads ONLY this tenant’s ENABLED configs, keyed by code; blank / null displayNames are skipped (trimmed)', async () => {
    const { prisma, findMany } = prismaWith([
      { displayName: ' RLP ', outletType: { code: 'SSS' } },
      { displayName: 'BSC', outletType: { code: 'WHOLESALER' } },
      { displayName: '   ', outletType: { code: 'SUB_STOCKIST' } },
      { displayName: null, outletType: { code: 'SSS_TOT' } },
    ]);
    const map = await loadOutletTypeDisplayNamesByCode(prisma, 'bajaj');
    expect(findMany).toHaveBeenCalledWith({
      where: { clientId: 'bajaj', isEnabled: true },
      select: { displayName: true, outletType: { select: { code: true, name: true } } },
    });
    expect([...map.entries()]).toEqual([['SSS', 'RLP'], ['WHOLESALER', 'BSC']]);
    expect(labelForCode(map, 'SSS', 'SSS')).toBe('RLP');
    expect(labelForCode(map, 'WHOLESALER', 'Wholesaler')).toBe('BSC');
    expect(labelForCode(map, 'SUB_STOCKIST', 'Sub-Stockist')).toBe('Sub-Stockist');
  });

  it('Deoleo (no displayName anywhere) → empty map ⇒ every fallback returned as-is', async () => {
    const { prisma } = prismaWith([
      { displayName: null, outletType: { code: 'SSS' } },
      { displayName: null, outletType: { code: 'WHOLESALER' } },
    ]);
    const map = await loadOutletTypeDisplayNamesByCode(prisma, 'deoleo');
    expect(map.size).toBe(0);
    expect(labelForCode(map, 'SSS', 'SSS')).toBe('SSS');
    expect(labelForCode(map, 'WHOLESALER', 'Wholesaler')).toBe('Wholesaler');
  });

  it('2026-12-21: a tenant with overrides → its un-renamed types read the global NAME (SSS_TOT → "SSS TOT"), never the raw code', async () => {
    const { prisma } = prismaWith([
      { displayName: 'RLP', outletType: { code: 'SSS', name: 'SSS' } },
      { displayName: 'BSC', outletType: { code: 'WHOLESALER', name: 'Wholesaler' } },
      { displayName: null, outletType: { code: 'SSS_TOT', name: 'SSS TOT' } },
    ] as never);
    const map = await loadOutletTypeDisplayNamesByCode(prisma, 'bajaj');
    expect(labelForCode(map, 'SSS', 'SSS')).toBe('RLP');
    expect(labelForCode(map, 'SSS_TOT', 'SSS_TOT')).toBe('SSS TOT');
    expect(labelForCode(map, 'SSS_TOT', 'SSS TOT')).toBe('SSS TOT');
    expect(labelForCode(map, 'UNKNOWN', 'UNKNOWN')).toBe('UNKNOWN'); // not enabled → fallback
  });

  it('2026-12-21: Deoleo (no overrides, names present) → still EMPTY ⇒ raw codes unchanged (byte-identical)', async () => {
    const { prisma } = prismaWith([
      { displayName: null, outletType: { code: 'SSS', name: 'SSS' } },
      { displayName: null, outletType: { code: 'SSS_TOT', name: 'SSS TOT' } },
    ] as never);
    const map = await loadOutletTypeDisplayNamesByCode(prisma, 'deoleo');
    expect(map.size).toBe(0);
    expect(labelForCode(map, 'SSS_TOT', 'SSS_TOT')).toBe('SSS_TOT');
  });

  it('labelForCode: null / undefined / empty code → the fallback', () => {
    const map = new Map([['SSS', 'RLP']]);
    expect(labelForCode(map, null, '')).toBe('');
    expect(labelForCode(map, undefined, 'x')).toBe('x');
    expect(labelForCode(map, '', 'No outlet type')).toBe('No outlet type');
  });
});
