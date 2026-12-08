// @vitest-environment node
import { describe, it, expect } from 'vitest';
import {
  isPayoutFieldEditable, isRailReachable, reachableRails, allowedRails, railHasFlaggedRouting,
  decidePayoutRail, isRemovalConsistent, asPayoutRail, REMOVED_RAIL_NOTICE,
  type PayoutRailContext,
} from '../payout-rail';

const BANK_STORED = { accountNumber: '123456789012', ifscCode: 'HDFC0001234', upiId: '' };
const UPI_STORED = { accountNumber: '', ifscCode: '', upiId: 'verma@okaxis' };
const BOTH: PayoutRailContext['permittedRails'] = ['bank', 'upi'];

const ctx = (o: Partial<PayoutRailContext>): PayoutRailContext => ({
  isNewKyc: false, flags: null, stored: null, liveRail: null, permittedRails: BOTH, ...o,
});

describe('isPayoutFieldEditable', () => {
  it('brand-new KYC → every field editable, even with stray flags', () => {
    expect(isPayoutFieldEditable('upiId', { isNewKyc: true, flags: { gstNumber: true } })).toBe(true);
  });
  it('blanket re-KYC (no field booleans, remarks only) → editable', () => {
    expect(isPayoutFieldEditable('accountNumber', { isNewKyc: false, flags: { remarks: 'x' } })).toBe(true);
    expect(isPayoutFieldEditable('ifscCode', { isNewKyc: false, flags: null })).toBe(true);
  });
  it('PAYMENT GROUP (owner 2026-12-07): ANY payout flag opens EVERY payout field (incl. the cheque); none → locked', () => {
    const f = { isNewKyc: false, flags: { upiId: true } };
    for (const k of ['upiId', 'cheque', 'accountNumber', 'ifscCode', 'bankName', 'accountHolderName'] as const) {
      expect(isPayoutFieldEditable(k, f)).toBe(true);
    }
    expect(isPayoutFieldEditable('upiId', { isNewKyc: false, flags: { cancelledCheque: true } })).toBe(true);
    const none = { isNewKyc: false, flags: { ownerPhoto: true } };
    expect(isPayoutFieldEditable('accountNumber', none)).toBe(false);
    expect(isPayoutFieldEditable('cheque', none)).toBe(false);
  });
});

describe('reachability', () => {
  it('a rail is reachable when every routing field is editable OR stored', () => {
    // upiId flagged on a live-bank partner: UPI editable, bank stored → both reachable.
    const c = ctx({ flags: { upiId: true }, stored: BANK_STORED, liveRail: 'bank' });
    expect(isRailReachable('upi', c)).toBe(true);
    expect(isRailReachable('bank', c)).toBe(true);
    expect(reachableRails(c)).toEqual(['bank', 'upi']);
  });
  it('payment group: a single accountNumber flag makes the WHOLE bank rail reachable (IFSC editable too)', () => {
    const c = ctx({ flags: { accountNumber: true }, stored: UPI_STORED, liveRail: 'upi' });
    expect(isRailReachable('bank', c)).toBe(true);
    expect(isRailReachable('upi', c)).toBe(true);
  });
  it('no payout flag: bank needs BOTH routing values stored; whitespace-only stored values do not count', () => {
    expect(isRailReachable('bank', ctx({ flags: { ownerPhoto: true }, stored: { accountNumber: '1', ifscCode: '' } }))).toBe(false);
    expect(isRailReachable('upi', ctx({ flags: { ownerPhoto: true }, stored: { upiId: '   ' } }))).toBe(false);
  });
  it('allowed = reachable ∩ permitted', () => {
    const c = ctx({ flags: { upiId: true }, stored: BANK_STORED, permittedRails: ['bank'] });
    expect(allowedRails(c)).toEqual(['bank']);
  });
  it('railHasFlaggedRouting = the ADMIN-flagged rail (raw flags, never the group expansion); ignores new / blanket', () => {
    expect(railHasFlaggedRouting('upi', { isNewKyc: false, flags: { upiId: true } })).toBe(true);
    expect(railHasFlaggedRouting('bank', { isNewKyc: false, flags: { upiId: true } })).toBe(false); // not the group
    expect(railHasFlaggedRouting('bank', { isNewKyc: false, flags: { bankName: true } })).toBe(true); // any bank field
    expect(railHasFlaggedRouting('upi', { isNewKyc: false, flags: { bankName: true } })).toBe(false);
    expect(railHasFlaggedRouting('bank', { isNewKyc: false, flags: { ownerPhoto: true } })).toBe(false);
    expect(railHasFlaggedRouting('upi', { isNewKyc: true, flags: { upiId: true } })).toBe(false);
  });
});

describe('decidePayoutRail', () => {
  it('Deoleo-like: UPI off (bank only), live bank, upiId flagged → locked to bank, NOT a re-KYC lock', () => {
    const d = decidePayoutRail(ctx({ flags: { upiId: true }, stored: BANK_STORED, liveRail: 'bank', permittedRails: ['bank'] }));
    expect(d).toEqual({ allowed: ['bank'], lockedRail: 'bank', lockedByReKyc: false, defaultRail: 'bank' });
  });
  it('U5: upiId flagged, live bank, UPI on → free, opens on the FLAGGED rail (UPI)', () => {
    const d = decidePayoutRail(ctx({ flags: { upiId: true }, stored: BANK_STORED, liveRail: 'bank' }));
    expect(d).toEqual({ allowed: ['bank', 'upi'], lockedRail: null, lockedByReKyc: false, defaultRail: 'upi' });
  });
  it('payment group: upiId flagged, live bank with NO stored IFSC → still free (IFSC editable), never a re-KYC lock', () => {
    const d = decidePayoutRail(ctx({
      flags: { upiId: true }, stored: { accountNumber: '123456789012', ifscCode: '' }, liveRail: 'bank',
    }));
    expect(d.lockedRail).toBeNull();
    expect(d.lockedByReKyc).toBe(false);
  });
  it('payment group: a single ifscCode flag on a live-bank partner → the rep can switch to UPI', () => {
    const d = decidePayoutRail(ctx({ flags: { ifscCode: true }, stored: BANK_STORED, liveRail: 'bank' }));
    expect(d).toEqual({ allowed: ['bank', 'upi'], lockedRail: null, lockedByReKyc: false, defaultRail: 'bank' });
  });
  it('U5: accountNumber flagged on a live-UPI partner → free, opens on the FLAGGED rail (bank)', () => {
    const d = decidePayoutRail(ctx({ flags: { accountNumber: true }, stored: UPI_STORED, liveRail: 'upi' }));
    expect(d).toEqual({ allowed: ['bank', 'upi'], lockedRail: null, lockedByReKyc: false, defaultRail: 'bank' });
  });
  it('U5: fields of BOTH rails flagged → the live rail', () => {
    const d = decidePayoutRail(ctx({ flags: { upiId: true, ifscCode: true }, stored: BANK_STORED, liveRail: 'bank' }));
    expect(d.defaultRail).toBe('bank');
  });
  it('routing flagged on BOTH rails → free, default liveRail', () => {
    const d = decidePayoutRail(ctx({ flags: { upiId: true, accountNumber: true, ifscCode: true }, stored: BANK_STORED, liveRail: 'bank' }));
    expect(d.lockedRail).toBeNull();
    expect(d.defaultRail).toBe('bank');
  });
  it('blanket re-KYC → free, default liveRail', () => {
    const d = decidePayoutRail(ctx({ flags: { remarks: 'redo' }, stored: UPI_STORED, liveRail: 'upi' }));
    expect(d).toEqual({ allowed: ['bank', 'upi'], lockedRail: null, lockedByReKyc: false, defaultRail: 'upi' });
  });
  it('brand-new KYC → free, default first allowed (bank)', () => {
    const d = decidePayoutRail(ctx({ isNewKyc: true }));
    expect(d).toEqual({ allowed: ['bank', 'upi'], lockedRail: null, lockedByReKyc: false, defaultRail: 'bank' });
  });
  it('a flagged rail that is NOT permitted is never the default (outlet mandate UPI → upi only)', () => {
    const d = decidePayoutRail(ctx({ flags: { accountNumber: true, ifscCode: true }, stored: UPI_STORED, liveRail: 'upi', permittedRails: ['upi'] }));
    expect(d.lockedRail).toBe('upi');
    expect(d.lockedByReKyc).toBe(false);
  });
  it('zero allowed (no payout flag, nothing usable stored, both permitted) → locked to liveRail, as a re-KYC lock', () => {
    const d = decidePayoutRail(ctx({ flags: { ownerPhoto: true }, stored: { accountNumber: '1234', ifscCode: '' }, liveRail: 'upi' }));
    expect(d.allowed).toEqual([]);
    expect(d.lockedRail).toBe('upi');
    expect(d.lockedByReKyc).toBe(true);
  });
  it('zero allowed, no liveRail → bank', () => {
    const d = decidePayoutRail(ctx({ flags: { ownerPhoto: true }, stored: null, liveRail: null }));
    expect(d.lockedRail).toBe('bank');
  });
  it('zero allowed under a mandate → the mandated rail (never a non-permitted liveRail)', () => {
    const d = decidePayoutRail(ctx({ flags: { ownerPhoto: true }, stored: UPI_STORED, liveRail: 'upi', permittedRails: ['bank'] }));
    expect(d.allowed).toEqual([]);
    expect(d.lockedRail).toBe('bank');
    expect(d.lockedByReKyc).toBe(false);
  });
});

describe('removed-rail helpers', () => {
  it('asPayoutRail narrows', () => {
    expect(asPayoutRail('upi')).toBe('upi');
    expect(asPayoutRail('bank')).toBe('bank');
    expect(asPayoutRail('BANK')).toBeNull();
    expect(asPayoutRail(undefined)).toBeNull();
  });
  it('notice texts are value-free', () => {
    expect(REMOVED_RAIL_NOTICE.upi).toMatch(/current UPI ID will be removed on approval/);
    expect(REMOVED_RAIL_NOTICE.bank).toMatch(/current bank details will be removed on approval/);
  });
  it('isRemovalConsistent: removedRail is authoritative when present', () => {
    expect(isRemovalConsistent('upiId', false, null)).toBe(true); // older backend → unchanged
    expect(isRemovalConsistent('upiId', true, 'upi')).toBe(true);
    expect(isRemovalConsistent('ifscCode', true, 'upi')).toBe(false);
    expect(isRemovalConsistent('bankAccountHolder', true, 'bank')).toBe(true);
    expect(isRemovalConsistent('upiId', true, null)).toBe(false);
  });
});
