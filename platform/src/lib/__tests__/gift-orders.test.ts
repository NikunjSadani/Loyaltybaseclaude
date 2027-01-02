// @vitest-environment node
/// <reference types="vitest/globals" />
/**
 * Gift dispatch — pure logic (lib/gift-orders).
 *
 * Covers the order page's status steps and the reason shown when there are none, the confirm-copy for wallet/value-touching edges, the list-filter query
 * builder, the fulfilment-payload builder, and the status-timeline derivation.
 */
import { describe, it, expect } from 'vitest';
import {
  giftOrderSteps,
  isTerminalStatus,
  isReversal,
  isWalletTouching,
  confirmCopyFor,
  buildListQuery,
  isFiltersEmpty,
  emptyGiftOrderFilters,
  buildFulfilmentPayload,
  resetNonApplicableFields,
  validateFulfilment,
  emptyFulfilmentDraft,
  isMaskedVoucherValue,
  isVoucherChannel,
  channelLabel,
  buildTimeline,
  type GiftOrderDetail,
} from '../gift-orders';

// The steps for every order type are compared with the server's real rules in
// api/src/rewards/gift-order-steps.contract.spec.ts; here: the explanations, and the two rules this page adds.
describe('giftOrderSteps', () => {
  const physical = { redemptionMode: 'PHYSICAL_GIFT' };

  it('a plain order gets every step of its status and no note', () => {
    expect(giftOrderSteps({ status: 'CONFIRMED', ...physical })).toEqual({ steps: ['PROCESSING', 'CANCELLED', 'RETURNED'], note: null });
    expect(giftOrderSteps({ status: 'DELIVERED', ...physical })).toEqual({ steps: ['RETURNED'], note: null });
    expect(isReversal('DELIVERED', 'RETURNED')).toBe(true);
  });

  it('closed orders are terminal: no steps, no note; open ones are not terminal', () => {
    for (const s of ['CANCELLED', 'RETURNED', 'FAILED', 'REVERSED']) {
      expect(isTerminalStatus(s)).toBe(true);
      expect(giftOrderSteps({ status: s, ...physical })).toEqual({ steps: [], note: null });
    }
    expect(isTerminalStatus('DELIVERED')).toBe(false);
  });

  it('a digital voucher with no saved code: Delivered is hidden and the note says to save the code first', () => {
    const o = { status: 'DISPATCHED', redemptionMode: 'GIFT_CARD', fulfilmentChannel: 'DIGITAL_VOUCHER' };
    const r = giftOrderSteps(o);
    expect(r.steps).toEqual(['RETURNED']);
    expect(r.note).toMatch(/first save its voucher code/i);
    expect(giftOrderSteps({ ...o, voucherCode: '••••' })).toEqual({ steps: ['DELIVERED'], note: null });
    expect(giftOrderSteps({ ...o, fulfilmentChannel: 'GIFSY_WAREHOUSE' }).steps).toContain('DELIVERED');
  });

  it.each([
    ['cash', { status: 'CONFIRMED', redemptionMode: 'UPI' }, /settled through the bank payout/i],
    ['issued code', { status: 'DELIVERED', redemptionMode: 'GIFT_CARD', voucherCode: 'X' }, /Voucher cancelled with vendor/],
    ['with Hubble, no code', { status: 'PROCESSING', redemptionMode: 'GIFT_CARD', hubbleForwardBlocked: true, hubbleRefundBlocked: true }, /Retry with Hubble/],
    ['issued by Hubble', { status: 'DELIVERED', redemptionMode: 'GIFT_CARD', voucherCode: 'X', hubbleForwardBlocked: false, hubbleRefundBlocked: true }, /voucher may already exist/i],
  ])('no step available (%s): says why', (_name, order, why) => {
    const r = giftOrderSteps(order);
    expect(r.steps).toEqual([]);
    expect(r.note).toMatch(why);
  });
});

describe('confirm copy', () => {
  it('flags DELIVERED→RETURNED as a dangerous value reversal', () => {
    const c = confirmCopyFor('DELIVERED', 'RETURNED');
    expect(c.danger).toBe(true);
    expect(c.description.toLowerCase()).toContain('194r');
    expect(isWalletTouching('RETURNED')).toBe(true);
  });

  it.each(['CONFIRMED', 'DISPATCHED'])('%s→RETURNED warns that points are refunded and the value zeroed, and promises no message', (from) => {
    const c = confirmCopyFor(from, 'RETURNED');
    expect(c.danger).toBe(true);
    expect(c.description).toMatch(/refunds all the points/i);
    expect(c.description).toMatch(/order value to zero/i);
    expect(c.description).toMatch(/not sent a message/i);
    expect(c.description).toMatch(/cannot be undone/i);
  });

  it('cancelling promises a refund only when points were taken', () => {
    expect(confirmCopyFor('PENDING', 'CANCELLED').description).toMatch(/no points were taken/i);
    expect(confirmCopyFor('CONFIRMED', 'CANCELLED').description).toMatch(/refunds the member's points/i);
  });

  it('flags CANCELLED / FAILED as dangerous (points refund)', () => {
    expect(confirmCopyFor('PENDING', 'CANCELLED').danger).toBe(true);
    expect(confirmCopyFor('PROCESSING', 'FAILED').danger).toBe(true);
  });

  it('FAILED says what the server does: all points refunded, no message to the member', () => {
    const d = confirmCopyFor('PROCESSING', 'FAILED').description;
    expect(d).toMatch(/refunds all the points taken/i);
    expect(d).toMatch(/not sent a message/i);
    expect(d).not.toMatch(/policy/i);
  });

  it('treats a routine forward step as non-dangerous', () => {
    const c = confirmCopyFor('PROCESSING', 'DISPATCHED');
    expect(c.danger).toBe(false);
    expect(isWalletTouching('DISPATCHED')).toBe(false);
  });
});

describe('list-filter query builder', () => {
  it('emits only active constraints (drops the "all" sentinel)', () => {
    const q = buildListQuery({ clientId: 'deoleo', status: 'DISPATCHED', channel: 'all', q: 'DEO-26-1' });
    expect(q).toContain('clientId=deoleo');
    expect(q).toContain('status=DISPATCHED');
    expect(q).not.toContain('channel=');
    expect(q).toContain('q=DEO-26-1');
  });

  it('always paginates and starts with ?', () => {
    const q = buildListQuery(emptyGiftOrderFilters());
    expect(q.startsWith('?')).toBe(true);
    expect(q).toContain('page=1');
    expect(q).toContain('limit=100');
  });

  it('detects an empty filter set', () => {
    expect(isFiltersEmpty(emptyGiftOrderFilters())).toBe(true);
    expect(isFiltersEmpty({ ...emptyGiftOrderFilters(), status: 'DELIVERED' })).toBe(false);
  });
});

describe('fulfilment payload', () => {
  it('requires a channel', () => {
    expect(validateFulfilment(emptyFulfilmentDraft()).ok).toBe(false);
    expect(validateFulfilment({ ...emptyFulfilmentDraft(), fulfilmentChannel: 'GIFSY_WAREHOUSE' }).ok).toBe(true);
  });

  it('sends the full SHIPPING field set (blanks → null so the backend clears them) but OMITS blank voucher fields', () => {
    const body = buildFulfilmentPayload({
      fulfilmentChannel: 'FULFILLED_BY_AMAZON',
      logisticsPartner: '  Amazon Logistics  ',
      trackingNumber: 'TRK1',
      trackingUrl: '',
      supplierOrderRef: '403-123',
      voucherCode: '',
      voucherPin: '',
      voucherProvider: '',
    });
    // Every shipping field is present; a blanked one is null (not omitted) so a stale value can
    // be cleared. null (not '') keeps the backend's @IsOptional() @IsUrl() on trackingUrl happy.
    // Blank voucher fields are OMITTED: the backend 400s a null voucherCode / voucherProvider
    // (a stored code is only cleared by "Voucher cancelled with vendor") — that broke every save.
    expect(body).toEqual({
      fulfilmentChannel: 'FULFILLED_BY_AMAZON',
      logisticsPartner: 'Amazon Logistics',
      trackingNumber: 'TRK1',
      trackingUrl: null,
      supplierOrderRef: '403-123',
    });
    expect(Object.values(body)).not.toContain(undefined);
  });

  it('sends entered voucher fields trimmed (a re-sent stored code is a backend no-op)', () => {
    const body = buildFulfilmentPayload({
      fulfilmentChannel: 'DIGITAL_VOUCHER',
      logisticsPartner: '',
      trackingNumber: '',
      trackingUrl: '',
      supplierOrderRef: '',
      voucherCode: ' CARD-1 ',
      voucherPin: ' 12 ',
      voucherProvider: ' Croma ',
    });
    expect(body).toMatchObject({ voucherCode: 'CARD-1', voucherPin: '12', voucherProvider: 'Croma' });
  });

  it('PIN: sent trimmed only when entered (never a null clear); a PIN without a code fails validation', () => {
    const base = { ...emptyFulfilmentDraft(), fulfilmentChannel: 'DIGITAL_VOUCHER' };
    expect(buildFulfilmentPayload({ ...base, voucherCode: 'CARD-1', voucherPin: '  4821 ' }).voucherPin).toBe('4821');
    expect('voucherPin' in buildFulfilmentPayload({ ...base, voucherCode: 'CARD-1', voucherPin: '  ' })).toBe(false);
    expect(validateFulfilment({ ...base, voucherPin: '4821' })).toEqual({
      ok: false,
      error: 'Enter the card number before the PIN',
    });
    expect(validateFulfilment({ ...base, voucherCode: 'CARD-1', voucherPin: '4821' }).ok).toBe(true);
    expect(emptyFulfilmentDraft({ id: 'o', status: 'CONFIRMED', createdAt: '', voucherPin: '99' }).voucherPin).toBe('99');
  });

  it('knows a digital-voucher channel', () => {
    expect(isVoucherChannel('DIGITAL_VOUCHER')).toBe(true);
    expect(isVoucherChannel('GIFSY_WAREHOUSE')).toBe(false);
    expect(channelLabel('DIGITAL_VOUCHER')).toBe('Digital voucher');
  });
});

describe('channel toggle field reset', () => {
  const physical = {
    fulfilmentChannel: 'GIFSY_WAREHOUSE',
    logisticsPartner: 'Delhivery',
    trackingNumber: 'TRK1',
    trackingUrl: 'https://t.example/TRK1',
    supplierOrderRef: '403-123',
    voucherCode: 'AMZ-1',
    voucherPin: '',
    voucherProvider: 'Amazon Pay',
  };

  it('switching to DIGITAL_VOUCHER drops the shipping fields (keeps voucher fields)', () => {
    const out = resetNonApplicableFields({ ...physical, fulfilmentChannel: 'DIGITAL_VOUCHER' });
    expect(out.logisticsPartner).toBe('');
    expect(out.trackingNumber).toBe('');
    expect(out.trackingUrl).toBe('');
    expect(out.supplierOrderRef).toBe('');
    expect(out.voucherCode).toBe('AMZ-1');
    expect(out.voucherProvider).toBe('Amazon Pay');
  });

  it('switching to a physical channel drops the voucher fields (keeps shipping fields)', () => {
    const out = resetNonApplicableFields(physical);
    expect(out.voucherCode).toBe('');
    expect(out.voucherPin).toBe('');
    expect(out.voucherProvider).toBe('');
    expect(out.trackingNumber).toBe('TRK1');
    expect(out.logisticsPartner).toBe('Delhivery');
  });

  it('F1: a channel round-trip restores the STORED (locked) code / provider / PIN — never blanks them', () => {
    const stored = { voucherCode: 'CARD-1', voucherProvider: 'Croma', voucherPin: '4821' };
    const away = resetNonApplicableFields({ ...physical, voucherCode: 'CARD-1' }, stored);
    expect(away.voucherCode).toBe('');
    const back = resetNonApplicableFields({ ...away, fulfilmentChannel: 'DIGITAL_VOUCHER' }, stored);
    expect(back).toMatchObject({ voucherCode: 'CARD-1', voucherProvider: 'Croma', voucherPin: '4821' });
  });

  it('F1: the PIN rule counts a STORED code as "card number present"; any channel is valid with a stored code', () => {
    const d = { ...emptyFulfilmentDraft(), fulfilmentChannel: 'DIGITAL_VOUCHER', voucherPin: '4821' };
    expect(validateFulfilment(d).ok).toBe(false);
    expect(validateFulfilment(d, { voucherCode: 'CARD-1' }).ok).toBe(true);
    // A physical gift card carries a card no. / PIN too — a switch to a physical channel is fine.
    for (const ch of ['GIFSY_WAREHOUSE', 'BRAND', 'FULFILLED_BY_AMAZON']) {
      expect(validateFulfilment({ ...emptyFulfilmentDraft(), fulfilmentChannel: ch }, { voucherCode: 'CARD-1' })).toEqual({ ok: true });
    }
    // …and the switch never sends a blank "clear" of the stored code.
    const away = resetNonApplicableFields({ ...emptyFulfilmentDraft(), voucherCode: 'CARD-1', fulfilmentChannel: 'BRAND' }, { voucherCode: 'CARD-1' });
    expect(buildFulfilmentPayload(away)).not.toHaveProperty('voucherCode');
  });

  it('a cleared shipping field then rides the payload as null (backend clears it)', () => {
    const toggled = resetNonApplicableFields({ ...physical, fulfilmentChannel: 'DIGITAL_VOUCHER' });
    const body = buildFulfilmentPayload(toggled);
    expect(body.trackingNumber).toBeNull();
    expect(body.trackingUrl).toBeNull();
    expect(body.voucherCode).toBe('AMZ-1');
  });
});

describe('masked voucher values are never written back (owner 2026-12-08)', () => {
  const maskedOrder = {
    id: 'o1', status: 'DISPATCHED', createdAt: '', fulfilmentChannel: 'DIGITAL_VOUCHER',
    voucherCode: '••••WXYZ', voucherPin: '••••', voucherProvider: 'Amazon', voucherCodeMasked: true,
  } as GiftOrderDetail;

  it('isMaskedVoucherValue spots the mask character only', () => {
    expect(isMaskedVoucherValue('••••WXYZ')).toBe(true);
    expect(isMaskedVoucherValue('••••')).toBe(true);
    expect(isMaskedVoucherValue('AMZN-1234-WXYZ')).toBe(false);
    expect(isMaskedVoucherValue(null)).toBe(false);
  });

  it('emptyFulfilmentDraft never seeds a masked code / PIN into the editable draft', () => {
    const d = emptyFulfilmentDraft(maskedOrder);
    expect(d.voucherCode).toBe('');
    expect(d.voucherPin).toBe('');
    expect(d.voucherProvider).toBe('Amazon');
  });

  it('a save of the masked order (any channel round-trip) carries no voucher code / PIN at all', () => {
    const d = emptyFulfilmentDraft(maskedOrder);
    const body = buildFulfilmentPayload({ ...d, trackingNumber: '' }, maskedOrder);
    expect(body).not.toHaveProperty('voucherCode');
    expect(body).not.toHaveProperty('voucherPin');
    expect(body).not.toHaveProperty('voucherProvider'); // unchanged from stored
    const away = resetNonApplicableFields({ ...d, fulfilmentChannel: 'BRAND' }, maskedOrder);
    const back = resetNonApplicableFields({ ...away, fulfilmentChannel: 'DIGITAL_VOUCHER' }, maskedOrder);
    expect(back.voucherCode).toBe('');
    expect(back.voucherPin).toBe('');
    expect(JSON.stringify(buildFulfilmentPayload(back, maskedOrder))).not.toContain('•');
  });

  it('even a draft that somehow holds the stored mask is not re-sent (equal to stored = no change)', () => {
    const d = { ...emptyFulfilmentDraft(maskedOrder), voucherCode: '••••WXYZ', voucherPin: '••••' };
    const body = buildFulfilmentPayload(d, maskedOrder);
    expect(body).not.toHaveProperty('voucherCode');
    expect(body).not.toHaveProperty('voucherPin');
  });

  it('a full-access operator: an unchanged stored code is omitted, a newly typed PIN is still sent', () => {
    const stored = { voucherCode: 'AMZN-1234-WXYZ', voucherPin: null, voucherProvider: 'Amazon' };
    const d = { ...emptyFulfilmentDraft({ ...stored, id: 'o', status: 'DISPATCHED', createdAt: '', fulfilmentChannel: 'DIGITAL_VOUCHER' }), voucherPin: ' 4821 ' };
    const body = buildFulfilmentPayload(d, stored);
    expect(body).not.toHaveProperty('voucherCode');
    expect(body.voucherPin).toBe('4821');
  });
});

describe('timeline', () => {
  it('prefers backend statusHistory, ordered ascending', () => {
    const o = {
      id: 'o1',
      status: 'DELIVERED',
      createdAt: '2026-01-01T00:00:00Z',
      statusHistory: [
        { status: 'DELIVERED', at: '2026-01-03T00:00:00Z', byName: 'Ops' },
        { status: 'PENDING', at: '2026-01-01T00:00:00Z' },
      ],
    } as GiftOrderDetail;
    const t = buildTimeline(o);
    expect(t[0].status).toBe('Pending');
    expect(t[t.length - 1].status).toBe('Delivered');
    expect(t[t.length - 1].note).toContain('by Ops');
  });

  it('a back-dated (fulfilment sheet) step shows its effective date and says when it was entered', () => {
    const now = Date.now();
    const effective = new Date(now - 10 * 86_400_000).toISOString();
    const recorded = new Date(now).toISOString();
    const o = {
      id: 'o3',
      status: 'DELIVERED',
      createdAt: new Date(now - 20 * 86_400_000).toISOString(),
      statusHistory: [
        { status: 'CONFIRMED', at: new Date(now - 20 * 86_400_000).toISOString(), recordedAt: null },
        { status: 'DELIVERED', at: effective, recordedAt: recorded, byName: 'Ops' },
      ],
    } as GiftOrderDetail;
    const t = buildTimeline(o);
    const delivered = t[t.length - 1];
    expect(delivered.date).toBe(effective);
    expect(delivered.note).toContain('by Ops');
    expect(delivered.note).toContain('date from the fulfilment sheet, entered');
    expect(t[0].note ?? '').not.toContain('fulfilment sheet');
    // A step that took its date from the Delivery date says so (not that the sheet gave it a date).
    const o2 = {
      ...o,
      statusHistory: [{ status: 'DISPATCHED', at: effective, recordedAt: recorded, dateOrigin: 'date taken from the Delivery date in the fulfilment sheet' }],
    } as GiftOrderDetail;
    expect(buildTimeline(o2)[0].note).toMatch(/^date taken from the Delivery date in the fulfilment sheet, entered /);
  });

  it('falls back to timestamps when no history', () => {
    const o = {
      id: 'o2',
      status: 'DISPATCHED',
      createdAt: '2026-01-01T00:00:00Z',
      dispatchedAt: '2026-01-02T00:00:00Z',
      trackingNumber: 'TRK9',
    } as GiftOrderDetail;
    const t = buildTimeline(o);
    expect(t.map((s) => s.status)).toContain('Dispatched');
    expect(t.find((s) => s.status === 'Dispatched')?.note).toContain('TRK9');
  });
});
