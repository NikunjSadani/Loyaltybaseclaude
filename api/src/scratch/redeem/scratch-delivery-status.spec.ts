import {
  effectiveDelivery,
  loadReceiptStates,
  persistDeliveryFailures,
  SCRATCH_NO_REPORT_AFTER_MS,
  SCRATCH_PROBLEM_STATUSES,
  scrubReceiptReason,
} from './scratch-delivery-status';

describe('effectiveDelivery — scratch row + delivery receipt ⇒ one status (§10A)', () => {
  const sent = { status: 'SENT', error: null, receiptId: 'rc1' };

  it.each([
    ['QUEUED', 'QUEUED'],
    ['FAILED', 'FAILED'],
    ['NOT_CONFIGURED', 'NOT_CONFIGURED'],
    ['INVALID_RECIPIENT', 'INVALID_RECIPIENT'],
  ])('a non-SENT scratch status (%s) is unchanged, receipt ignored', (status, want) => {
    const r = effectiveDelivery({ status, error: 'why', receiptId: 'rc1' }, { status: 'DELIVERED', failureReason: null });
    expect(r).toEqual({ status: want, error: 'why', deliveryFailed: false });
  });

  it('SENT without a receipt id ⇒ SENT_UNTRACKED (accepted, no delivery report) — never "delivered"', () => {
    expect(effectiveDelivery({ status: 'SENT', error: null, receiptId: null }, null)).toEqual({ status: 'SENT_UNTRACKED', error: null, deliveryFailed: false });
  });

  it('SENT whose receipt row is gone (retention removed it / other tenant) ⇒ SENT_REPORT_GONE, not "never tracked"', () => {
    expect(effectiveDelivery(sent, undefined)).toEqual({ status: 'SENT_REPORT_GONE', error: null, deliveryFailed: false });
    expect(effectiveDelivery({ status: 'SENT', error: null }, undefined).status).toBe('SENT_UNTRACKED');
  });

  describe('no delivery report after 24 h (callback lost) ⇒ NO_REPORT, a problem', () => {
    const now = Date.parse('2026-12-01T12:00:00Z');
    const at = (msAgo: number) => new Date(now - msAgo);
    it.each(['QUEUED', 'SENT'])('receipt still %s more than 24 h after sentAt ⇒ NO_REPORT', (rs) => {
      const r = effectiveDelivery({ ...sent, sentAt: at(SCRATCH_NO_REPORT_AFTER_MS + 1) }, { status: rs, failureReason: null }, now);
      expect(r.status).toBe('NO_REPORT');
      expect(r.error).toMatch(/no delivery report/i);
      expect(r.deliveryFailed).toBe(false);
      expect(SCRATCH_PROBLEM_STATUSES).toContain('NO_REPORT');
    });
    it('inside 24 h it is still "waiting"', () => {
      expect(effectiveDelivery({ ...sent, sentAt: at(SCRATCH_NO_REPORT_AFTER_MS - 60_000) }, { status: 'SENT', failureReason: null }, now).status).toBe('SENT');
    });
    it('falls back to createdAt when sentAt is missing', () => {
      expect(
        effectiveDelivery({ ...sent, sentAt: null, createdAt: at(SCRATCH_NO_REPORT_AFTER_MS + 1) }, { status: 'QUEUED', failureReason: null }, now).status,
      ).toBe('NO_REPORT');
    });
    it('a DELIVERED / FAILED report is never turned into NO_REPORT', () => {
      expect(effectiveDelivery({ ...sent, sentAt: at(5 * SCRATCH_NO_REPORT_AFTER_MS) }, { status: 'DELIVERED', failureReason: null }, now).status).toBe('DELIVERED');
      expect(effectiveDelivery({ ...sent, sentAt: at(5 * SCRATCH_NO_REPORT_AFTER_MS) }, { status: 'FAILED', failureReason: 'x' }, now).status).toBe('FAILED');
    });
  });

  it('a PERSISTED "not delivered" (status FAILED + Not delivered prefix) stays deliveryFailed after the receipt is deleted', () => {
    const r = effectiveDelivery({ status: 'FAILED', error: 'Not delivered: Number blocked', receiptId: 'rc1' }, undefined);
    expect(r).toEqual({ status: 'FAILED', error: 'Not delivered: Number blocked', deliveryFailed: true });
    expect(effectiveDelivery({ status: 'FAILED', error: 'Send error: boom', receiptId: 'rc1' }, undefined).deliveryFailed).toBe(false);
  });

  it.each([
    ['QUEUED', 'SENT'],
    ['SENT', 'SENT'],
    ['DELIVERED', 'DELIVERED'],
    ['READ', 'READ'],
  ])('receipt %s ⇒ %s', (receipt, want) => {
    expect(effectiveDelivery(sent, { status: receipt, failureReason: null })).toEqual({ status: want, error: null, deliveryFailed: false });
  });

  it('receipt FAILED ⇒ FAILED with the reason, flagged deliveryFailed', () => {
    expect(effectiveDelivery(sent, { status: 'FAILED', failureReason: 'Number not on WhatsApp' })).toEqual({
      status: 'FAILED',
      error: 'Not delivered: Number not on WhatsApp',
      deliveryFailed: true,
    });
  });

  it('receipt FAILED without a reason still says so plainly', () => {
    expect(effectiveDelivery(sent, { status: 'FAILED', failureReason: null }).error).toBe(
      'Not delivered: the delivery report gave no reason',
    );
  });

  it('the failure reason never carries a link or a token', () => {
    const r = effectiveDelivery(sent, {
      status: 'FAILED',
      failureReason: 'rejected https://uat.gifsy.in/sc/AbCdEfGhIjKlMnOpQrStUv body AbCdEfGhIjKlMnOpQrStUvWx.',
    });
    expect(r.error).not.toMatch(/AbCdEf|https?:/);
    expect(scrubReceiptReason('x'.repeat(400)).length).toBeLessThanOrEqual(300);
  });
});

describe('loadReceiptStates — batched + tenant-scoped', () => {
  it('ONE query for all ids (deduped, nulls dropped), filtered by clientId', async () => {
    const findMany = jest.fn().mockResolvedValue([{ id: 'a', status: 'DELIVERED', failureReason: null }]);
    const m = await loadReceiptStates({ messageDeliveryReceipt: { findMany } }, 'pladis', ['a', null, 'b', 'a', undefined]);
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany.mock.calls[0][0].where).toEqual({ clientId: 'pladis', id: { in: ['a', 'b'] } });
    expect(m.get('a')).toEqual({ status: 'DELIVERED', failureReason: null });
    expect(m.has('b')).toBe(false);
  });

  it('no ids ⇒ no query', async () => {
    const findMany = jest.fn();
    await loadReceiptStates({ messageDeliveryReceipt: { findMany } }, 'pladis', [null]);
    expect(findMany).not.toHaveBeenCalled();
  });

  it('chunks very large lists (export) at 1,000 ids per query', async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    await loadReceiptStates({ messageDeliveryReceipt: { findMany } }, 'pladis', Array.from({ length: 2500 }, (_, i) => `r${i}`));
    expect(findMany).toHaveBeenCalledTimes(3);
  });
});

describe('persistDeliveryFailures — a FAILED receipt is copied onto the ScratchMessage (survives receipt retention)', () => {
  const receipts = new Map([
    ['ra', { status: 'FAILED', failureReason: 'Number blocked' }],
    ['rb', { status: 'FAILED', failureReason: 'Number blocked' }],
    ['rc', { status: 'FAILED', failureReason: 'Template rejected' }],
    ['rd', { status: 'DELIVERED', failureReason: null }],
  ]);
  const msgs = [
    { id: 'm1', status: 'SENT', receiptId: 'ra' },
    { id: 'm2', status: 'SENT', receiptId: 'rb' },
    { id: 'm3', status: 'SENT', receiptId: 'rc' },
    { id: 'm4', status: 'SENT', receiptId: 'rd' }, // delivered — untouched
    { id: 'm5', status: 'FAILED', receiptId: 'ra' }, // already persisted — untouched
    { id: 'm6', status: 'SENT', receiptId: null },
  ];

  it('one guarded, tenant-scoped updateMany per distinct reason (status SENT only ⇒ idempotent)', async () => {
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const n = await persistDeliveryFailures({ scratchMessage: { updateMany } }, 'pladis', msgs, receipts);
    expect(updateMany).toHaveBeenCalledTimes(2);
    expect(updateMany).toHaveBeenCalledWith({
      where: { clientId: 'pladis', id: { in: ['m1', 'm2'] }, status: 'SENT' },
      data: { status: 'FAILED', error: 'Not delivered: Number blocked' },
    });
    expect(updateMany).toHaveBeenCalledWith({
      where: { clientId: 'pladis', id: { in: ['m3'] }, status: 'SENT' },
      data: { status: 'FAILED', error: 'Not delivered: Template rejected' },
    });
    expect(n).toBe(2);
  });

  it('nothing to persist ⇒ no write', async () => {
    const updateMany = jest.fn();
    await persistDeliveryFailures({ scratchMessage: { updateMany } }, 'pladis', [msgs[3], msgs[4]], receipts);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('never throws — a failed write leaves the screen correct (it still reads the receipt)', async () => {
    const updateMany = jest.fn().mockRejectedValue(new Error('db down'));
    await expect(persistDeliveryFailures({ scratchMessage: { updateMany } }, 'pladis', msgs, receipts)).resolves.toBe(0);
  });
});
