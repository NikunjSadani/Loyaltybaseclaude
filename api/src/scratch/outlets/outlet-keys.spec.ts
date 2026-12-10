/** Name-key fill (re-audit N1 / N2, final NIT1): id order + plain FOR UPDATE, loops until done, fails loudly; tenant + campaign scoped. */
import { fillOutletKeys } from './outlet-keys';

/* eslint-disable @typescript-eslint/no-explicit-any */
describe('fillOutletKeys', () => {
  it('reads unkeyed rows in id order with FOR UPDATE, writes the canonical keys, loops until none are left', async () => {
    const batch = (n: number, from = 0) => Array.from({ length: n }, (_, i) => ({ id: `o${from + i}`, name: 'Sharma-Stores.', beatName: i % 2 ? null : '...' }));
    const db: any = {
      $queryRaw: jest.fn().mockResolvedValueOnce(batch(1000)).mockResolvedValueOnce(batch(3, 1000)),
      $executeRaw: jest.fn(async () => 1),
    };
    await expect(fillOutletKeys(db, 'pladis', 'c1')).resolves.toBe(1003);
    const sql = db.$queryRaw.mock.calls[0][0].join('?');
    expect(sql).toMatch(/ORDER BY id/);
    expect(sql).toMatch(/FOR UPDATE/);
    expect(sql).not.toMatch(/SKIP LOCKED/); // never returns early while unkeyed rows exist
    expect(db.$queryRaw.mock.calls[0].slice(1, 3)).toEqual(['pladis', 'c1']);
    const [, ids, nks, bks] = db.$executeRaw.mock.calls[1];
    expect(ids).toEqual(['o1000', 'o1001', 'o1002']);
    expect(nks).toEqual(['sharma stores', 'sharma stores', 'sharma stores']);
    expect(bks).toEqual(['', null, '']); // "..." has no key ⇒ '' (never picked again); null beat stays null
  });

  it('never ends ⇒ fails loudly (no silent partial fill)', async () => {
    const full = Array.from({ length: 1000 }, (_, i) => ({ id: `o${i}`, name: 'x', beatName: null }));
    const db: any = { $queryRaw: jest.fn(async () => full), $executeRaw: jest.fn(async () => 1) };
    await expect(fillOutletKeys(db, 'pladis', 'c1')).rejects.toThrow(/could not be filled/);
  });
});
