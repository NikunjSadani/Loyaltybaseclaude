// @vitest-environment node
/// <reference types="vitest/globals" />
/**
 * The console's NEXT_STATUS must equal the server's own edge map, imported here (not a copy). The steps per
 * order type are compared with the server's real refusal function in api/src/rewards/gift-order-steps.contract.spec.ts.
 */
import { describe, it, expect } from 'vitest';
import { NEXT_STATUS, nextStatusOptions } from '../redemption-order-transitions';
import { MANUAL_ORDER_STATUS_EDGES } from '../../../../api/src/rewards/order-status-edges';

/** Statuses with at least one way out. */
const OPEN_STATUSES = Object.keys(MANUAL_ORDER_STATUS_EDGES).filter((s) => MANUAL_ORDER_STATUS_EDGES[s].length > 0);

describe('redemption-order transitions', () => {
  it("NEXT_STATUS equals the server's map for every status", () => {
    expect(OPEN_STATUSES).toContain('CONFIRMED');
    for (const s of new Set([...Object.keys(NEXT_STATUS), ...Object.keys(MANUAL_ORDER_STATUS_EDGES)])) {
      expect({ s, next: [...(NEXT_STATUS[s] ?? [])].sort() }).toEqual({ s, next: [...(MANUAL_ORDER_STATUS_EDGES[s] ?? [])].sort() });
    }
  });

  it("the server's own Hubble verdict wins over the guess from provider / reconcile fields", () => {
    const o = { status: 'CONFIRMED', redemptionMode: 'GIFT_CARD' };
    expect(nextStatusOptions({ ...o, hubbleForwardBlocked: true, hubbleRefundBlocked: true })).toEqual([]);
    expect(nextStatusOptions({ ...o, hubbleForwardBlocked: false, hubbleRefundBlocked: true })).toEqual(['PROCESSING']);
    expect(nextStatusOptions({ ...o, voucherProvider: 'Hubble', hubbleForwardBlocked: false, hubbleRefundBlocked: true })).toEqual(['PROCESSING']);
  });

  it('PENDING never offers CONFIRMED (the member OTP confirms, not the console)', () => {
    expect(nextStatusOptions({ status: 'PENDING', redemptionMode: 'GIFT_CARD' })).toEqual(['CANCELLED']);
  });

  it('terminal statuses offer nothing', () => {
    for (const s of ['CANCELLED', 'RETURNED', 'FAILED', 'REVERSED']) {
      expect(nextStatusOptions({ status: s, redemptionMode: 'PHYSICAL_GIFT' })).toEqual([]);
    }
  });

  it('cash orders (UPI / BANK_TRANSFER) offer no manual moves — backend blocks refund + forward-dispatch targets', () => {
    for (const mode of ['UPI', 'BANK_TRANSFER']) {
      for (const status of OPEN_STATUSES) {
        expect(nextStatusOptions({ status, redemptionMode: mode })).toEqual([]);
      }
    }
  });

  it('a Hubble-issued voucher offers no refund targets', () => {
    expect(nextStatusOptions({ status: 'PROCESSING', redemptionMode: 'GIFT_CARD', voucherProvider: 'Hubble', voucherCode: 'CARD-1' }))
      .toEqual(['DISPATCHED']);
    expect(nextStatusOptions({ status: 'DELIVERED', redemptionMode: 'GIFT_CARD', voucherProvider: 'Hubble' }))
      .toEqual([]);
  });

  it('ANY issued voucher code hides every refund target (owner rule, all providers)', () => {
    for (const status of OPEN_STATUSES) {
      const opts = nextStatusOptions({ status, redemptionMode: 'GIFT_CARD', voucherProvider: 'Gifsy', voucherCode: '••••WXYZ' });
      expect(opts.filter((s) => ['CANCELLED', 'RETURNED', 'FAILED'].includes(s))).toEqual([]);
    }
    expect(nextStatusOptions({ status: 'CONFIRMED', redemptionMode: 'GIFT_CARD', voucherCode: 'X' })).toEqual(['PROCESSING']);
    // Cleared code ('' / null) → refund targets are back.
    expect(nextStatusOptions({ status: 'CONFIRMED', redemptionMode: 'GIFT_CARD', voucherCode: '' }))
      .toEqual(['PROCESSING', 'CANCELLED', 'RETURNED']);
  });

  it('Hubble "never placed" reasons keep refund targets; every other reconcile reason hides them', () => {
    for (const r of ['HUBBLE_NOT_CONFIGURED', 'HUBBLE_INVALID_AMOUNT']) {
      expect(nextStatusOptions({ status: 'CONFIRMED', redemptionMode: 'GIFT_CARD', hubbleNeedsReconcile: true, hubbleReconcileReason: r }))
        .toEqual(['PROCESSING', 'CANCELLED', 'RETURNED']);
    }
    for (const r of ['HUBBLE_INDETERMINATE', 'HUBBLE_PROCESSING_NOT_FOUND', 'HUBBLE_SUCCESS_NO_CODE', 'HUBBLE_UNKNOWN_STATUS:X', 'HUBBLE_SUCCESS_MANUAL_CODE_PRESENT', 'HUBBLE_UNEXPECTED', null]) {
      expect(nextStatusOptions({ status: 'CONFIRMED', redemptionMode: 'GIFT_CARD', hubbleNeedsReconcile: true, hubbleReconcileReason: r }))
        .toEqual(['PROCESSING']);
    }
    // A never-placed reason with a code or a Hubble provider is still blocked.
    expect(nextStatusOptions({ status: 'CONFIRMED', redemptionMode: 'GIFT_CARD', hubbleNeedsReconcile: true, hubbleReconcileReason: 'HUBBLE_NOT_CONFIGURED', voucherCode: 'X' }))
      .toEqual(['PROCESSING']);
    expect(nextStatusOptions({ status: 'CONFIRMED', redemptionMode: 'GIFT_CARD', hubbleNeedsReconcile: true, hubbleReconcileReason: 'HUBBLE_NOT_CONFIGURED', voucherProvider: 'Hubble' }))
      .toEqual([]); // and no forward move either: it is with Hubble without a code
  });

  it('OWNER 2026-11-24: a Hubble-handed order WITHOUT a code offers no forward move (Advance hidden)', () => {
    for (const status of ['CONFIRMED', 'PROCESSING', 'DISPATCHED']) {
      const viaProvider = nextStatusOptions({ status, redemptionMode: 'GIFT_CARD', voucherProvider: 'Hubble' });
      const viaServerFlag = nextStatusOptions({ status, redemptionMode: 'GIFT_CARD', hubbleHanded: true });
      for (const opts of [viaProvider, viaServerFlag]) {
        expect(opts.filter((s) => ['PROCESSING', 'DISPATCHED', 'DELIVERED'].includes(s))).toEqual([]);
      }
    }
    // The server flag alone (place attempt recorded, provider not yet stamped) is enough.
    expect(nextStatusOptions({ status: 'CONFIRMED', redemptionMode: 'GIFT_CARD', hubbleHanded: true })).toEqual(['CANCELLED', 'RETURNED']);
    // With a code (Hubble delivered / manual fulfil) the forward moves are back.
    expect(nextStatusOptions({ status: 'PROCESSING', redemptionMode: 'GIFT_CARD', hubbleHanded: true, voucherCode: 'X' })).toEqual(['DISPATCHED']);
    expect(nextStatusOptions({ status: 'PROCESSING', redemptionMode: 'GIFT_CARD', hubbleHanded: true, voucherIssued: true })).toEqual(['DISPATCHED']);
  });

  it('a physical gift gets the full edge set', () => {
    expect(nextStatusOptions({ status: 'CONFIRMED', redemptionMode: 'PHYSICAL_GIFT' }))
      .toEqual(['PROCESSING', 'CANCELLED', 'RETURNED']);
  });
});
