import {
  alreadyVoidedText,
  noRowToVoidText,
  previewHeadline,
  resolveScratchPayee,
  scratchNarration,
  scratchTdsStatusOf,
  scratchUploadFileName,
  voidedOutsideText,
} from './scratch-tds.rules';

const portal = (code: string, pan: string | null, partner = true) => ({
  outletCode: code,
  name: 'Shop',
  partner: partner ? { id: 'p1', panNumber: pan, businessName: 'Shop', ownerName: 'Owner' } : null,
});

describe('scratch 194R rules (B5b, §6A.2 / §6A.3 / §6A.6)', () => {
  it('payee: not on the portal ⇒ NEW_PAYEE + NO_PAN, keeps the scratch spelling', () => {
    expect(resolveScratchPayee('ab12', [])).toEqual({ onPortal: false, outletCode: 'ab12', portalPan: null, panNumber: null, flags: ['NEW_PAYEE', 'NO_PAN'] });
  });

  it("payee: one KYC'd portal outlet ⇒ portal spelling + the owner's normalised PAN (PORTAL_PAN_USED)", () => {
    expect(resolveScratchPayee('ab12', [portal('AB12', ' abcde1234f ')])).toEqual({
      onPortal: true,
      outletCode: 'AB12',
      portalPan: 'ABCDE1234F',
      panNumber: 'ABCDE1234F',
      flags: ['PORTAL_PAN_USED'],
    });
  });

  it('payee: on the portal without a PAN (null / blank / no-PAN sentinel / no owner) ⇒ NO_PAN', () => {
    for (const m of [portal('AB12', null), portal('AB12', '  '), portal('AB12', '__NO_PAN__:p1'), portal('AB12', null, false)]) {
      expect(resolveScratchPayee('AB12', [m])).toMatchObject({ onPortal: true, panNumber: null, flags: ['NO_PAN'] });
    }
  });

  it("payee: codes differing only in case ⇒ refused with the register's wording", () => {
    expect(resolveScratchPayee('ab12', [portal('AB12', null), portal('ab12', null)])).toEqual({
      ambiguous: 'Outlet ID "ab12" matches 2 portal outlets that differ only in upper / lower case — fix the outlet codes first',
    });
  });

  it('narration tag carries the card number as its 2nd word; upload file name is prefixed and capped', () => {
    const n = scratchNarration({ cardNumber: 'PL-7K3M9Q2X', ref: 'SC-DIW-000001', exportCode: 'PAY-DIW-2', utr: 'UTR9' });
    expect(n).toBe('SCRATCH PL-7K3M9Q2X · SC-DIW-000001 · PAY-DIW-2 · UTR UTR9');
    expect(n.split(' ')[1]).toBe('PL-7K3M9Q2X');
    expect(scratchUploadFileName('DIW', 'result.xlsx')).toBe('scratch:DIW:result.xlsx');
    expect(scratchUploadFileName('DIW', 'x'.repeat(400))).toHaveLength(255);
  });

  it('status: every state, incl. voided outside scratch (read-time) and already voided (M8)', () => {
    const base = { payoutStatus: 'PAID', offPortalPaymentId: 'op1', registerVoidedAt: null, tdsVoidedAt: null, lastVoidKind: null };
    expect(scratchTdsStatusOf(base)).toBe('RECORDED');
    expect(scratchTdsStatusOf({ ...base, registerVoidedAt: new Date() })).toBe('VOIDED_OUTSIDE');
    expect(scratchTdsStatusOf({ ...base, offPortalPaymentId: null })).toBe('PAID_NOT_RECORDED');
    expect(scratchTdsStatusOf({ ...base, payoutStatus: 'FAILED', offPortalPaymentId: null, tdsVoidedAt: new Date(), lastVoidKind: 'VOIDED' })).toBe('VOIDED');
    expect(scratchTdsStatusOf({ ...base, payoutStatus: 'FAILED', offPortalPaymentId: null, tdsVoidedAt: new Date(), lastVoidKind: 'ALREADY_VOIDED' })).toBe('ALREADY_VOIDED');
    expect(scratchTdsStatusOf({ ...base, payoutStatus: 'EXPORTED', offPortalPaymentId: null })).toBe('NOT_PAID');
    expect(scratchTdsStatusOf({ ...base, payoutStatus: 'FAILED' })).toBe('LIVE_NOT_PAID');
  });

  it('loud wording: preview headline, M8, voided outside, nothing to void', () => {
    expect(previewHeadline({ paid: 2, paidPaise: 15_000n, toVoid: 1, alreadyVoided: 0 })).toBe(
      '194R: 2 prizes (₹150.00) will be recorded in Off-portal payments with TDS method not yet recorded; 1 register row will be voided; 0 already voided.',
    );
    expect(alreadyVoidedText('PL-1', { voidedAt: new Date('2026-12-01T06:00:00Z'), by: 'Gifsy (Asha)', reason: 'typo' })).toBe(
      'PL-1: 194R row already voided in the register on 01 Dec 2026 by Gifsy (Asha) (typo) — nothing more to void',
    );
    expect(voidedOutsideText(3)).toBe('194R row voided outside scratch: 3');
    expect(noRowToVoidText(1)).toMatch(/1 bank-returned card has no 194R row to void/);
  });
});
