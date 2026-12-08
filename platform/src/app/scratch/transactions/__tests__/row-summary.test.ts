/// <reference types="vitest/globals" />
/**
 * The compact Transactions row helpers (owner 2026-12-07): one honest status word, one "check" marker, a delivery note
 * only on failure. Run: npx vitest run src/app/scratch/transactions/__tests__/row-summary.test.ts
 */
import { describe, it, expect } from 'vitest';
import { checkMarker, deliveryAlert, rowStatus } from '../row-summary';
import type { ScratchTxCard, ScratchTxDelivery } from '@/lib/scratch/reports';

const card = (over: Partial<ScratchTxCard> = {}): ScratchTxCard => ({
  id: 'c', cardNumber: 'PL-1', slot: 1, revealed: true, revealedAt: null, amountPaise: '100', amountHidden: false, approvalStatus: 'PENDING', payoutStatus: 'NONE', ...over,
});
const d = (channel: 'WHATSAPP' | 'SMS', status: string, problem: boolean, error: string | null = null): ScratchTxDelivery => ({ channel, status, error, at: '', neverSent: status === 'NEVER_SENT', problem });

describe('rowStatus', () => {
  it('progress while nothing is decided; money states only when EVERY card agrees', () => {
    expect(rowStatus({ cards: [card(), card()], outletProgress: 'LINK_SENT' })).toBe('Link sent');
    expect(rowStatus({ cards: [card(), card()], outletProgress: 'OPENED' })).toBe('Opened');
    expect(rowStatus({ cards: [card(), card()], outletProgress: 'SCRATCHED' })).toBe('Scratched');
    expect(rowStatus({ cards: [card({ approvalStatus: 'APPROVED' }), card()], outletProgress: 'SCRATCHED' })).toBe('Scratched');
    expect(rowStatus({ cards: [card({ approvalStatus: 'APPROVED' }), card({ approvalStatus: 'APPROVED' })], outletProgress: 'SCRATCHED' })).toBe('Approved');
    expect(rowStatus({ cards: [card({ approvalStatus: 'REJECTED' })], outletProgress: 'SCRATCHED' })).toBe('Rejected');
    expect(rowStatus({ cards: [card({ approvalStatus: 'APPROVED', payoutStatus: 'PAID' }), card({ approvalStatus: 'APPROVED', payoutStatus: 'PAID' })], outletProgress: 'SCRATCHED' })).toBe('Paid');
    expect(rowStatus({ cards: [card({ approvalStatus: 'APPROVED', payoutStatus: 'PAID' }), card({ approvalStatus: 'APPROVED', payoutStatus: 'FAILED' })], outletProgress: 'SCRATCHED' })).toBe('Payment failed');
    expect(rowStatus({ cards: [], outletProgress: 'UPI_CAPTURED' })).toBe('UPI given');
  });
});

describe('checkMarker', () => {
  it('null when in list and nothing flagged (incl. SALES flags=null)', () => {
    expect(checkMarker({ flags: null, inList: true })).toBeNull();
    expect(checkMarker({ flags: [], inList: true })).toBeNull();
  });
  it('"Not in list" alone; "Check" when any flag — every reason kept', () => {
    expect(checkMarker({ flags: null, inList: false })).toEqual({ label: 'Not in list', reasons: ['Not in list: the outlet is not in the uploaded outlet list.'], short: ['not in the outlet list'] });
    const m = checkMarker({ flags: [{ code: 'STAFF_UPI', message: 'UPI is a staff phone.' }], inList: true })!;
    expect(m.label).toBe('Check');
    expect(m.reasons).toEqual(['UPI looks like a staff phone: UPI is a staff phone.']);
  });
});

describe('deliveryAlert', () => {
  it('nothing for sent / untracked / delivered / read', () => {
    expect(deliveryAlert({ delivery: [d('WHATSAPP', 'SENT', false), d('SMS', 'DELIVERED', false)] })).toBeNull();
    expect(deliveryAlert({ delivery: [d('WHATSAPP', 'SENT_UNTRACKED', false), d('SMS', 'READ', false)] })).toBeNull();
  });
  it('"Message failed" for failed / never sent; "No delivery report" only when that is the sole problem; "No message sent" when none', () => {
    expect(deliveryAlert({ delivery: [d('WHATSAPP', 'DELIVERED', false), d('SMS', 'FAILED', true, 'DLT')] })).toEqual({ label: 'Message failed', details: ['SMS: Failed — DLT'] });
    expect(deliveryAlert({ delivery: [d('SMS', 'NEVER_SENT', true)] })!.label).toBe('Message failed');
    expect(deliveryAlert({ delivery: [d('WHATSAPP', 'NO_REPORT', true)] })!.label).toBe('No delivery report');
    expect(deliveryAlert({ delivery: [d('WHATSAPP', 'NO_REPORT', true), d('SMS', 'FAILED', true)] })!.label).toBe('Message failed');
    expect(deliveryAlert({ delivery: [] })!.label).toBe('No message sent');
  });
});
