/**
 * WP-W2 — outlet-upload classification (pure): new / update / unchanged / conflict, KYC auto-link,
 * redeemed outlets keep binding/UPI/club ("kept"), list-mobile vs bound-mobile conflicts (M4), shared list mobiles
 * REJECTED (owner 2026-11-30 — every row of that mobile, in the file or vs an existing outlet, with a reason).
 */
import { classifyScratchOutletRows, type ClassifyInput, type ExistingScratchOutlet, type IsrResolution, type PortalOutletMatch } from './scratch-outlets.classify';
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

  it('REJECTS every row that shares a list mobile with another row of the file — each naming the other rows (owner 2026-11-30)', () => {
    const c = run([
      row(2, 'A', { mobile: '9000000000' }),
      row(3, 'B', { mobile: '9000000000' }),
      row(4, 'C', { mobile: '9000000000' }),
      row(5, 'D', { mobile: '9000000009' }),
    ]);
    expect(c.rejectedRows.map((r) => r.rowNumber)).toEqual([2, 3, 4]);
    expect(c.rejectedRows.every((r) => r.kind === 'REJECTED')).toBe(true);
    expect(c.rejectedRows[0].reasons.join()).toMatch(/rows 3, 4 \(outlets B, C\)/);
    expect(c.rejectedRows[1].reasons.join()).toMatch(/rows 2, 4 \(outlets A, C\)/);
    expect(c.rejectedRows[2].reasons.join()).toMatch(/rows 2, 3 \(outlets A, B\)/);
    expect(c.rejectedRows[0].reasons.join()).toMatch(/••••0000/);
    expect(c.rejectedRows[0].reasons.join()).not.toMatch(/9000000000/); // masked
    // nothing of that mobile is written; the unique-mobile row is applied with no warning
    expect(c.newRows.map((r) => r.outletCode)).toEqual(['D']);
    expect(c.newRows[0].warnings).toEqual([]);
    expect(c.conflictRows).toEqual([]);
  });

  it('REJECTS a row whose mobile is the list mobile of an existing DIFFERENT outlet of the campaign — naming that outlet ID', () => {
    const dbOther = existing('OLD', { uploadMobile: '9000000001' });
    const c = run([row(2, 'C', { mobile: '9000000001' }), row(3, 'E', { mobile: '9000000002' })], [], {}, [dbOther]);
    expect(c.rejectedRows.map((r) => r.rowNumber)).toEqual([2]);
    expect(c.rejectedRows[0].reasons.join()).toMatch(/list mobile of outlet OLD/);
    expect(c.newRows.map((r) => r.outletCode)).toEqual(['E']);
  });

  it('file + campaign sharing together: one reason names both the other rows and the existing outlet', () => {
    const dbOther = existing('OLD', { uploadMobile: '9000000001' });
    const c = run([row(2, 'A', { mobile: '9000000001' }), row(7, 'B', { mobile: '9000000001' })], [], {}, [dbOther]);
    expect(c.rejectedRows.map((r) => r.rowNumber)).toEqual([2, 7]);
    expect(c.rejectedRows[0].reasons.join()).toMatch(/row 7 \(outlet B\)/);
    expect(c.rejectedRows[0].reasons.join()).toMatch(/outlet OLD/);
  });

  it('the same outlet keeping its own mobile is not "sharing"', () => {
    const ex = existing('X1', { uploadMobile: '9000000001' });
    const c = run([row(2, 'x1', { mobile: '9000000001', name: 'N' })], [ex]);
    expect(c.rejectedRows).toEqual([]);
    expect(c.updateRows).toHaveLength(1);
  });

  it('not rejected when the file moves the other outlet to a different mobile', () => {
    const dbOther = existing('OLD', { uploadMobile: '9000000001' });
    const c = run([row(2, 'C', { mobile: '9000000001' }), row(3, 'OLD', { mobile: '9000000002' })], [dbOther], {}, []);
    expect(c.rejectedRows).toEqual([]);
    expect(c.newRows[0].warnings).toEqual([]);
    expect(c.updateRows.map((r) => r.outletCode)).toEqual(['OLD']);
  });

  it('a blank mobile for the other outlet in the file KEEPS its mobile → still a clash', () => {
    const dbOther = existing('OLD', { uploadMobile: '9000000001' });
    const c = run([row(2, 'C', { mobile: '9000000001' }), row(3, 'OLD', { name: 'Renamed' })], [dbOther], {}, []);
    expect(c.rejectedRows.map((r) => r.outletCode)).toEqual(['C']);
    expect(c.updateRows.map((r) => r.outletCode)).toEqual(['OLD']);
  });

  it('if the move-away row is itself not applied, the outlet keeps its mobile → the row taking it is rejected too', () => {
    // OLD is redeemed with …0009 → its move to …0003 is a CONFLICT (not applied) → it keeps list mobile …0001.
    const dbOther = existing('OLD', { uploadMobile: '9000000001', boundMobile: '9000000009' });
    const c = run([row(2, 'OLD', { mobile: '9000000003' }), row(3, 'C', { mobile: '9000000001' })], [dbOther], {}, []);
    expect(c.conflictRows.map((r) => r.outletCode)).toEqual(['OLD']);
    expect(c.rejectedRows.map((r) => r.outletCode)).toEqual(['C']);
    expect(c.rejectedRows[0].reasons.join(' ')).toMatch(/list mobile of outlet OLD/);
  });

  it('a mobile BOUND to another outlet stays one CONFLICT reason (not repeated as a list-mobile rejection)', () => {
    const other = existing('OTHER', { uploadMobile: '9123456789', boundMobile: '9123456789' });
    const c = run([row(2, 'NEW1', { mobile: '9123456789' })], [], {}, [other]);
    expect(c.conflictRows).toHaveLength(1);
    expect(c.conflictRows[0].reasons).toHaveLength(1);
    expect(c.conflictRows[0].reasons[0]).toMatch(/bound to outlet OTHER/);
    expect(c.rejectedRows).toEqual([]);
  });

  it('a chain: a rejected row keeps its old mobile, which then rejects the row that wanted it', () => {
    // P moves …0001 → …0005 but …0005 is shared in-file with Q → P rejected → P keeps …0001 → R (wants …0001) rejected.
    const p = existing('P', { uploadMobile: '9000000001' });
    const c = run(
      [row(2, 'P', { mobile: '9000000005' }), row(3, 'Q', { mobile: '9000000005' }), row(4, 'R', { mobile: '9000000001' })],
      [p],
      {},
      [],
    );
    expect(c.rejectedRows.map((r) => r.outletCode)).toEqual(['P', 'Q', 'R']);
    expect(c.rejectedRows[2].reasons.join()).toMatch(/list mobile of outlet P/);
  });

  it('existing link kept when the portal now has no / ambiguous match; re-linked when it changed to one match', () => {
    const ex = existing('X1', { matchedOutletId: 'o-old', matchedPartnerId: 'p-old' });
    expect(run([row(2, 'X1')], [ex]).unchangedRows).toHaveLength(1);
    const c = run([row(2, 'X1')], [ex], { X1: [{ id: 'o-new', outletCode: 'X1', partnerId: null }] });
    expect(c.updateRows[0].data).toEqual({ matchedOutletId: 'o-new', matchedPartnerId: null });
  });
});

describe('"Outlet beats + ISR mapping" (switch on — owner 2026-12-07)', () => {
  const ISR: Record<string, IsrResolution> = {
    ISR1: { salesUserId: 'su-isr1', label: 'ISR1 · Ravi' },
    ISR2: { salesUserId: 'su-isr2', label: 'ISR2 · Asha' },
    GONE: { error: 'ISR ID "gone" was removed from the sales team. Not applied' },
  };
  const m = (rows: ParsedScratchOutletRow[], ex: ExistingScratchOutlet[] = [], over: Partial<ClassifyInput> = {}) =>
    classifyScratchOutletRows({
      rows,
      existingByKey: new Map(ex.filter((e) => e.outletCode).map((e) => [e.outletCodeKey, e])),
      portalByKey: new Map(),
      mobileHolders: ex,
      mapping: true,
      existingByRef: new Map(ex.map((e) => [e.id, e])),
      isrByCode: new Map(Object.entries(ISR)),
      isrLabelById: new Map([['su-isr1', 'ISR1 · Ravi']]),
      ...over,
    });
  const keep = { kind: 'keep' } as const;
  const set = (code: string) => ({ kind: 'set' as const, code });

  it('NEW: beat + mapped ISR stored', () => {
    const c = m([row(2, 'N1', { beatId: 'B1', beatName: 'Mon', isr: set('isr1') })]);
    expect(c.newRows[0].data).toMatchObject({ beatId: 'B1', beatName: 'Mon', mappedSalesUserId: 'su-isr1' });
    expect(c.newRows[0]).toMatchObject({ isr: 'ISR1 · Ravi', beatName: 'Mon' });
  });

  it('unknown / removed ISR ID → REJECTED with the reason (never half-applied)', () => {
    const c = m([row(2, 'N1', { isr: set('nobody') }), row(3, 'N2', { isr: set('gone') })]);
    expect(c.newRows).toEqual([]);
    expect(c.rejectedRows.map((r) => r.reasons.join())).toEqual([expect.stringMatching(/not a sales user of this brand/), expect.stringMatching(/removed/)]);
  });

  it('UPDATE: ISR change / removal and beat changes listed in plain words; blank keeps', () => {
    const ex1 = existing('E1', { mappedSalesUserId: 'su-isr1', beatName: 'Mon' });
    const ex2 = existing('E2', { mappedSalesUserId: 'su-isr1' });
    const ex3 = existing('E3', { mappedSalesUserId: 'su-isr1', beatName: 'Mon' });
    const c = m([row(2, 'E1', { isr: set('ISR2'), beatName: 'Tue' }), row(3, 'E2', { isr: { kind: 'clear' } }), row(4, 'E3', { isr: keep, beatName: null })], [ex1, ex2, ex3]);
    expect(c.updateRows.map((r) => r.outletCode)).toEqual(['E1', 'E2']);
    expect(c.updateRows[0].data).toEqual({ mappedSalesUserId: 'su-isr2', beatName: 'Tue' });
    expect(c.updateRows[0].changes.join(' | ')).toMatch(/ISR ISR1 · Ravi → ISR2 · Asha/);
    expect(c.updateRows[1].data).toEqual({ mappedSalesUserId: null });
    expect(c.updateRows[1].changes.join()).toMatch(/removed — anyone in the sales team/);
    expect(c.unchangedRows.map((r) => r.outletCode)).toEqual(['E3']);
    expect(c.unchangedRows[0].isr).toBe('ISR1 · Ravi');
  });

  it('switch OFF: mapping fields on a row are ignored entirely (old behaviour)', () => {
    const ex = existing('E1', { mappedSalesUserId: 'su-isr1' });
    const c = m([row(2, 'E1', { isr: { kind: 'clear' }, beatName: 'Tue' })], [ex], { mapping: false });
    expect(c.unchangedRows).toHaveLength(1);
    expect(c.unchangedRows[0]).not.toHaveProperty('isr');
  });

  describe('New outlet ref (blank-ID outlet gets its real Outlet ID)', () => {
    const blank = existing('', { id: 'clnew0000000001', outletCode: '', outletCodeKey: '~NO-ID~abc', inList: false, name: 'Ravi Kirana', beatName: 'Mon', uploadMobile: '9000000001', boundMobile: '9000000001', mappedSalesUserId: 'su-isr1' });

    it('assigns the ID (UPDATE with outletCode + key), keeps its own mobile (not "shared with itself")', () => {
      const c = m([row(2, 'R100', { newOutletRef: blank.id, mobile: '9000000001', isr: keep })], [blank]);
      expect(c.rejectedRows).toEqual([]);
      expect(c.conflictRows).toEqual([]);
      expect(c.updateRows[0]).toMatchObject({ existingId: blank.id, expectBoundMobile: '9000000001' });
      expect(c.updateRows[0].data).toMatchObject({ outletCode: 'R100', outletCodeKey: 'R100', inList: true });
      expect(c.updateRows[0].changes[0]).toMatch(/Outlet ID set to R100/);
    });

    it('re-uploading the same file after it was applied is UNCHANGED', () => {
      const done = { ...blank, outletCode: 'R100', outletCodeKey: 'R100', inList: true };
      const c = m([row(2, 'R100', { newOutletRef: blank.id, mobile: '9000000001', isr: keep })], [done]);
      expect(c.unchangedRows).toHaveLength(1);
    });

    it('a ref that already has another ID, or is not in this campaign → REJECTED', () => {
      const done = { ...blank, outletCode: 'R100', outletCodeKey: 'R100' };
      const c = m([row(2, 'R200', { newOutletRef: blank.id, isr: keep }), row(3, 'R300', { newOutletRef: 'clnotmine000001', isr: keep })], [done]);
      expect(c.rejectedRows.map((r) => r.reasons.join())).toEqual([expect.stringMatching(/already has Outlet ID R100/), expect.stringMatching(/not an outlet of this campaign/)]);
    });

    it('an ID already used by ANOTHER outlet → CONFLICT (never merged), the other outlet untouched', () => {
      const other = existing('R100', { uploadMobile: '9000000009' });
      const c = m([row(2, 'R100', { newOutletRef: blank.id, isr: keep })], [blank, other]);
      expect(c.updateRows).toEqual([]);
      expect(c.conflictRows).toHaveLength(1);
      expect(c.conflictRows[0].reasons.join()).toMatch(/already belongs to another outlet/);
    });

    it("its mobile can't be taken by another row while it keeps it", () => {
      const c = m([row(2, 'N9', { mobile: '9000000001', isr: keep })], [blank]);
      expect(c.conflictRows.concat(c.rejectedRows)).toHaveLength(1);
      expect(c.conflictRows.concat(c.rejectedRows)[0].reasons.join()).toMatch(/new, no ID yet/);
    });
  });
});
