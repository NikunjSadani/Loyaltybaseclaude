import { redeemLockKeys } from '../redeem/redeem.rules';
import {
  adminLockKeys,
  cardResetData,
  checkReason,
  deleteConfirmLines,
  deletePreviewText,
  drawToUndo,
  isRequestIdShaped,
  LIVE_REDEMPTION,
  lockVerdict,
  LockCardIn,
  outletAfterRemoval,
  paymentFileLockMessage,
  scratchPayoutsLockKey,
  TDS_LOCK_MESSAGE,
} from './redemption-admin.rules';

const card = (over: Partial<LockCardIn> = {}): LockCardIn => ({
  id: 'k1',
  payoutStatus: 'NONE',
  currentExportId: null,
  offPortalPaymentId: null,
  tdsRecordedAt: null,
  tdsVoidedAt: null,
  utr: null,
  paidAt: null,
  ...over,
});

describe('redemption admin rules — reason + request id', () => {
  it('requires 5..500 characters (trimmed)', () => {
    expect(checkReason(undefined)).toEqual({ error: 'Give a reason (at least 5 characters).' });
    expect(checkReason('  abcd  ')).toEqual({ error: 'Give a reason (at least 5 characters).' });
    expect(checkReason(' wrong outlet ')).toEqual({ reason: 'wrong outlet' });
    expect(checkReason('x'.repeat(501))).toEqual({ error: 'The reason is longer than 500 characters.' });
    expect(checkReason(42)).toHaveProperty('error');
  });
  it('request id: a UUID-like key only', () => {
    expect(isRequestIdShaped('3f1c2a9e-0b7d-4f7e-9a51-2a0c4b9d1e77')).toBe(true);
    expect(isRequestIdShaped('short')).toBe(false);
    expect(isRequestIdShaped('has space in it')).toBe(false);
    expect(isRequestIdShaped(undefined)).toBe(false);
  });
});

describe('redemption admin rules — "not in a payment file" lock', () => {
  const file = { code: 'PAY-PL25-3', createdAt: new Date('2026-12-12T06:00:00Z') };
  it('unlocked: every card NONE, no payment file, no 194R — also after scratch / approval', () => {
    expect(lockVerdict([card(), card({ id: 'k2' })], [], 0)).toEqual({ locked: false });
  });
  it.each([
    ['EXPORTED', card({ payoutStatus: 'EXPORTED', currentExportId: 'e1' })],
    ['PAID', card({ payoutStatus: 'PAID', utr: 'UTR1', paidAt: new Date() })],
    ['FAILED after export', card({ payoutStatus: 'FAILED' })],
    ['a stray UTR', card({ utr: 'X' })],
  ])('locked when a card is %s', (_n, c) => {
    const v = lockVerdict([card({ id: 'k0' }), c], [file], 0);
    expect(v).toMatchObject({ locked: true, kind: 'PAYMENT_FILE' });
    expect(v.locked && v.message).toBe('Locked — card(s) already in payment file PAY-PL25-3 (12 Dec 2026). A redemption can be edited or deleted only before any of its cards is in a payment file.');
  });
  it('locked by a membership row alone (a card back to NONE is still "was in a payment file")', () => {
    expect(lockVerdict([card()], [file], 0)).toMatchObject({ locked: true, kind: 'PAYMENT_FILE' });
  });
  it('194R: any off-portal / TDS trace refuses with its own message (never undone here)', () => {
    for (const c of [card({ offPortalPaymentId: 'op1' }), card({ tdsRecordedAt: new Date() }), card({ tdsVoidedAt: new Date() })]) {
      expect(lockVerdict([c], [], 0)).toMatchObject({ locked: true, kind: 'TDS', message: TDS_LOCK_MESSAGE });
    }
    expect(lockVerdict([card()], [], 1)).toMatchObject({ locked: true, kind: 'TDS' });
  });
  it('the message lists each file once, oldest first, with its IST date', () => {
    const a = { code: 'PAY-PL25-2', createdAt: new Date('2026-12-10T20:00:00Z') }; // 11 Dec IST
    expect(paymentFileLockMessage([file, a, file])).toContain('PAY-PL25-3 (12 Dec 2026), PAY-PL25-2 (11 Dec 2026)');
    const v = lockVerdict([card()], [file, a], 0);
    expect(v.locked && v.message).toContain('PAY-PL25-2 (11 Dec 2026), PAY-PL25-3 (12 Dec 2026)');
  });
});

describe('redemption admin rules — delete effects', () => {
  it('confirm text: exactly what will happen', () => {
    expect(deletePreviewText(2, 'Ravi Kumar')).toBe("2 cards go back to Ravi Kumar; the outlet's link stops working.");
    expect(deletePreviewText(1, 'Ravi')).toBe("1 card goes back to Ravi; the outlet's link stops working.");
  });
  it('a card goes back to the rep: HELD, unscratched, valueless, undecided, no redemption', () => {
    expect(cardResetData('su1')).toEqual({
      status: 'HELD',
      holderSalesUserId: 'su1',
      redemptionId: null,
      slot: null,
      amountPaise: null,
      zoneKey: null,
      drawnAt: null,
      revealedAt: null,
      revealKey: null,
      approvalStatus: null,
      approvedById: null,
      approvedAt: null,
      approvalRemark: null,
      approvalSubRemark: null,
    });
  });
  it('the draw to give back: per zone + amount', () => {
    expect(
      drawToUndo(
        [
          { amountPaise: 1000n, zoneKey: 'Z1' },
          { amountPaise: 1000n, zoneKey: 'Z1' },
          { amountPaise: 5000n, zoneKey: null },
          { amountPaise: null, zoneKey: 'Z1' },
        ],
        'UNZONED',
      ),
    ).toEqual([
      { zoneKey: 'Z1', amountPaise: 1000n, count: 2 },
      { zoneKey: 'UNZONED', amountPaise: 5000n, count: 1 },
    ]);
  });
  it('the outlet: no live redemption left ⇒ cases 0, cards 0, binding reset', () => {
    expect(outletAfterRemoval({ count: 0, maxCasesAfterCents: null, cards: 0 })).toEqual({ casesCents: 0, cardsIssued: 0, resetBinding: true });
  });
  it('the outlet: rebuilt from what REMAINS — cases = the largest remaining casesAfter, cards = their sum (order-independent)', () => {
    // Outlet with A (0→20, 2 cards), B (20→30, 1 card), C (30→45, 2 cards). Delete in either order ⇒ the same end state.
    const reds = { A: { after: 2000, cards: 2 }, B: { after: 3000, cards: 1 }, C: { after: 4500, cards: 2 } };
    const remaining = (live: Array<keyof typeof reds>) => ({
      count: live.length,
      maxCasesAfterCents: live.length ? Math.max(...live.map((k) => reds[k].after)) : null,
      cards: live.reduce((n, k) => n + reds[k].cards, 0),
    });
    // C then A
    expect(outletAfterRemoval(remaining(['A', 'B']))).toEqual({ casesCents: 3000, cardsIssued: 3, resetBinding: false });
    expect(outletAfterRemoval(remaining(['B']))).toEqual({ casesCents: 3000, cardsIssued: 1, resetBinding: false });
    // A then C
    expect(outletAfterRemoval(remaining(['B', 'C']))).toEqual({ casesCents: 4500, cardsIssued: 3, resetBinding: false });
    expect(outletAfterRemoval(remaining(['B']))).toEqual({ casesCents: 3000, cardsIssued: 1, resetBinding: false });
  });
  it('the Delete confirm says what is destroyed, that the outlet gets NO message, and that it cannot be undone', () => {
    const full = deleteConfirmLines({
      cardCount: 2,
      repName: 'Ravi Kumar',
      scratched: { cards: 1, amountPaise: 5000 },
      approved: { cards: 2, amountPaise: 15000 },
      bindingCleared: true,
      upiCleared: true,
    });
    expect(full).toEqual([
      '2 cards go back to Ravi Kumar; they can be given again.',
      'The outlet already scratched and saw ₹50.',
      'Head office approved 2 cards (₹150) — these approvals are discarded.',
      "The outlet's UPI ID, club and mobile link are cleared.",
      "The outlet is NOT sent any message; its link will just say it's no longer valid.",
      'The outlet can be given cards again.',
      'This cannot be undone.',
    ]);
    const bare = deleteConfirmLines({ cardCount: 1, repName: 'R', scratched: { cards: 0, amountPaise: 0 }, approved: { cards: 0, amountPaise: 0 }, bindingCleared: false, upiCleared: false });
    expect(bare).toEqual([
      '1 card goes back to R; they can be given again.',
      "The outlet is NOT sent any message; its link will just say it's no longer valid.",
      'The outlet can be given cards again.',
      'This cannot be undone.',
    ]);
    // "can be given cards again" only when true (re-audit 2026-12-15): otherwise the reason, never the promise.
    const blocked = deleteConfirmLines({ ...{ cardCount: 1, repName: 'R', scratched: { cards: 0, amountPaise: 0 }, approved: { cards: 0, amountPaise: 0 }, bindingCleared: false, upiCleared: false }, redeemAgainBlocked: 'ONCE-ONLY reason' });
    expect(blocked).toContain('ONCE-ONLY reason');
    expect(blocked).not.toContain('The outlet can be given cards again.');
    expect(deleteConfirmLines({ cardCount: 1, repName: 'R', scratched: { cards: 0, amountPaise: 0 }, approved: { cards: 0, amountPaise: 0 }, bindingCleared: true, upiCleared: false })).toContain(
      "The outlet's club and mobile link are cleared.",
    );
  });
});

describe('redemption admin rules — locks + soft delete filter', () => {
  it('outlet + mobile keys are the redeem submit’s own keys (same strings ⇒ same advisory locks), sorted, de-duplicated', () => {
    const keys = adminLockKeys('c1', ['OUT1'], ['9800000001']);
    expect(keys).toEqual(redeemLockKeys('c1', 'OUT1', '9800000001'));
    expect(adminLockKeys('c1', ['B', 'A', 'A', ''], ['9', ''], ['scratch:once-root:c1:x'])).toEqual(
      ['scratch:m:c1:9', 'scratch:o:c1:A', 'scratch:o:c1:B', 'scratch:once-root:c1:x'].sort(),
    );
  });
  it('the payouts writer lock key is the payouts service’s', () => {
    expect(scratchPayoutsLockKey('c1')).toBe('scratch:payouts:c1');
  });
  it('LIVE_REDEMPTION = deletedAt null', () => {
    expect(LIVE_REDEMPTION).toEqual({ deletedAt: null });
  });
});
