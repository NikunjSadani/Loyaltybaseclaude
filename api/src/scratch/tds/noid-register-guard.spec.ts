/** Register-upload guard (owner 2026-12-08, decision c): only for "Outlet beats + ISR mapping" clients. */
import { movedNoIdReferences } from './noid-register-guard';

/* eslint-disable @typescript-eslint/no-explicit-any */
const db = (on: boolean, outlets: unknown[]) =>
  ({
    client: { findUnique: jest.fn(async () => ({ features: { scratchCards: true, ...(on ? { scratchOutletMapping: true } : {}) } })) },
    scratchOutlet: {
      findMany: jest.fn(async ({ where }: any) => (where.id.in.includes('x1') && !where.id.in.includes('abc') ? [{ id: 'x1', outletCode: '999' }] : outlets)),
    },
  }) as any;

describe('movedNoIdReferences', () => {
  it('switch ON: an old NOID-<id> whose outlet now has an ID (or is "same shop") is refused with the ID to use', async () => {
    const d = db(true, [{ id: 'abc', outletCode: '55555', tdsSameAsOutletId: null }, { id: 'def', outletCode: '', tdsSameAsOutletId: 'x1' }, { id: 'ghi', outletCode: '', tdsSameAsOutletId: null }]);
    const m = await movedNoIdReferences(d, 'pladis', ['NOID-ABC', 'NOID-DEF', 'NOID-GHI', '12345']);
    expect(m.get('NOID-ABC')).toBe('Outlet ID "NOID-abc" is an old reference — this outlet is now 55555. Use Outlet ID 55555.');
    expect(m.get('NOID-DEF')).toMatch(/now 999/);
    expect(m.has('NOID-GHI')).toBe(false); // still no ID — the reference is right
    expect(d.scratchOutlet.findMany.mock.calls[0][0].where).toEqual({ clientId: 'pladis', id: { in: ['abc', 'def', 'ghi'] } });
  });

  it('switch OFF or no NOID key: no read, no refusal (every other client unchanged)', async () => {
    const off = db(false, [{ id: 'abc', outletCode: '55555' }]);
    expect((await movedNoIdReferences(off, 'deoleo', ['NOID-ABC'])).size).toBe(0);
    expect(off.scratchOutlet.findMany).not.toHaveBeenCalled();
    const none = db(true, []);
    expect((await movedNoIdReferences(none, 'pladis', ['12345'])).size).toBe(0);
    expect(none.client.findUnique).not.toHaveBeenCalled();
  });
});
