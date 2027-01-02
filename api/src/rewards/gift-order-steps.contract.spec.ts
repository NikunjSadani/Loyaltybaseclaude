/**
 * Contract: the admin gift order page (/admin/gift-orders/[id]) offers exactly the status steps the server accepts.
 *
 * For every order type × status × channel × viewer, the REAL getFulfilmentOrder response goes through the page's
 * REAL step picker (platform/src/lib/gift-orders.ts) and is compared with the server's REAL refusal functions.
 * Nothing is copied here: a change on either side that the other does not follow fails this spec.
 */
import { PayoutMode, RedemptionStatus } from '@prisma/client';
import { JwtPayload } from '../common/decorators/current-user.decorator';
import { giftOrderSteps, isTerminalStatus } from '../../../platform/src/lib/gift-orders';
import { RewardsService, digitalVoucherDeliveryRefusal, manualTransitionRefusal } from './rewards.service';

const CODE = 'AMZN-9876-5432-QRST';
const at = new Date();
const PLACED = { hubblePlaceAttemptAt: at.toISOString() };
const flagged = (reason: string, more: Record<string, unknown> = {}) => ({
  hubbleNeedsReconcile: true, hubbleReconcileReason: reason, ...more,
});

/** Order types: what makes the server treat two orders in the same status differently. */
const TYPES: Record<string, Record<string, unknown>> = {
  'physical gift': { redemptionMode: PayoutMode.PHYSICAL_GIFT },
  'cash UPI': { redemptionMode: PayoutMode.UPI },
  'cash bank transfer': { redemptionMode: PayoutMode.BANK_TRANSFER },
  'voucher, no code': {},
  'voucher, blank code': { voucherCode: '  ' },
  'voucher, manual code issued': { voucherCode: CODE, voucherProvider: 'Croma' },
  'Hubble: place attempt only': { metadata: PLACED },
  'Hubble: provider stamped': { voucherProvider: 'Hubble', metadata: { ...PLACED, hubbleStatus: 'PROCESSING', hubbleOrderId: 'h1' } },
  'Hubble: code issued': { voucherProvider: 'Hubble', voucherCode: CODE, metadata: { hubbleStatus: 'SUCCESS', hubbleOrderId: 'h1' } },
  'Hubble: never placed (not configured)': { metadata: flagged('HUBBLE_NOT_CONFIGURED') },
  'Hubble: never placed (invalid amount)': { metadata: flagged('HUBBLE_INVALID_AMOUNT') },
  'Hubble: never placed, attempt recorded': { metadata: flagged('HUBBLE_NOT_CONFIGURED', PLACED) },
  'Hubble: indeterminate': { metadata: flagged('HUBBLE_INDETERMINATE', PLACED) },
  'Hubble: flag closed, reason kept': { metadata: { hubbleNeedsReconcile: false, hubbleReconcileReason: 'HUBBLE_INDETERMINATE' } },
  'Hubble: status only': { metadata: { hubbleStatus: 'FAILED' } },
  'Hubble: manual override, code': { voucherCode: CODE, voucherProvider: 'Croma', metadata: { ...PLACED, hubbleStatus: 'MANUAL_OVERRIDE' } },
  'Hubble: manual override, flagged later': {
    voucherCode: CODE, voucherProvider: 'Croma',
    metadata: flagged('HUBBLE_SUCCESS_MANUAL_CODE_PRESENT', { hubbleStatus: 'MANUAL_OVERRIDE' }),
  },
  'Hubble: released': { metadata: { ...PLACED, hubbleStatus: 'RELEASED' } },
  'Hubble: released, provider kept': { voucherProvider: 'Hubble', metadata: { hubbleStatus: 'RELEASED' } },
};

const VIEWERS: Record<string, { user: JwtPayload; perms: string[] }> = {
  'Gifsy admin (full code)': {
    user: { sub: 'g1', role: 'GIFSY_ADMIN', clientId: 'deoleo', assumed: true, phone: '9990001111', name: '' } as JwtPayload,
    perms: [],
  },
  'Gifsy staff (masked code)': {
    user: { sub: 's1', role: 'GIFSY_STAFF', clientId: 'deoleo', assumed: true, gifsyRoleId: 'r1', phone: '9990004444', name: '' } as JwtPayload,
    perms: ['rewards:read', 'rewards:manage_orders'],
  },
};

const STATUSES = Object.values(RedemptionStatus);
const CHANNELS = [null, 'GIFSY_WAREHOUSE', 'DIGITAL_VOUCHER'];

const rowOf = (type: string, status: string, fulfilmentChannel: string | null) => ({
  id: 'o1', orderNumber: 'RDM-1', redemptionMode: PayoutMode.GIFT_CARD, voucherCode: null, voucherPin: null,
  voucherProvider: null, metadata: null, quantity: 1, totalPointsCost: 500, valuePaise: 50000n, createdAt: at, updatedAt: at,
  reward: { name: 'Gift' }, partner: { businessName: 'S', clientId: null }, fulfilledByVendor: null, statusHistory: [],
  ...TYPES[type], status, fulfilmentChannel,
});

async function responseFor(row: ReturnType<typeof rowOf>, viewer: string) {
  const { user, perms } = VIEWERS[viewer];
  const prisma = { redemptionOrder: { findFirst: async () => row, findMany: async () => [] } };
  const roles = { getPermissions: async () => new Set(perms) };
  const none = {} as never;
  const service = new RewardsService(prisma as never, none, none, none, none, none, roles as never);
  // Over the wire, as the page receives it.
  return JSON.parse(JSON.stringify(await service.getFulfilmentOrder(user, 'o1')));
}

describe('gift order page steps = server rules', () => {
  const cases = Object.keys(VIEWERS).flatMap((v) => Object.keys(TYPES).map((t): [string, string] => [v, t]));

  it.each(cases)('%s — %s: every status and channel', async (viewer, type) => {
    for (const status of STATUSES) {
      for (const channel of CHANNELS) {
        const row = rowOf(type, status, channel);
        const accepted = STATUSES.filter(
          (to) => manualTransitionRefusal(row as never, to, {}) === null && digitalVoucherDeliveryRefusal(row as never, to, {}) === null,
        );
        const { steps, note } = giftOrderSteps(await responseFor(row, viewer));
        expect({ status, channel, steps: [...steps].sort() }).toEqual({ status, channel, steps: [...accepted].sort() });
        // An open order with no step always says why — and not with the catch-all sentence.
        if (steps.length === 0 && !isTerminalStatus(status)) {
          expect(note).toBeTruthy();
          expect(note).not.toMatch(/right now/);
        }
      }
    }
  });

  it('the table is not one-sided: some steps are accepted and some are refused by order type', () => {
    const accepts = (type: string, to: string) => manualTransitionRefusal(rowOf(type, 'CONFIRMED', null) as never, to, {}) === null;
    expect(accepts('physical gift', 'RETURNED')).toBe(true);
    for (const t of ['cash UPI', 'voucher, manual code issued', 'Hubble: place attempt only']) expect(accepts(t, 'RETURNED')).toBe(false);
  });

  it('the Hubble flags carry no voucher code, and a masked viewer still never receives it', async () => {
    const row = rowOf('Hubble: code issued', 'DELIVERED', null);
    const res = await responseFor(row, 'Gifsy staff (masked code)');
    expect(res).toMatchObject({ hubbleForwardBlocked: false, hubbleRefundBlocked: true, voucherIssued: true });
    expect(JSON.stringify(res)).not.toContain('9876');
    expect(res).not.toHaveProperty('metadata');
  });
});
