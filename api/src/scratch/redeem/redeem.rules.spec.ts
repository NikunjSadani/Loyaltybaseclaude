import {
  centsToCases,
  checkOutletName,
  idempotencyMismatch,
  phoneKeyOf,
  SCRATCH_MAX_LINK_RESENDS_PER_DAY,
  SCRATCH_MAX_OTPS_PER_REP_PER_DAY,
  staffPhoneVariants,
  ClubRule,
  computeEntitlement,
  normaliseOutletMobile,
  parseCases,
  redeemLockKeys,
  redemptionRef,
  toCents,
} from './redeem.rules';

const silver: ClubRule = {
  id: 'silver',
  name: 'Silver',
  sortOrder: 1,
  minCasesCents: 500,
  capPerOutlet: 3,
  bands: [
    { minCasesCents: 500, cards: 1 },
    { minCasesCents: 1000, cards: 2 },
    { minCasesCents: 1500, cards: 4 }, // above the cap on purpose
  ],
};
const gold: ClubRule = {
  id: 'gold',
  name: 'Gold',
  sortOrder: 2,
  minCasesCents: 2000,
  capPerOutlet: 6,
  bands: [
    { minCasesCents: 2000, cards: 2 },
    { minCasesCents: 4000, cards: 6 },
  ],
};
const clubs = [gold, silver];
const none = new Map<string, number>();

describe('scratch redeem rules', () => {
  describe('parseCases / toCents / centsToCases', () => {
    it('parses up to 2 decimals exactly', () => {
      expect(parseCases('14.9')).toEqual({ cents: 1490 });
      expect(parseCases('15')).toEqual({ cents: 1500 });
      expect(parseCases(' 0.05 ')).toEqual({ cents: 5 });
      expect(parseCases(7)).toEqual({ cents: 700 });
    });
    it('refuses junk, 3 decimals, zero and negatives', () => {
      for (const bad of ['', 'abc', '1.234', '0', '0.00', '-3', '1e3', '123456789']) expect(parseCases(bad)).toHaveProperty('error');
    });
    it('round-trips decimals', () => {
      expect(toCents('14.90')).toBe(1490);
      expect(toCents({ toString: () => '0' })).toBe(0);
      expect(centsToCases(1490)).toBe('14.9');
      expect(centsToCases(1505)).toBe('15.05');
      expect(centsToCases(1500)).toBe('15');
    });
  });

  it('normalises mobiles and refuses non-mobiles', () => {
    expect(normaliseOutletMobile('+91 98765 43210')).toEqual({ mobile: '9876543210' });
    expect(normaliseOutletMobile('09876543210')).toEqual({ mobile: '9876543210' });
    expect(normaliseOutletMobile('12345')).toHaveProperty('error');
    expect(normaliseOutletMobile('5876543210')).toHaveProperty('error');
  });

  describe('computeEntitlement', () => {
    it('new outlet: club by cases (half-open, no gaps), band cards', () => {
      const e = computeEntitlement({ clubs, outlet: null, casesCents: 1490, mobileIssuedByClub: none });
      expect(e).toMatchObject({ ok: true, net: 2, entitlement: 2, limitedBy: 'BAND' });
      if (e.ok) expect(e.club.id).toBe('silver');
      const g = computeEntitlement({ clubs, outlet: null, casesCents: 1999, mobileIssuedByClub: none });
      if (g.ok) expect(g.club.id).toBe('silver');
      const h = computeEntitlement({ clubs, outlet: null, casesCents: 2000, mobileIssuedByClub: none });
      if (h.ok) expect(h.club.id).toBe('gold');
    });

    it('caps the band at capPerOutlet', () => {
      const e = computeEntitlement({ clubs, outlet: null, casesCents: 1800, mobileIssuedByClub: none });
      expect(e).toMatchObject({ ok: true, entitlement: 3, net: 3, limitedBy: 'OUTLET_CAP' });
    });

    it('net = entitlement − already issued (cumulative)', () => {
      const e = computeEntitlement({
        clubs,
        outlet: { clubId: 'silver', casesCents: 600, cardsIssued: 1 },
        casesCents: 1200,
        mobileIssuedByClub: new Map([['silver', 1]]),
      });
      expect(e).toMatchObject({ ok: true, entitlement: 2, net: 1 });
    });

    it('refuses cases going down', () => {
      const e = computeEntitlement({ clubs, outlet: { clubId: 'silver', casesCents: 1200, cardsIssued: 2 }, casesCents: 1100, mobileIssuedByClub: none });
      expect(e).toMatchObject({ ok: false, code: 'CASES_DOWN' });
    });

    it('refuses below the lowest club, naming it', () => {
      const e = computeEntitlement({ clubs, outlet: null, casesCents: 499, mobileIssuedByClub: none });
      expect(e).toMatchObject({ ok: false, code: 'BELOW_LOWEST_CLUB' });
      if (!e.ok) expect(e.message).toContain('Silver starts at 5 cases');
    });

    it('one club per outlet per campaign', () => {
      const e = computeEntitlement({ clubs, outlet: { clubId: 'silver', casesCents: 1500, cardsIssued: 3 }, casesCents: 2500, mobileIssuedByClub: none });
      expect(e).toMatchObject({ ok: false, code: 'OTHER_CLUB' });
      if (!e.ok) expect(e.message).toContain('already in Silver');
    });

    it('outlet cap reached', () => {
      const e = computeEntitlement({ clubs, outlet: { clubId: 'silver', casesCents: 1500, cardsIssued: 3 }, casesCents: 1900, mobileIssuedByClub: none });
      expect(e).toMatchObject({ ok: false, code: 'OUTLET_CAP_REACHED' });
    });

    it('per-mobile cap binds across outlets (D13)', () => {
      const partial = computeEntitlement({ clubs, outlet: null, casesCents: 1800, mobileIssuedByClub: new Map([['silver', 2]]) });
      expect(partial).toMatchObject({ ok: true, net: 1, limitedBy: 'MOBILE_CAP' });
      const full = computeEntitlement({ clubs, outlet: null, casesCents: 1800, mobileIssuedByClub: new Map([['silver', 3]]) });
      expect(full).toMatchObject({ ok: false, code: 'MOBILE_CAP_REACHED' });
    });

    it('nothing new until the next band', () => {
      const e = computeEntitlement({ clubs, outlet: { clubId: 'silver', casesCents: 1000, cardsIssued: 2 }, casesCents: 1400, mobileIssuedByClub: none });
      expect(e).toMatchObject({ ok: false, code: 'NOTHING_NEW' });
    });

    it('rejected cards still count (D12): cardsIssued is the running total', () => {
      const e = computeEntitlement({ clubs, outlet: { clubId: 'gold', casesCents: 2000, cardsIssued: 2 }, casesCents: 4000, mobileIssuedByClub: none });
      expect(e).toMatchObject({ ok: true, net: 4 });
    });

    it('no clubs ⇒ refused', () => {
      expect(computeEntitlement({ clubs: [], outlet: null, casesCents: 100, mobileIssuedByClub: none })).toMatchObject({ ok: false });
    });
  });

  it('lock keys are in a fixed order', () => {
    expect(redeemLockKeys('c1', 'X9', '9876543210')).toEqual(['scratch:m:c1:9876543210', 'scratch:o:c1:X9']);
  });

  it('ref format', () => {
    expect(redemptionRef('PL25', 42)).toBe('SC-PL25-000042');
  });
});

describe('audit 2026-11-30 — outlet name, staff phones, idempotency, caps', () => {
  it('outlet name: letters, digits, spaces, . , & \' - / only; ≤ 60 chars; trimmed + spaces collapsed', () => {
    expect(checkOutletName('  Sharma   General Stores ')).toEqual({ name: 'Sharma General Stores' });
    expect(checkOutletName("A & B Traders, Shop No. 4/2 - O'Neil")).toEqual({ name: "A & B Traders, Shop No. 4/2 - O'Neil" });
    expect(checkOutletName('शर्मा किराना')).toEqual({ name: 'शर्मा किराना' }); // Indian scripts are letters
    expect(checkOutletName('x'.repeat(60))).toEqual({ name: 'x'.repeat(60) });
    expect(checkOutletName('x'.repeat(61))).toEqual({ error: expect.stringMatching(/60 characters/) });
    for (const bad of ['Win cash <b>now</b>', 'Shop: call me', 'Pay @ 9876', 'Shop #1', 'Get ₹500!', 'Stores (Main)']) {
      expect(checkOutletName(bad)).toEqual({ error: expect.stringMatching(/only letters, numbers/) });
    }
  });

  it('outlet name: no links / web addresses', () => {
    for (const bad of ['Visit www.example.com', 'http//evil', 'Claim at bit.ly/x', 'shop.in offers', 'Go to paytm.me/abc', 'win-prize.online']) {
      expect(checkOutletName(bad)).toEqual({ error: expect.stringMatching(/web address/) });
    }
    expect(checkOutletName('Sri Sai Stores. Main Road')).toEqual({ name: 'Sri Sai Stores. Main Road' }); // a full stop is fine
  });

  it('outlet name: no runs of 6+ digits (phone / account numbers), even with spaces, dots, dashes or slashes between', () => {
    expect(checkOutletName('Shop 12345')).toEqual({ name: 'Shop 12345' });
    for (const bad of ['Call 9876543210', 'Shop 123456', 'Ph 98765 43210', 'A/c 12-34-56', '1.2.3.4.5.6 Stores']) {
      expect(checkOutletName(bad)).toEqual({ error: expect.stringMatching(/6 or more digits/) });
    }
  });

  it('outlet name: empty after trimming ⇒ no name', () => {
    expect(checkOutletName('   ')).toEqual({ name: null });
    expect(checkOutletName(undefined)).toEqual({ name: null });
  });

  it('staff phone variants cover the stored formats of a 10-digit number', () => {
    expect(staffPhoneVariants('9876543210').sort()).toEqual(['+91 9876543210', '+919876543210', '09876543210', '919876543210', '9876543210'].sort());
  });

  it('phoneKeyOf: last 10 digits of an Indian mobile in any common format, else null', () => {
    expect(phoneKeyOf('+91 98765-43210')).toBe('9876543210');
    expect(phoneKeyOf('919876543210')).toBe('9876543210');
    expect(phoneKeyOf('09876543210')).toBe('9876543210');
    expect(phoneKeyOf('9876543210')).toBe('9876543210');
    expect(phoneKeyOf('12345')).toBeNull();
    expect(phoneKeyOf(null)).toBeNull();
  });

  it('idempotency: a replay must carry the same outlet, mobile, cases and OTP', () => {
    const prior = { outletCodeKey: '123456', outletMobile: '9876543210', casesAfterCents: 1450, otpCodeId: 'otp1' };
    expect(idempotencyMismatch(prior, { outletCodeKey: '123456', mobile: '9876543210', casesCents: 1450, otpRef: 'otp1' })).toBeNull();
    expect(idempotencyMismatch(prior, { outletCodeKey: '999999', mobile: '9876543210', casesCents: 1450, otpRef: 'otp1' })).toEqual(['outlet']);
    expect(idempotencyMismatch(prior, { outletCodeKey: '123456', mobile: '9000000000', casesCents: 2000, otpRef: 'otp2' })).toEqual([
      'mobile',
      'cases',
      'OTP',
    ]);
  });

  it('caps: 5 link resends per redemption and 60 outlet OTPs per rep, per IST day', () => {
    expect(SCRATCH_MAX_LINK_RESENDS_PER_DAY).toBe(5);
    expect(SCRATCH_MAX_OTPS_PER_REP_PER_DAY).toBe(60);
  });
});
