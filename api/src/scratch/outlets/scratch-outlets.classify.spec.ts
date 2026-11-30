/**
 * WP-W2 — outlet-upload classification (pure): new / update / unchanged / conflict, KYC auto-link,
 * redeemed outlets keep binding/UPI/club ("kept"), list-mobile vs bound-mobile conflicts (M4), shared-mobile warnings.
 */
import { classifyScratchOutletRows, type ExistingScratchOutlet, type PortalOutletMatch } from './scratch-outlets.classify';
import type { ParsedScratchOutletRow } from './scratch-outlets.parse';

const row = (n: number, code: string, over: Partial<ParsedScratchOutletRow> = {}): ParsedScratchOutletRow => ({
  rowNumber: n,
  outletCode: code,
  outletCodeKey: code.trim().toUpperCase(),
  name: null,
  mobile: null,
  zone: null,
  extra: null,
  ...over,
});

const existing = (code: string, over: Partial<ExistingScratchOutlet> = {}): ExistingScratchOutlet => ({
  id: `so-${code}`,
  outletCode: code,
  outletCodeKey: code.toUpperCase(),
  name: null,
  nameSource: 'NONE',
  inList: true,
  uploadMobile: null,
  uploadZone: null,
  uploadExtra: null,
  matchedOutletId: null,
  matchedPartnerId: null,
  boundMobile: null,
  upiId: null,
  clubId: null,
  ...over,
});

function run(
  rows: ParsedScratchOutletRow[],
  ex: ExistingScratchOutlet[] = [],
  portal: Record<string, PortalOutletMatch[]> = {},
  others: ExistingScratchOutlet[] = [],
) {
  return classifyScratchOutletRows({
    rows,
    existingByKey: new Map(ex.map((e) => [e.outletCodeKey, e])),
    portalByKey: new Map(Object.entries(portal)),
    mobileHolders: [...ex, ...others],
  });
}

describe('classifyScratchOutletRows', () => {
  it('a new outlet: inList, name locked when given (D7), list mobile stored (M4)', () => {
    const c = run([row(2, 'abc1', { name: 'Sharma', mobile: '9876543210', zone: 'N' }), row(3, 'B2')]);
    expect(c.newRows).toHaveLength(2);
    expect(c.newRows[0].data).toMatchObject({ name: 'Sharma', nameSource: 'UPLOAD', inList: true, uploadMobile: '9876543210', uploadZone: 'N' });
    expect(c.newRows[1].data).toMatchObject({ name: null, nameSource: 'NONE', inList: true, uploadMobile: null });
  });

  it('KYC auto-link: exactly one portal outlet with the same code (any case) links outlet + partner', () => {
    const c = run([row(2, 'abc1')], [], { ABC1: [{ id: 'o1', outletCode: 'ABC1', partnerId: 'p1' }] });
    expect(c.newRows[0].data).toMatchObject({ matchedOutletId: 'o1', matchedPartnerId: 'p1' });
    expect(c.newRows[0].kycLink).toEqual({ outletId: 'o1', partnerId: 'p1', portalOutletCode: 'ABC1' });
  });

  it('two portal outlets differing only in case: NOT linked, warned loudly', () => {
    const c = run([row(2, 'abc1')], [], {
      ABC1: [
        { id: 'o1', outletCode: 'ABC1', partnerId: 'p1' },
        { id: 'o2', outletCode: 'abc1', partnerId: 'p2' },
      ],
    });
    expect(c.newRows[0].data.matchedOutletId ?? null).toBeNull();
    expect(c.newRows[0].warnings.join()).toMatch(/2 portal outlets/);
  });

  it('existing outlet created by a rep (not in list) becomes in-list and the upload name takes over and locks', () => {
    const c = run([row(2, 'X1', { name: 'Upload Name' })], [existing('x1', { inList: false, name: 'Rep typed', nameSource: 'REP' })]);
    expect(c.updateRows).toHaveLength(1);
    expect(c.updateRows[0].existingId).toBe('so-x1');
    expect(c.updateRows[0].data).toEqual({ inList: true, name: 'Upload Name', nameSource: 'UPLOAD' });
    expect(c.updateRows[0].changes.join(' | ')).toMatch(/not in list/);
  });

  it('blank cells keep the current values; identical row is "unchanged"', () => {
    const ex = existing('X1', { name: 'A', nameSource: 'UPLOAD', uploadMobile: '9876543210', uploadZone: 'N' });
    const c = run([row(2, 'x1')], [ex]);
    expect(c.unchangedRows).toHaveLength(1);
    expect(c.updateRows).toHaveLength(0);
  });

  it('a redeemed outlet: binding / UPI / club are reported KEPT (never written)', () => {
    const ex = existing('X1', { boundMobile: '9876543210', upiId: 'a@ok', clubId: 'c1' });
    const c = run([row(2, 'X1', { name: 'New', mobile: '9876543210' })], [ex]);
    expect(c.updateRows).toHaveLength(1);
    expect(Object.keys(c.updateRows[0].data)).not.toEqual(expect.arrayContaining(['boundMobile']));
    expect(c.updateRows[0].kept.join()).toMatch(/bound mobile/);
    expect(c.updateRows[0].expectBoundMobile).toBe('9876543210');
  });

  it('CONFLICT: list mobile differs from the mobile the outlet is already bound to — row not applied', () => {
    const ex = existing('X1', { boundMobile: '9876543210' });
    const c = run([row(2, 'X1', { name: 'N', mobile: '9123456789' })], [ex]);
    expect(c.updateRows).toHaveLength(0);
    expect(c.conflictRows).toHaveLength(1);
    expect(c.conflictRows[0].reasons.join()).toMatch(/already redeemed with mobile ••••3210/);
  });

  it('CONFLICT: list mobile already bound to ANOTHER outlet of the campaign', () => {
    const other = existing('OTHER', { boundMobile: '9123456789' });
    const c = run([row(2, 'NEW1', { mobile: '9123456789' })], [], {}, [other]);
    expect(c.newRows).toHaveLength(0);
    expect(c.conflictRows[0].reasons.join()).toMatch(/bound to outlet OTHER/);
  });

  it('warns (but applies) when two outlets would share one list mobile', () => {
    const dbOther = existing('OLD', { uploadMobile: '9000000001' });
    const c = run(
      [row(2, 'A', { mobile: '9000000000' }), row(3, 'B', { mobile: '9000000000' }), row(4, 'C', { mobile: '9000000001' })],
      [],
      {},
      [dbOther],
    );
    expect(c.newRows).toHaveLength(3);
    expect(c.newRows[0].warnings.join()).toMatch(/also the list mobile of outlet B/);
    expect(c.newRows[2].warnings.join()).toMatch(/OLD/);
  });

  it('no shared-mobile warning when the file moves the other outlet to a different mobile', () => {
    const dbOther = existing('OLD', { uploadMobile: '9000000001' });
    const c = run([row(2, 'C', { mobile: '9000000001' }), row(3, 'OLD', { mobile: '9000000002' })], [dbOther], {}, []);
    expect(c.newRows[0].warnings).toEqual([]);
  });

  it('existing link kept when the portal now has no / ambiguous match; re-linked when it changed to one match', () => {
    const ex = existing('X1', { matchedOutletId: 'o-old', matchedPartnerId: 'p-old' });
    expect(run([row(2, 'X1')], [ex]).unchangedRows).toHaveLength(1);
    const c = run([row(2, 'X1')], [ex], { X1: [{ id: 'o-new', outletCode: 'X1', partnerId: null }] });
    expect(c.updateRows[0].data).toEqual({ matchedOutletId: 'o-new', matchedPartnerId: null });
  });
});
