import { computeRiskFlags, RiskRedemptionIn, SELF_DEALING_RULES, StaffPhoneIn, upiNameBaseOf, upiPhoneKeyOf } from './risk-flags';

const staff: StaffPhoneIn[] = [
  { phone: '+91 98765 43210', name: 'Ravi (rep)', active: true },
  { phone: '9000000002', name: 'Old SO', active: false },
  { phone: null, name: 'No phone', active: true },
];

const r = (id: string, over: Partial<RiskRedemptionIn> = {}): RiskRedemptionIn => ({
  id,
  salesUserId: 'su1',
  outletId: `o-${id}`,
  inList: true,
  outletMobile: '9111111111',
  upi: null,
  ...over,
});

const codes = (m: Map<string, { code: string }[]>, id: string) => (m.get(id) ?? []).map((f) => f.code).sort();

describe('self-dealing flags (audit 2026-11-30) — FLAG only, never refuse', () => {
  it('upiPhoneKeyOf: a UPI whose name part is a 10-digit mobile (+91 / 91 / 0 stripped), else null', () => {
    expect(upiPhoneKeyOf('9876543210@ybl')).toBe('9876543210');
    expect(upiPhoneKeyOf('+919876543210@paytm')).toBe('9876543210');
    expect(upiPhoneKeyOf('919876543210@upi')).toBe('9876543210');
    expect(upiPhoneKeyOf('ramesh@ybl')).toBeNull();
    expect(upiPhoneKeyOf('ramesh9876543210@ybl')).toBeNull();
    expect(upiPhoneKeyOf(null)).toBeNull();
  });

  it('upiNameBaseOf: lower-cased letters+digits of the name part (bank handle ignored); < 3 chars ⇒ null', () => {
    expect(upiNameBaseOf('Ramesh.K@okaxis')).toBe('rameshk');
    expect(upiNameBaseOf('ramesh-k@ybl')).toBe('rameshk');
    expect(upiNameBaseOf('ab@ybl')).toBeNull();
    expect(upiNameBaseOf(null)).toBeNull();
  });

  it('(a) outlet mobile = ANY staff phone (active or inactive, any stored format) ⇒ STAFF_MOBILE naming the staff member', () => {
    const m = computeRiskFlags([r('1', { outletMobile: '9876543210' }), r('2', { outletMobile: '9000000002' }), r('3')], staff);
    expect(codes(m, '1')).toEqual(['STAFF_MOBILE']);
    expect(m.get('1')![0].message).toMatch(/Ravi \(rep\)/);
    expect(codes(m, '2')).toEqual(['STAFF_MOBILE']);
    expect(m.get('2')![0].message).toMatch(/inactive/);
    expect(codes(m, '3')).toEqual([]);
  });

  it('(a) a phone-number UPI that is a staff phone ⇒ STAFF_UPI', () => {
    const m = computeRiskFlags([r('1', { upi: '9000000002@ybl' }), r('2', { upi: '9111111111@ybl' })], staff);
    expect(codes(m, '1')).toEqual(['STAFF_UPI']);
    expect(codes(m, '2')).toEqual([]);
  });

  it('(b) one rep with ≥ 3 different not-in-list outlets in the campaign ⇒ every such redemption flagged; 2 ⇒ none', () => {
    const three = [r('1', { inList: false }), r('2', { inList: false }), r('3', { inList: false }), r('4')];
    const m = computeRiskFlags(three, []);
    for (const id of ['1', '2', '3']) expect(codes(m, id)).toEqual(['REP_MANY_NEW_OUTLETS']);
    expect(codes(m, '4')).toEqual([]);
    expect(m.get('1')![0].message).toMatch(/3 outlets that are not in the uploaded list/);
    // Two redemptions to the SAME new outlet count once.
    const two = computeRiskFlags([r('1', { inList: false }), r('2', { inList: false, outletId: 'o-1' }), r('3', { inList: false })], []);
    expect(codes(two, '1')).toEqual([]);
    // Different reps do not add up.
    const split = computeRiskFlags([r('1', { inList: false }), r('2', { inList: false }), r('3', { inList: false, salesUserId: 'su2' })], []);
    expect(codes(split, '1')).toEqual([]);
  });

  it('(b) ≥ 2 of one rep’s outlets whose UPI IDs share the same name part (any bank) ⇒ REP_SHARED_UPI_NAME', () => {
    const m = computeRiskFlags(
      [r('1', { upi: 'ramesh.k@okaxis' }), r('2', { upi: 'RameshK@ybl' }), r('3', { upi: 'suresh@ybl' }), r('4', { upi: 'ramesh.k@paytm', salesUserId: 'su2' })],
      [],
    );
    expect(codes(m, '1')).toEqual(['REP_SHARED_UPI_NAME']);
    expect(codes(m, '2')).toEqual(['REP_SHARED_UPI_NAME']);
    expect(codes(m, '3')).toEqual([]);
    expect(codes(m, '4')).toEqual([]); // another rep's outlet
  });

  it('flags combine; the rules are documented as text for the report', () => {
    const m = computeRiskFlags(
      [r('1', { inList: false, outletMobile: '9876543210', upi: '9876543210@ybl' }), r('2', { inList: false }), r('3', { inList: false })],
      staff,
    );
    expect(codes(m, '1')).toEqual(['REP_MANY_NEW_OUTLETS', 'STAFF_MOBILE', 'STAFF_UPI']);
    expect(SELF_DEALING_RULES.length).toBe(4);
  });
});
