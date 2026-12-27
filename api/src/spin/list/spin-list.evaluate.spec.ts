import { outletIdKey } from './spin-list.parse';
import { evaluateSpinList, rowFingerprint, type ListedEntry, type RegisteredOutlet, type SpinListContext, type SpinRowChoice } from './spin-list.evaluate';
import type { SpinListRow } from './spin-list.parse';

const NOW = new Date();
const M = (n: number) => `98765432${String(n).padStart(2, '0')}`;
let seq = 1;
const row = (over: Partial<SpinListRow> = {}): SpinListRow => ({
  rowNumber: ++seq, outletCode: null, mobile: M(1), name: 'Shop', tier: 'gold', zone: ' NORTH', spins: 2, state: null, cases: null, email: null, employeeCode: null, winChance: null, pickedOutletId: null, ...over,
});
const entry = (over: Partial<ListedEntry> = {}): ListedEntry => {
  const mobile = over.mobile ?? M(1);
  const outletCode = over.outletCode ?? null;
  return {
    id: 'e1', outletKey: outletCode ? outletIdKey(outletCode) : `M:${mobile}`, outletCode, outletId: null, partnerId: null, name: 'Shop', mobile, currentMobile: mobile, blocked: null, heldMobiles: [mobile, ...(over.currentMobile ? [over.currentMobile] : [])], earlierMobiles: [],
    tierId: 't1', zoneName: 'North', zoneKey: 'NORTH', state: null, email: null, cases: null, spinsTotal: 3, spinsUsed: 0, winChanceBp: null,
    employeeCode: null, salesUserId: null, staffMobileAccepted: false, hasWon: false, ...over,
  };
};
const outlet = (over: Partial<RegisteredOutlet> = {}): RegisteredOutlet => {
  const mobile = over.mobile === undefined ? M(1) : over.mobile;
  return { id: 'o1', code: 'Out1', name: 'Registered', state: 'Goa', partnerId: 'p1', mobile, blocked: null, knownMobiles: mobile ? [mobile] : [], isActive: true, ...over };
};
const ctx = (over: Partial<SpinListContext> = {}): SpinListContext => ({
  campaign: { status: 'LIVE', endAt: new Date(NOW.getTime() + 3_600_000), closedAt: null }, now: NOW, spinsMode: 'ADD',
  tiers: [{ id: 't1', name: 'Gold', nameKey: 'GOLD' }, { id: 't2', name: 'Silver', nameKey: 'SILVER' }],
  rules: [{ tierId: 't1', zoneKey: 'NORTH', zoneName: 'North' }, { tierId: 't2', zoneKey: 'NORTH', zoneName: 'North' }],
  entries: [], outlets: [], staffMobiles: new Set(), employees: [], ...over,
});
const one = (r: SpinListRow, c: SpinListContext, choice?: SpinRowChoice) => evaluateSpinList([r], c, choice ? new Map([[r.rowNumber, choice]]) : undefined)[0];

describe('which outlet a row means', () => {
  it('no ID and an unknown mobile: a new outlet, keyed by mobile, with the rule\'s zone spelling', () => {
    expect(one(row(), ctx())).toMatchObject({ outcome: 'NEW', values: { outletKey: `M:${M(1)}`, outletCode: null, outletId: null, zoneName: 'North', spinsTotal: 2 } });
  });

  it('an ID that matches a registered outlet in any case is linked and takes its ID, name and partner', () => {
    expect(one(row({ outletCode: 'OUT1', name: null }), ctx({ outlets: [outlet()] }))).toMatchObject({
      outcome: 'NEW', values: { outletKey: 'ID:OUT1', outletCode: 'Out1', outletId: 'o1', partnerId: 'p1', name: 'Registered', state: 'Goa' },
    });
  });

  it('two registered outlets whose IDs differ only in case: rejected', () => {
    expect(one(row({ outletCode: 'OUT1' }), ctx({ outlets: [outlet(), outlet({ id: 'o2', code: 'out1' })] }))).toMatchObject({ outcome: 'REJECTED', reasons: [expect.stringMatching(/2 registered outlets/)] });
  });

  it('linked row whose mobile differs from the registered one: rejected, new or already listed', () => {
    const o = outlet({ mobile: M(9) });
    expect(one(row({ outletCode: 'out1' }), ctx({ outlets: [o] })).reasons[0]).toMatch(/different from the one registered/);
    const listed = entry({ outletCode: 'Out1', outletId: 'o1', currentMobile: M(9) });
    expect(one(row({ outletCode: 'out1' }), ctx({ outlets: [o], entries: [listed] })).reasons[0]).toMatch(/different from the one registered/);
    expect(one(row({ outletCode: 'out1', mobile: M(9) }), ctx({ outlets: [o], entries: [listed] })).outcome).toBe('UPDATED');
  });

  it('a registered outlet without a mobile uses the uploaded one, with a note', () => {
    const r = one(row({ outletCode: 'out1' }), ctx({ outlets: [outlet({ mobile: null })] }));
    expect(r).toMatchObject({ outcome: 'NEW', values: { mobile: M(1) } });
    expect(r.notes.join()).toMatch(/no mobile in Loyaltybase/);
  });

  it('an upload never changes a mobile and never links an unlinked outlet silently', () => {
    const e = entry({ outletCode: 'out1' });
    expect(one(row({ outletCode: 'OUT1', mobile: M(2) }), ctx({ entries: [e] })).reasons[0]).toMatch(/Change mobile/);
    const r = one(row({ outletCode: 'OUT1' }), ctx({ entries: [e], outlets: [outlet()] }));
    expect(r).toMatchObject({ outcome: 'UPDATED', values: { outletId: null } });
    expect(r.notes.join()).toMatch(/Link to outlet/);
  });

  it('an outlet listed under an old ID is found by its link', () => {
    const e = entry({ outletCode: 'OLD', outletId: 'o1' });
    expect(one(row({ outletCode: 'out1' }), ctx({ entries: [e], outlets: [outlet()] }))).toMatchObject({ outcome: 'UPDATED', entryId: 'e1', values: { outletKey: 'ID:OLD' } });
  });

  it('no ID, but the mobile belongs to a registered outlet or a listed one: held until the uploader decides', () => {
    const c = ctx({ entries: [entry({ outletCode: 'X' })], outlets: [outlet()] });
    const r = row();
    const held = one(r, c);
    expect(held).toMatchObject({ outcome: 'HELD', canGiveId: true, values: null });
    expect(held.candidates.map((x) => [x.type, x.id])).toEqual([['ENTRY', 'e1'], ['OUTLET', 'o1']]);
    expect(one(r, c, { action: 'SAME_OUTLET', type: 'ENTRY', id: 'e1' })).toMatchObject({ outcome: 'UPDATED', entryId: 'e1', after: { spinsTotal: 5 } });
    expect(one(r, c, { action: 'SAME_OUTLET', type: 'OUTLET', id: 'o1' })).toMatchObject({ outcome: 'NEW', values: { outletId: 'o1', outletKey: 'ID:OUT1' } });
    expect(one(r, c, { action: 'NEW_ID', outletCode: 'B2' })).toMatchObject({ outcome: 'NEW', values: { outletKey: 'ID:B2' }, notes: [expect.stringMatching(/1 other outlet/)] });
    expect(one(r, c, { action: 'SKIP' }).outcome).toBe('SKIPPED');
    expect(one(r, c, { action: 'SAME_OUTLET', type: 'ENTRY', id: 'gone' }).outcome).toBe('HELD');
  });

  it('an ID row whose mobile matches a mobile-only entry is held; "same outlet" gives that entry the ID and the link', () => {
    const c = ctx({ entries: [entry()], outlets: [outlet()] });
    const r = row({ outletCode: 'out1' });
    expect(one(r, c)).toMatchObject({ outcome: 'HELD', canGiveId: false });
    expect(one(r, c, { action: 'SAME_OUTLET', type: 'ENTRY', id: 'e1' })).toMatchObject({
      outcome: 'UPDATED', entryId: 'e1', before: { outletKey: `M:${M(1)}`, outletId: null }, after: { outletKey: 'ID:OUT1', outletCode: 'Out1', outletId: 'o1', partnerId: 'p1', spinsTotal: 5 },
    });
  });
});

describe('a mobile that already belongs to a known outlet', () => {
  const same = (id: string): SpinRowChoice => ({ action: 'SAME_OUTLET', type: 'ENTRY', id });
  const DIFFERENT: SpinRowChoice = { action: 'DIFFERENT_OUTLET' };

  it('an ID that matches nothing, with the mobile of a listed outlet (lost leading zeros): held, never silently new', () => {
    const c = ctx({ entries: [entry({ outletCode: '00123', outletId: 'o1' })], outlets: [outlet({ code: '00123' })] });
    const r = row({ outletCode: '123' });
    expect(one(r, c)).toMatchObject({ outcome: 'HELD', canGiveId: false, canBeDifferent: true, candidates: [{ type: 'ENTRY', id: 'e1', usedEarlier: false }] });
    const kept = one(r, c, same('e1'));
    expect(kept).toMatchObject({ outcome: 'UPDATED', entryId: 'e1', after: { spinsTotal: 5 }, values: { outletKey: 'ID:00123', outletId: 'o1' } });
    expect(kept.notes.join()).toMatch(/keeps ID 00123, not 123/);
    expect(one(r, c, DIFFERENT)).toMatchObject({ outcome: 'NEW', values: { outletKey: 'ID:123' }, candidates: [{ id: 'e1' }] });
    expect(one(r, c, { action: 'SKIP' }).outcome).toBe('SKIPPED');
  });

  it('the same with a registered outlet that is not listed yet: "same outlet" lists that outlet under its own ID', () => {
    const c = ctx({ outlets: [outlet({ code: '00123' })] });
    const r = row({ outletCode: '123' });
    expect(one(r, c)).toMatchObject({ outcome: 'HELD', canBeDifferent: true, candidates: [{ type: 'OUTLET', id: 'o1' }] });
    expect(one(r, c, { action: 'SAME_OUTLET', type: 'OUTLET', id: 'o1' })).toMatchObject({ outcome: 'NEW', values: { outletKey: 'ID:00123', outletId: 'o1' } });
  });

  it('no ID and an EARLIER mobile of a listed outlet: held; "same outlet" keeps its current mobile', () => {
    // Changed in this list, so only its history knows the old number.
    const c = ctx({ entries: [entry({ mobile: M(7), earlierMobiles: [M(1)] })] });
    const r = row();
    expect(one(r, c)).toMatchObject({ outcome: 'HELD', canGiveId: true, canBeDifferent: true, candidates: [{ id: 'e1', mobile: M(7), usedEarlier: true }] });
    const kept = one(r, c, same('e1'));
    expect(kept).toMatchObject({ outcome: 'UPDATED', values: { mobile: M(7) } });
    expect(kept.notes.join()).toContain(M(7));
    expect(one(r, c, DIFFERENT)).toMatchObject({ outcome: 'NEW', values: { outletKey: `M:${M(1)}` } });
    expect(one(row({ outletCode: 'B2' }), c).outcome).toBe('HELD');
  });

  it('no ID and a mobile that a listed outlet holds in Loyaltybase, also when it is not the one it signs in with: held, and a different outlet needs an ID', () => {
    const c = ctx({ entries: [entry({ mobile: M(9), outletCode: 'Out1', outletId: 'o1', heldMobiles: [M(9), M(1)] })], outlets: [outlet({ mobile: M(9), knownMobiles: [M(9), M(1)] })] });
    const r = row();
    expect(one(r, c)).toMatchObject({ outcome: 'HELD', canGiveId: true, canBeDifferent: false });
    expect(one(r, c, DIFFERENT).outcome).toBe('HELD');
    expect(one(r, c, { action: 'NEW_ID', outletCode: 'B2' })).toMatchObject({ outcome: 'NEW', values: { outletKey: 'ID:B2' } });
  });

  it('two outlets that share a phone, each with its own registered ID, need no question', () => {
    const two = outlet({ id: 'o2', code: 'Out2' });
    const c = ctx({ entries: [entry({ outletCode: 'Out1', outletId: 'o1' })], outlets: [outlet(), two] });
    expect(one(row({ outletCode: 'out2' }), c)).toMatchObject({ outcome: 'NEW', values: { outletId: 'o2' } });
    // An entry whose ID is registered nowhere may be this very outlet under a wrong ID.
    const wrong = ctx({ entries: [entry({ outletCode: '2' })], outlets: [two] });
    expect(one(row({ outletCode: 'out2' }), wrong)).toMatchObject({ outcome: 'HELD', canBeDifferent: true });
  });

  it('an outlet without an ID never shares its mobile, whatever the uploader chooses', () => {
    const c = ctx({ entries: [entry()] });
    const r = row({ outletCode: 'B2' });
    expect(one(r, c)).toMatchObject({ outcome: 'HELD', canBeDifferent: false });
    expect(one(r, c, DIFFERENT).outcome).toBe('HELD');
  });

  it('"same outlet" never changes a mobile through a link', () => {
    const c = ctx({ entries: [entry({ mobile: M(7), earlierMobiles: [M(1)] })], outlets: [outlet()] });
    expect(one(row({ outletCode: 'out1' }), c, same('e1'))).toMatchObject({ outcome: 'REJECTED', reasons: [expect.stringMatching(/Link to outlet/)] });
  });

  it('a blocked outlet is rejected with the reason, but its numbers still count as known', () => {
    const blocked = { blocked: 'The login is switched off.', currentMobile: null };
    const c = ctx({ entries: [entry({ outletCode: 'Out1', outletId: 'o1', ...blocked, heldMobiles: [M(1), M(5)], earlierMobiles: [M(6)] })] });
    expect(one(row({ outletCode: 'out1' }), c)).toMatchObject({ outcome: 'REJECTED', reasons: [expect.stringContaining('The login is switched off.')] });
    for (const mobile of [M(1), M(5), M(6)]) for (const outletCode of [null, 'zz']) expect(one(row({ mobile, outletCode }), c).outcome).toBe('HELD');
    expect(one(row(), c, same('e1'))).toMatchObject({ outcome: 'REJECTED', reasons: [expect.stringContaining('switched off')] });
    const unlisted = ctx({ outlets: [outlet({ mobile: null, blocked: 'The login is switched off.', knownMobiles: [M(1)] })] });
    expect(one(row({ outletCode: 'out1', mobile: M(3) }), unlisted)).toMatchObject({ outcome: 'REJECTED', reasons: [expect.stringContaining('switched off')] });
    expect(one(row(), unlisted).outcome).toBe('HELD');
  });

  it('a decision counts only for the outlets that were shown', () => {
    const r = row({ outletCode: '123' });
    const e1 = entry({ outletCode: 'A' });
    const seen = rowFingerprint(one(r, ctx({ entries: [e1] }), DIFFERENT));
    expect(rowFingerprint(one(r, ctx({ entries: [e1, entry({ id: 'e2', outletCode: 'B' })] }), DIFFERENT))).not.toBe(seen);
  });

  it('inner double spaces, case and hidden characters in an ID do not matter, on either side', () => {
    const c = ctx({ outlets: [outlet({ code: 'AB  12' })] });
    expect(one(row({ outletCode: 'ab 12' }), c)).toMatchObject({ outcome: 'NEW', values: { outletId: 'o1', outletKey: 'ID:AB 12', outletCode: 'AB  12' } });
    expect(outletIdKey(' ab\u00a0 12\u200b')).toBe('ID:AB 12');
  });

  it('says so when a new outlet goes into a tier without gifts', () => {
    const c = ctx({ tiers: [{ id: 't1', name: 'Gold', nameKey: 'GOLD', hasStock: false }] });
    expect(one(row(), c).notes.join()).toMatch(/no gift in stock/);
  });
});

describe('a number ID that lost or gained leading zeros', () => {
  const far = { mobile: M(50) };
  it('is compared with listed and registered IDs, whatever the mobile; all matches are shown', () => {
    const e1 = entry({ outletCode: '0045' });
    const o2 = outlet({ id: 'o2', code: '00045', mobile: M(2) });
    const r = row({ outletCode: '45', ...far });
    const held = one(r, ctx({ entries: [e1], outlets: [o2] }));
    expect(held).toMatchObject({ outcome: 'HELD', canBeDifferent: true, canGiveId: false, candidates: [{ type: 'ENTRY', id: 'e1', usedEarlier: false }, { type: 'OUTLET', id: 'o2' }] });
    expect(held.reasons.join()).toMatch(/leading zeros/);
    expect(one(r, ctx({ entries: [e1] }), { action: 'DIFFERENT_OUTLET' })).toMatchObject({ outcome: 'NEW', values: { outletKey: 'ID:45' } });
    expect(one(r, ctx({ entries: [e1] }), { action: 'SAME_OUTLET', type: 'ENTRY', id: 'e1' })).toMatchObject({ outcome: 'UPDATED', values: { outletKey: 'ID:0045', mobile: M(1) } });
    expect(one(row({ outletCode: '0045', ...far }), ctx({ outlets: [outlet({ code: '45', mobile: M(2) })] })).outcome).toBe('HELD');
  });
  it('a registered outlet that is listed is shown as the listed one, once', () => {
    const c = ctx({ entries: [entry({ outletCode: 'OLD', outletId: 'o1' })], outlets: [outlet({ code: '0045' })] });
    expect(one(row({ outletCode: '45' }), c).candidates).toMatchObject([{ type: 'ENTRY', id: 'e1' }]);
  });
  it('is compared with the other rows of the file', () => {
    const rows = [row({ outletCode: '0045' }), row({ outletCode: '45', ...far }), row({ outletCode: '46', mobile: M(51) })];
    expect(evaluateSpinList(rows, ctx()).map((r) => r.outcome)).toEqual(['HELD', 'HELD', 'NEW']);
  });
  it('a registered ID asks only about listed outlets whose own ID is not registered', () => {
    const r = row({ outletCode: '0045' });
    const o = outlet({ code: '0045' });
    expect(one(r, ctx({ outlets: [o], entries: [entry({ outletCode: '45', ...far })] }))).toMatchObject({ outcome: 'HELD', candidates: [{ id: 'e1' }] });
    expect(one(r, ctx({ outlets: [o, outlet({ id: 'o2', code: '45', ...far })], entries: [entry({ outletCode: '45', ...far })] })).outcome).toBe('NEW');
    expect(one(r, ctx({ outlets: [o, outlet({ id: 'o2', code: '45', ...far })] })).outcome).toBe('NEW');
  });
  it('an ID typed for a row without one is checked too; the row keeps its question', () => {
    const c = ctx({ entries: [entry({ outletCode: 'X' }), entry({ id: 'e2', outletCode: '0045', ...far })] });
    const r = row();
    expect(one(r, c, { action: 'NEW_ID', outletCode: '45' })).toMatchObject({ outcome: 'HELD', canGiveId: true, canBeDifferent: false, candidates: [{ id: 'e1' }], reasons: [expect.stringContaining('0045')] });
    expect(one(r, c, { action: 'NEW_ID', outletCode: '47' }).outcome).toBe('NEW');
  });
  it('IDs with letters are never compared this way', () => {
    expect(one(row({ outletCode: 'A45', ...far }), ctx({ entries: [entry({ outletCode: 'A045' })] })).outcome).toBe('NEW');
  });
});

describe('every number of a registered outlet counts', () => {
  const two = outlet({ mobile: M(1), knownMobiles: [M(1), M(2)] });
  it('a listed outlet whose ID was registered later is found by the registered number, and is the one shown', () => {
    const c = ctx({ entries: [entry({ outletCode: 'out1', mobile: M(8) })], outlets: [two] });
    for (const mobile of [M(1), M(2)]) expect(one(row({ mobile }), c)).toMatchObject({ outcome: 'HELD', candidates: [{ type: 'ENTRY', id: 'e1' }] });
    expect(one(row({ mobile: M(1) }), c).candidates).toHaveLength(1);
  });
  it('"same outlet" with a registered outlet never decides about a listed outlet that was not shown', () => {
    const c = ctx({ entries: [entry({ mobile: M(2) })], outlets: [two] });
    const choice: SpinRowChoice = { action: 'SAME_OUTLET', type: 'OUTLET', id: 'o1' };
    expect(one(row(), c)).toMatchObject({ outcome: 'HELD', candidates: [{ id: 'o1' }] });
    expect(one(row(), c, choice)).toMatchObject({ outcome: 'REJECTED', reasons: [expect.stringMatching(/"Shop" in the list may already be registered outlet Out1/)] });
    const near = ctx({ entries: [entry({ outletCode: '45', mobile: M(50) })], outlets: [outlet({ code: '0045' })] });
    expect(one(row(), near, choice).outcome).toBe('REJECTED');
  });
  it('a registered row asks when an outlet without a registered ID is listed under another of its numbers', () => {
    const c = ctx({ entries: [entry({ mobile: M(2) })], outlets: [two] });
    expect(one(row({ outletCode: 'out1' }), c)).toMatchObject({ outcome: 'HELD', candidates: [{ id: 'e1' }] });
  });
});

describe('"same outlet" for a registered outlet that signs in with another number', () => {
  const o = outlet({ code: '0045', mobile: M(1), knownMobiles: [M(1), M(2)] });
  const same: SpinRowChoice = { action: 'SAME_OUTLET', type: 'OUTLET', id: 'o1' };
  const listed = { outcome: 'NEW', values: { outletId: 'o1', outletKey: 'ID:0045', mobile: M(1) } };

  it('lists it with its current number and says that the one in the row is not used', () => {
    // Its second number without an ID, its second number with an unknown ID, and an ID that lost its zeros with any number.
    for (const r of [row({ mobile: M(2) }), row({ mobile: M(2), outletCode: 'X9' }), row({ mobile: M(50), outletCode: '45' })]) {
      const c = ctx({ outlets: [o] });
      const held = one(r, c);
      expect(held).toMatchObject({ outcome: 'HELD', candidates: [{ type: 'OUTLET', id: 'o1', mobile: M(1) }] });
      expect(held.reasons).toHaveLength(1);
      const done = one(r, c, same);
      expect(done).toMatchObject(listed);
      expect(done.notes.join()).toMatch(new RegExp(`mobile ${M(1)}.*not ${M(2)}|mobile ${M(1)}.*not ${M(50)}`));
      if (r.outletCode) expect(done.notes.join()).toContain(`ID 0045, not ${r.outletCode}`);
    }
  });
  it('the staff check looks at the number that is used', () => {
    const r = row({ mobile: M(2) });
    expect(one(r, ctx({ outlets: [o], staffMobiles: new Set([M(1)]) }), same).warnings).toEqual(['STAFF_MOBILE']);
    expect(one(r, ctx({ outlets: [o], staffMobiles: new Set([M(2)]) }), same).warnings).toEqual([]);
  });
  it('a row that carries the right ID with another number is still rejected, whatever is chosen', () => {
    for (const mobile of [M(2), M(50)]) {
      const r = row({ outletCode: '0045', mobile });
      for (const choice of [undefined, same]) expect(one(r, ctx({ outlets: [o] }), choice)).toMatchObject({ outcome: 'REJECTED', reasons: [expect.stringMatching(/different from the one registered/)] });
    }
  });
  it('opens no way to two entries for one shop', () => {
    const r = row({ mobile: M(2) });
    // A second row for the same outlet, by its ID or by another of its numbers.
    for (const twin of [row({ outletCode: '0045', mobile: M(1) }), row({ mobile: M(1) })]) {
      const res = evaluateSpinList([r, twin], ctx({ outlets: [o] }), new Map([[r.rowNumber, same], [twin.rowNumber, same]]));
      expect(res.map((x) => x.outcome)).toEqual(['REJECTED', 'REJECTED']);
    }
    // Already listed without an ID under the number it signs in with: not shown on this row, so told before the choice.
    const c = ctx({ outlets: [o], entries: [entry({ name: 'Old', mobile: M(1) })] });
    expect(one(r, c, same)).toMatchObject({ outcome: 'REJECTED', reasons: [expect.stringMatching(/"Old" in the list may already be/)] });
    expect(one(r, c)).toMatchObject({ outcome: 'HELD', candidates: [{ id: 'o1', cannotSave: expect.stringMatching(/"Old" in the list may already be/) }] });
    // Listed without an ID under the row's own number: that one has to be answered first.
    const d = ctx({ outlets: [o], entries: [entry({ name: 'Old', mobile: M(2) })] });
    expect(one(r, d, same).outcome).toBe('HELD');
    expect(one(r, d).candidates).toMatchObject([{ id: 'e1', cannotSave: null }, { id: 'o1', cannotSave: expect.stringMatching(/outlet without an ID/) }]);
    // Once listed, the same file finds the entry.
    const e = entry({ outletCode: '0045', outletId: 'o1', heldMobiles: [M(1), M(2)] });
    expect(one(r, ctx({ outlets: [o], entries: [e] }))).toMatchObject({ outcome: 'HELD', candidates: [{ type: 'ENTRY', id: 'e1' }] });
  });
});

describe('a choice that cannot be saved is announced on the candidate', () => {
  const told = (r: SpinListRow, c: SpinListContext) => {
    const held = one(r, c);
    expect(held.outcome).toBe('HELD');
    expect(held.reasons).toHaveLength(1);
    return held.candidates.flatMap((x) => x.cannotSave ?? []);
  };
  it('gives the reason: won, tier frozen, another registered mobile', () => {
    expect(told(row(), ctx({ entries: [entry({ outletCode: 'x', hasWon: true })] }))).toEqual([expect.stringMatching(/already won/)]);
    expect(told(row({ tier: 'Silver' }), ctx({ entries: [entry({ spinsUsed: 1 })] }))).toEqual([expect.stringMatching(/already spun/)]);
    const moved = ctx({ entries: [entry({ mobile: M(7), earlierMobiles: [M(1)] })], outlets: [outlet()] });
    expect(told(row({ outletCode: 'out1' }), moved)).toEqual([expect.stringMatching(/Link to outlet/)]);
  });
  it('says nothing for a choice that works; a blocked outlet has its reason in both fields', () => {
    expect(told(row(), ctx({ entries: [entry()] }))).toEqual([]);
    const blocked = ctx({ outlets: [outlet({ mobile: null, blocked: 'The login is switched off.', knownMobiles: [M(1)] })] });
    expect(told(row(), blocked)).toEqual([expect.stringMatching(/switched off/)]);
    expect(one(row(), blocked).candidates[0].blocked).toMatch(/switched off/);
  });
});

describe('repeats inside one file', () => {
  const outcomes = (rows: SpinListRow[], c = ctx(), choices?: Map<number, SpinRowChoice>) => evaluateSpinList(rows, c, choices).map((r) => r.outcome);
  it('the same ID twice, or one mobile without IDs: all rejected; one mobile with different IDs is asked about', () => {
    expect(outcomes([row({ outletCode: 'a1' }), row({ outletCode: 'A1 ', mobile: M(2) })])).toEqual(['REJECTED', 'REJECTED']);
    expect(outcomes([row(), row()])).toEqual(['REJECTED', 'REJECTED']);
    expect(outcomes([row({ outletCode: 'a1' }), row({ outletCode: 'a2' })])).toEqual(['HELD', 'HELD']);
    expect(outcomes([row({ outletCode: 'a1' }), row()])).toEqual(['NEW', 'REJECTED']);
  });
  it('one mobile with IDs that are not all registered: held, naming the other rows, until each is decided', () => {
    const DIFFERENT: SpinRowChoice = { action: 'DIFFERENT_OUTLET' };
    const [a, b] = [row({ outletCode: '0045' }), row({ outletCode: '45' })];
    const [x, y] = evaluateSpinList([a, b], ctx());
    expect([x, y]).toMatchObject([{ outcome: 'HELD', canBeDifferent: true, canGiveId: false, candidates: [] }, { outcome: 'HELD', canBeDifferent: true }]);
    expect(x.reasons.join()).toContain(`row ${b.rowNumber} (45)`);
    expect(outcomes([a, b], ctx(), new Map([[a.rowNumber, DIFFERENT]]))).toEqual(['NEW', 'HELD']);
    expect(outcomes([a, b], ctx(), new Map([[a.rowNumber, DIFFERENT], [b.rowNumber, DIFFERENT]]))).toEqual(['NEW', 'NEW']);
    expect(outcomes([a, b], ctx(), new Map([[b.rowNumber, { action: 'SKIP' }]]))).toEqual(['NEW', 'SKIPPED']);
  });
  it('one mobile, one registered ID and one not: the unregistered row is held and shows the registered outlet', () => {
    const rows = [row({ outletCode: 'out1' }), row({ outletCode: 'X9' })];
    expect(evaluateSpinList(rows, ctx({ outlets: [outlet()] }))).toMatchObject([{ outcome: 'NEW' }, { outcome: 'HELD', candidates: [{ type: 'OUTLET', id: 'o1' }] }]);
    // Also when Loyaltybase holds no mobile for the registered one.
    expect(outcomes(rows, ctx({ outlets: [outlet({ mobile: null })] }))).toEqual(['NEW', 'HELD']);
  });
  it('rows already in the list, and outlets that each have their own registered ID, need no question', () => {
    const listed = [entry({ outletCode: 'a1' }), entry({ id: 'e2', outletCode: 'a2' })];
    expect(outcomes([row({ outletCode: 'a1' }), row({ outletCode: 'a2' })], ctx({ entries: listed }))).toEqual(['UPDATED', 'UPDATED']);
    // Owners with five registered outlets on one phone each.
    const o = Array.from({ length: 5_000 }, (_, i) => outlet({ id: `r${i}`, code: String(10_000 + i), mobile: String(9_000_000_000 + Math.floor(i / 5)) }));
    const rows = o.map((x) => row({ outletCode: x.code, mobile: x.mobile! }));
    const t = Date.now();
    expect(new Set(outcomes(rows, ctx({ outlets: o })))).toEqual(new Set(['NEW']));
    expect(Date.now() - t).toBeLessThan(5_000);
  });
  it('two rows that end on the same outlet through a renamed ID: both rejected', () => {
    const e = entry({ outletCode: 'OLD', outletId: 'o1' });
    expect(outcomes([row({ outletCode: 'old' }), row({ outletCode: 'out1' })], ctx({ entries: [e], outlets: [outlet()] }))).toEqual(['REJECTED', 'REJECTED']);
  });
});

describe('what may change', () => {
  const listed = (over: Partial<ListedEntry> = {}) => ctx({ entries: [entry({ outletCode: 'x', ...over })] });
  const r = (over: Partial<SpinListRow> = {}) => row({ outletCode: 'x', ...over });

  it('add or set spins; never below used; none added after a win', () => {
    expect(one(r(), listed()).after).toEqual({ spinsTotal: 5 });
    expect(one(r(), { ...listed(), spinsMode: 'SET' }).after).toEqual({ spinsTotal: 2 });
    expect(one(r({ spins: 1 }), { ...listed({ spinsUsed: 2 }), spinsMode: 'SET' }).reasons[0]).toMatch(/below the 2 already used/);
    expect(one(r(), listed({ hasWon: true })).reasons[0]).toMatch(/already won/);
  });

  it('blank cells keep what is there: nothing changes', () => {
    const c = listed({ state: 'Goa', email: 'a@b.in', cases: '5.00', winChanceBp: 0, employeeCode: 'E', salesUserId: 's' });
    expect(one(r({ name: null, tier: null, zone: null, spins: null }), c)).toMatchObject({ outcome: 'UNCHANGED', after: null });
  });

  it('a new outlet needs name, tier, zone and spins: all missing ones are named', () => {
    expect(one(row({ name: null, tier: null, zone: null, spins: null }), ctx()).reasons).toHaveLength(4);
  });

  it('unknown tier, a tier + zone without a rule, and a move after the first spin are rejected', () => {
    expect(one(row({ tier: 'Bronze' }), ctx()).reasons[0]).toMatch(/no tier called/);
    expect(one(row({ zone: 'South' }), ctx()).reasons[0]).toMatch(/no win chance and winner limit/);
    expect(one(r({ tier: 'Silver' }), listed({ spinsUsed: 1 })).reasons[0]).toMatch(/already spun/);
    expect(one(r({ tier: 'Silver' }), listed()).after).toMatchObject({ tierId: 't2' });
  });

  it('own chance: 0 is stored, DEFAULT clears, 100% and staff mobiles must be accepted once', () => {
    expect(one(r({ winChance: 0, spins: null }), listed()).after).toEqual({ winChanceBp: 0 });
    expect(one(r({ winChance: 'DEFAULT', spins: null }), listed({ winChanceBp: 0 })).after).toEqual({ winChanceBp: null });
    expect(one(r({ winChance: 10_100 }), listed()).outcome).toBe('REJECTED');
    const staff = { staffMobiles: new Set([M(1)]) };
    expect(one(r({ winChance: 10_000 }), { ...listed(), ...staff }).warnings).toEqual(['FULL_CHANCE', 'STAFF_MOBILE']);
    expect(one(r({ winChance: 10_000 }), { ...listed({ winChanceBp: 10_000, staffMobileAccepted: true }), ...staff }).warnings).toEqual([]);
  });

  it('employee code: ignores case; zonal admin, removed and unknown are rejected; inactive is a note', () => {
    const emp = (over = {}) => ({ id: 's1', code: 'Emp1', isActive: true, removed: false, zonal: false, ...over });
    const run = (over = {}) => one(row({ employeeCode: 'EMP1' }), ctx({ employees: [emp(over)] }));
    expect(run()).toMatchObject({ outcome: 'NEW', values: { employeeCode: 'Emp1', salesUserId: 's1' } });
    expect(run({ zonal: true }).reasons[0]).toMatch(/zonal admin/);
    expect(run({ removed: true }).reasons[0]).toMatch(/removed/);
    expect(one(row({ employeeCode: 'zz' }), ctx()).reasons[0]).toMatch(/no employee/);
    expect(run({ isActive: false }).notes.join()).toMatch(/not active/);
  });

  it('the fingerprint changes when the saved result would change, and not when only spins used did', () => {
    const x = r();
    const base = rowFingerprint(one(x, listed()));
    expect(rowFingerprint(one(x, listed({ spinsUsed: 1 })))).toBe(base);
    expect(rowFingerprint(one(x, listed({ spinsTotal: 4 })))).not.toBe(base);
    expect(rowFingerprint(one(x, { ...listed(), staffMobiles: new Set([M(1)]) }))).not.toBe(base);
  });
});

describe('many outlets on one phone', () => {
  const listed = (n: number, over: Partial<ListedEntry> = {}) => Array.from({ length: n }, (_, i) => entry({ id: `e${i}`, outletCode: `L${i}`, name: `Shop ${i}`, ...over }));
  const DIFFERENT: SpinRowChoice = { action: 'DIFFERENT_OUTLET' };

  it('shows at most 10 with the true total, and says how many more there are', () => {
    const r = row({ outletCode: 'N1' });
    expect(one(r, ctx({ entries: listed(10) }))).toMatchObject({ outcome: 'HELD', candidatesTotal: 10 });
    expect(one(r, ctx({ entries: listed(10) })).reasons.join()).not.toMatch(/more/);
    const held = one(r, ctx({ entries: listed(12) }));
    expect(held).toMatchObject({ outcome: 'HELD', candidatesTotal: 12, canBeDifferent: true });
    expect(held.candidates).toHaveLength(10);
    expect(held.reasons.join()).toMatch(/2 more known outlets match/);
    const decided = one(r, ctx({ entries: listed(12) }), DIFFERENT);
    expect(decided).toMatchObject({ outcome: 'NEW', candidatesTotal: 12 });
    expect(decided.notes.join()).toMatch(/2 more known outlets/);
  });
  it('decides on all of them, also those not shown', () => {
    const r = row({ outletCode: 'N1' });
    // One of the hidden ones has no ID, so nobody can share the phone.
    const noId = ctx({ entries: [...listed(12), entry({ id: 'last' })] });
    expect(one(r, noId)).toMatchObject({ outcome: 'HELD', canBeDifferent: false, candidatesTotal: 13 });
    expect(one(r, noId, DIFFERENT).outcome).toBe('HELD');
    // A decision was made about exactly these: one more, or another one, asks again; their order does not matter.
    const seen = rowFingerprint(one(r, ctx({ entries: listed(12) }), DIFFERENT));
    expect(rowFingerprint(one(r, ctx({ entries: listed(12).reverse() }), DIFFERENT))).toBe(seen);
    expect(rowFingerprint(one(r, ctx({ entries: listed(13) }), DIFFERENT))).not.toBe(seen);
    expect(rowFingerprint(one(r, ctx({ entries: [...listed(11), entry({ id: 'other', outletCode: 'Z' })] }), DIFFERENT))).not.toBe(seen);
    // An ID that matches apart from zeros is shown first.
    const zeros = ctx({ entries: [...listed(12), entry({ id: 'near', outletCode: '0045' })] });
    expect(one(row({ outletCode: '45' }), zeros)).toMatchObject({ candidatesTotal: 13, candidates: expect.arrayContaining([expect.objectContaining({ id: 'near' })]) });
  });
  it('a shortened list starts with the outlets that can be saved, wherever they stand', () => {
    const r = row({ outletCode: 'N1' });
    for (const n of [30, 500]) {
      const won = listed(n, { hasWon: true });
      const held = one(r, ctx({ entries: [...won, entry({ id: 'good', outletCode: 'G' })] }));
      expect(held).toMatchObject({ candidatesTotal: n + 1, candidates: expect.any(Array) });
      expect(held.candidates).toHaveLength(10);
      expect(held.candidates[0]).toMatchObject({ id: 'good', cannotSave: null });
      expect(held.candidates[1].cannotSave).toMatch(/already won/);
    }
  });
  it('names 5 other rows of the file and counts the rest', () => {
    const rows = Array.from({ length: 8 }, (_, i) => row({ outletCode: `N${i}` }));
    expect(evaluateSpinList(rows, ctx())[0].reasons.join()).toMatch(/\(N5\) and 2 more/);
  });

  it('the work and the result grow with the rows, not with their square', () => {
    let reads = 0;
    const counted = <T extends object>(x: T): T => new Proxy(x, { get: (t, k) => (reads++, Reflect.get(t, k) as unknown) });
    const N = <T extends object>(n: number, make: (i: number) => T) => Array.from({ length: n }, (_, i) => counted(make(i)));
    const news = (n: number) => N(n, (i) => row({ outletCode: `N${i}` }));
    const entries = (n: number) => N(n, (i) => entry({ id: `e${i}`, outletCode: `L${i}` }));
    const outlets = (n: number, over: (i: number) => Partial<RegisteredOutlet> = () => ({})) => N(n, (i) => outlet({ id: `o${i}`, code: `R${i}`, ...over(i) }));
    const cases: Record<string, (n: number) => [SpinListRow[], SpinListContext]> = {
      'new rows on one phone': (n) => [news(n), ctx()],
      'against as many listed outlets': (n) => [news(n), ctx({ entries: entries(n) })],
      'against as many registered outlets': (n) => [news(n), ctx({ outlets: outlets(n) })],
      'registered rows with a second number': (n) => [N(n, (i) => row({ outletCode: `R${i}` })), ctx({ entries: entries(n), outlets: outlets(n, (i) => ({ knownMobiles: [M(1), String(9_100_000_000 + i)] })) })],
      'the same phone without IDs': (n) => [N(n, () => row()), ctx({ entries: entries(n) })],
      'updates of outlets on one phone': (n) => [N(n, (i) => row({ outletCode: `L${i}` })), ctx({ entries: entries(n) })],
    };
    const cost = (make: (n: number) => [SpinListRow[], SpinListContext], n: number, choice?: SpinRowChoice) => {
      const [rows, c] = make(n);
      const choices = new Map(choice ? rows.map((r) => [r.rowNumber, choice] as const) : []);
      reads = 0;
      const size = JSON.stringify(evaluateSpinList(rows, c, choices)).length;
      return { reads, size };
    };
    const slow: string[] = [];
    for (const [name, make] of Object.entries(cases)) {
      for (const choice of [undefined, DIFFERENT, { action: 'SAME_OUTLET', type: 'OUTLET', id: 'o1' } as const]) {
        const [a, b] = [cost(make, 50, choice), cost(make, 200, choice)];
        // Four times the rows: about 4 times the work. The square would be 16 times.
        for (const k of ['reads', 'size'] as const) if (b[k] / a[k] > 6) slow.push(`${name} (${choice?.action ?? 'preview'}): ${k} x${(b[k] / a[k]).toFixed(1)}`);
      }
    }
    expect(slow).toEqual([]);
  });
});

describe('what the screen needs to know about a held row', () => {
  it('cannotSave: the reason on each candidate, blocked ones too, else null; those that can be saved come first', () => {
    const c = ctx({
      entries: [entry({ outletCode: 'a', hasWon: true }), entry({ id: 'e2', outletCode: 'b' }), entry({ id: 'e3', outletCode: 'c', blocked: 'The login is switched off.', currentMobile: null })],
    });
    expect(one(row(), c).candidates).toMatchObject([
      { id: 'e2', blocked: null, cannotSave: null },
      { id: 'e1', blocked: null, cannotSave: expect.stringMatching(/already won/) },
      { id: 'e3', blocked: 'The login is switched off.', cannotSave: expect.stringMatching(/switched off/) },
    ]);
  });
  it('cannotSave is what really happens when that outlet is chosen, for every kind of row in one file', () => {
    const c = ctx({
      entries: [
        entry({ id: 'plain', outletCode: 'A1' }),
        entry({ id: 'won', outletCode: 'A2', hasWon: true }),
        entry({ id: 'off', outletCode: 'A3', blocked: 'Off.' }),
        entry({ id: 'zeros', outletCode: '0045' }),
        entry({ id: 'noId', name: 'No ID', mobile: M(2), currentMobile: M(2), heldMobiles: [M(2)] }),
      ],
      outlets: [
        outlet({ id: 'r1', code: 'R1' }),
        outlet({ id: 'r2', code: '46', knownMobiles: [M(1), M(2)] }),
        outlet({ id: 'r3', code: 'R3', mobile: M(3), knownMobiles: [M(3), M(1), M(2)] }),
      ],
    });
    const kinds: Partial<SpinListRow>[] = [
      {}, { outletCode: 'N1' }, { outletCode: '45' }, { outletCode: '046' }, { outletCode: 'N2', tier: null }, { outletCode: 'N3', tier: 'Bronze' }, { outletCode: 'N4', name: null }, { outletCode: 'N5', spins: 7 },
      { outletCode: 'N6', mobile: M(2) }, { outletCode: '0046', mobile: M(2) }, { outletCode: 'R3', mobile: M(3) }, { pickedOutletId: 'r3', mobile: M(3) }, { mobile: M(2), spins: null },
    ];
    let tried = 0;
    // A row without an ID needs a file of its own: a mobile that is repeated in the file rejects it.
    const [own, withId] = [kinds.filter((k) => !k.outletCode), kinds.filter((k) => k.outletCode)];
    for (const order of [withId, [...withId].reverse(), ...own.map((k) => [k])]) {
      const rows = order.map((k) => row(k));
      const all = evaluateSpinList(rows, c);
      expect(all.map((x) => x.outcome)).toEqual(order.map(() => 'HELD'));
      rows.forEach((r, i) => {
        for (const x of all[i].outcome === 'HELD' ? all[i].candidates : []) {
          const chosen = one(r, c, { action: 'SAME_OUTLET', type: x.type, id: x.id });
          expect([order[i], x.id, x.cannotSave]).toEqual([order[i], x.id, ['HELD', 'REJECTED'].includes(chosen.outcome) ? chosen.reasons.join(' ') : null]);
          tried++;
        }
      });
    }
    expect(tried).toBeGreaterThan(60);
  });
  it('each answer that is offered can be saved on its own, and one that is not offered cannot', () => {
    const listed = entry({ id: 'plain', outletCode: 'A1' });
    const won = entry({ id: 'won', outletCode: 'A2', hasWon: true });
    const off = entry({ id: 'off', outletCode: 'A3', blocked: 'Off.', currentMobile: null });
    const before = entry({ id: 'before', outletCode: 'A4', mobile: M(8), currentMobile: M(8), heldMobiles: [M(8)], earlierMobiles: [M(1)] });
    const noId = entry({ id: 'noId' });
    const reg = outlet({ id: 'reg', code: 'R1' });
    // Registered, but without a number: only its ID finds it, and it brings a name.
    const silent = outlet({ id: 'silent', code: 'QUIET', mobile: null });
    const crowd = Array.from({ length: 60 }, (_, i) => outlet({ id: `c${i}`, code: `C${i}` }));
    const lists = { listed: [listed], won: [won], off: [off], before: [before], noId: [noId], both: [won, listed], none: [] as ListedEntry[] };
    const faults: Partial<SpinListRow>[] = [{}, { tier: null }, { zone: null }, { spins: null }, { name: null }, { name: null, tier: null }, { tier: 'Bronze' }, { zone: 'South' }, { employeeCode: 'zz' }, { winChance: 10_100 }];
    const saves = (r: SpinListRow, c: SpinListContext, choice: SpinRowChoice) => !['HELD', 'REJECTED'].includes(one(r, c, choice).outcome);
    const offered = { DIFFERENT: 0, ID: 0, SAME: 0, none: 0 };
    for (const [name, entries] of Object.entries(lists)) {
      for (const outlets of [[silent], [silent, reg], [silent, ...crowd]]) {
        const c = ctx({ entries, outlets });
        for (const over of faults) {
          for (const outletCode of [null, 'N1']) {
            const r = row({ ...over, outletCode });
            const held = one(r, c);
            if (held.outcome !== 'HELD') continue;
            const what = JSON.stringify([name, outlets.length, over, outletCode]);
            const ids = outletCode ? [] : ['FRESH', 'QUIET', ...entries.flatMap((e) => e.outletCode ?? [])];
            const works = { DIFFERENT: saves(r, c, { action: 'DIFFERENT_OUTLET' }), ID: ids.some((id) => saves(r, c, { action: 'NEW_ID', outletCode: id })) };
            expect([what, held.canBeDifferent, held.canGiveId]).toEqual([what, works.DIFFERENT, works.ID]);
            const same = held.candidates.filter((x) => x.cannotSave === null);
            for (const x of same) expect([what, x.id, saves(r, c, { action: 'SAME_OUTLET', type: x.type, id: x.id })]).toEqual([what, x.id, true]);
            const nothing = !works.DIFFERENT && !works.ID && same.length === 0;
            const told = held.reasons.some((t) => t.startsWith('Whatever you choose'));
            // Said only when it is true. Without it every outlet has its own reason.
            if (told) expect([what, nothing]).toEqual([what, true]);
            if (works.DIFFERENT) offered.DIFFERENT++;
            if (works.ID) offered.ID++;
            if (same.length) offered.SAME++;
            if (nothing) offered.none++;
          }
        }
      }
    }
    expect(Math.min(...Object.values(offered))).toBeGreaterThan(10);
  });
  it('an answer that is withdrawn although another one works is explained', () => {
    const held = one(row({ outletCode: 'N1', tier: null }), ctx({ entries: [entry({ outletCode: 'A1' })] }));
    expect(held).toMatchObject({ outcome: 'HELD', canBeDifferent: false, candidates: [{ cannotSave: null }], reasons: [expect.anything(), 'It cannot be saved as a different outlet: Tier is required.'] });
  });
  it("a fault of the row's own is said once, before any choice", () => {
    const c = ctx({ entries: [entry({ outletCode: 'a' }), entry({ id: 'e2', outletCode: 'b' })] });
    const bad: [Partial<SpinListRow>, RegExp][] = [
      [{ tier: 'Bronze' }, /no tier called "Bronze"/],
      [{ zone: 'South' }, /no win chance and winner limit for zone "South"/],
      [{ employeeCode: 'zz' }, /no employee with code "zz"/],
      [{ winChance: 10_100 }, /./],
    ];
    for (const [over, text] of bad) {
      const r = row(over);
      const held = one(r, c);
      expect(held).toMatchObject({ outcome: 'HELD', reasons: [expect.anything(), expect.stringMatching(/^Whatever you choose, this row cannot be saved: /)] });
      expect(held.reasons[1]).toMatch(text);
      expect(held.candidates.map((x) => x.cannotSave)).toEqual([expect.stringMatching(text), expect.stringMatching(text)]);
      expect(one(r, c, { action: 'NEW_ID', outletCode: 'B2' }).outcome).toBe('REJECTED');
    }
    // A listed outlet has a tier already, so only a new one needs it: no fault whatever is chosen.
    expect(one(row({ tier: null }), c).reasons).toHaveLength(1);
    // Every possible answer makes a new outlet, so the missing tier is one.
    expect(one(row({ tier: null }), ctx({ outlets: [outlet()] })).reasons[1]).toMatch(/Whatever you choose.*Tier is required/);
    // Also when the only outlet is blocked.
    const blocked = ctx({ entries: [entry({ blocked: 'Off.', currentMobile: null })] });
    expect(one(row({ tier: 'Bronze' }), blocked).reasons.join()).toMatch(/Whatever you choose.*Bronze/);
  });
});
