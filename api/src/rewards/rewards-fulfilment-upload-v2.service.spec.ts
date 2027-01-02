/**
 * Bulk fulfilment upload v2 (2026-11-30) — through the REAL guarded transitionOrder, against a small
 * stateful fake of the order row: the one-upload jump (one history row per step, ONE member
 * notification), a jump stopping mid-way, backward / unreachable targets, lenient status input, the
 * Dispatch / Delivery date columns (stamps, history metadata, row errors, FY notice) and the timeline
 * readers preferring the back-dated effective time.
 *
 * Dates are computed relative to `new Date()` (never hardcoded).
 */
import { Test, TestingModule } from '@nestjs/testing';
import * as XLSX from 'xlsx';
import { RewardsService } from './rewards.service';
import { PrismaService } from '../prisma/prisma.service';
import { GifsyRoleService } from '../common/rbac/gifsy-role.service';
import { WalletService } from '../wallet/wallet.service';
import { TenantSettingsService } from '../tenant/tenant-settings.service';
import { NotificationsService } from '../notifications/notifications.service';
import { Msg91Service } from '../notifications/msg91.service';
import { HubbleService } from '../hubble/hubble.service';
import { JwtPayload } from '../common/decorators/current-user.decorator';
import { istDateKey } from '../common/ist-date';
import { fyLabelOfDayKey } from './rewards-fulfilment.helpers';
import { groupedFulfilmentNotices } from './rewards.service';

const DAY = 86_400_000;
const gifsy: JwtPayload = { sub: 'admin1', role: 'GIFSY_ADMIN', clientId: 'deoleo', phone: '9990001111', name: '' };

/** IST day key `n` days before now, and its DD-MM-YYYY sheet text. */
const daysAgo = (n: number) => istDateKey(new Date(Date.now() - n * DAY));
const sheetText = (key: string) => key.split('-').reverse().join('-');
/**
 * Notices minus the calendar-driven ones (earlier quarter / previous FY). `daysAgo(n)` falls in the previous quarter
 * (or FY) during the first n days of a quarter, where those notices are CORRECT — they have their own tests below, so
 * tests about other behaviour ignore them instead of failing on the first days of January / April / July / October.
 */
const nonCalendarNotices = <T extends { kind: string }>(ns: T[] | undefined): T[] =>
  (ns ?? []).filter((n) => n.kind !== 'EARLIER_QUARTER_DELIVERY' && n.kind !== 'PREVIOUS_FY_DELIVERY');
const istNoon = (key: string) => {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d, 12) - 330 * 60_000);
};

// ── A stateful fake of ONE order row ───────────────────────────────────────────
type Row = Record<string, unknown>;
let order: Row;
const history: Row[] = [];

const mockPrisma = {
  cancelledVoucherCode: { findFirst: jest.fn().mockResolvedValue(null) },
  channelPartner: { findFirst: jest.fn().mockResolvedValue({ userId: 'u1', phone: '9811111111', ownerName: 'Owner' }) },
  auditLog: { create: jest.fn().mockResolvedValue({}) },
  walletTransaction: { findFirst: jest.fn().mockResolvedValue(null) },
  user: { findMany: jest.fn().mockResolvedValue([]) },
  client: { findFirst: jest.fn().mockResolvedValue({ features: {} }), findUnique: jest.fn().mockResolvedValue(null) },
  redemptionOrder: {
    // The upload's lookup includes the order's status history (its earliest allowed back-date).
    findFirst: jest.fn(async () => (order ? { ...order, statusHistory: [...((order.statusHistory as Row[]) ?? []), ...history] } : null)),
    findUnique: jest.fn(async () => ({ ...order })),
    findUniqueOrThrow: jest.fn(async () => ({ ...order })),
    // The POD "No POD" lookup on the console order detail (merged from feat/pod-upload) — not under test here.
    findMany: jest.fn(async () => []),
    updateMany: jest.fn(async ({ where, data }: { where: Row; data: Row }) => {
      if (where.status !== undefined && where.status !== order.status) return { count: 0 };
      if (where.pointsDeducted !== undefined && !((order.pointsDeducted as number) > 0)) return { count: 0 };
      for (const [k, v] of Object.entries(data)) if (v !== undefined) order[k] = v;
      return { count: 1 };
    }),
  },
  redemptionStatusHistory: {
    create: jest.fn(async ({ data }: { data: Row }) => {
      history.push({ ...data, createdAt: new Date() });
      return data;
    }),
  },
  rewardStockMovement: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn().mockResolvedValue(null), create: jest.fn() },
  $executeRaw: jest.fn().mockResolvedValue(1),
  $queryRaw: jest.fn().mockResolvedValue([]),
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  $transaction: jest.fn((fn: (tx: any) => unknown) => fn(mockPrisma)),
};
const mockNotifications = {
  enqueue: jest.fn(),
  writeInApp: jest.fn(),
  notifyUser: jest.fn(),
  notifyUserWithChannels: jest.fn().mockResolvedValue(undefined),
};

const baseOrder = (over: Row = {}): Row => ({
  id: 'o1',
  orderNumber: 'RDM-1',
  partnerId: 'cp1',
  status: 'CONFIRMED',
  redemptionMode: 'PHYSICAL_GIFT',
  fulfilmentChannel: null,
  voucherCode: null,
  voucherPin: null,
  voucherProvider: null,
  trackingNumber: null,
  pointsDeducted: 1000,
  metadata: {},
  createdAt: new Date(Date.now() - 30 * DAY),
  dispatchedAt: null,
  deliveredAt: null,
  cancelledAt: null,
  partner: { clientId: 'deoleo' },
  ...over,
});

const HEADERS = ['Order Number', 'Voucher Code', 'Voucher Provider', 'Tracking Number', 'New Status', 'Dispatch date', 'Delivery date'];
/** One-row upload file: [voucherCode, provider, tracking, newStatus, dispatchDate, deliveryDate]. */
const file = (cells: (string | number | null)[]): Express.Multer.File => {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([HEADERS, ['RDM-1', ...cells]]), 'Fulfilment');
  return { buffer: XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer, originalname: 'f.xlsx' } as Express.Multer.File;
};
const milestoneKeys = () => mockNotifications.notifyUserWithChannels.mock.calls.map((c) => (c[0] as { eventKey: string }).eventKey);
const statusWrites = () =>
  mockPrisma.redemptionOrder.updateMany.mock.calls
    .map((c) => (c[0] as { data: Row }).data)
    .filter((d) => d.status !== undefined);

describe('bulk fulfilment upload v2 (real transitionOrder)', () => {
  let service: RewardsService;

  // Dates here are "n days ago" and several tests expect NO "earlier quarter" TDS notice. Near a quarter start (e.g. 1 Jan)
  // "5 days ago" is in the previous quarter and that notice correctly appears. So pin the clock (Date only) for the whole
  // file — fixtures included — to the middle of the PREVIOUS IST quarter, computed from the real date: always in the
  // past, never within 45 days of a quarter boundary.
  beforeEach(() => {
    const ist = new Date(Date.now() + 330 * 60_000); // IST wall clock
    const qStartMonth = Math.floor(ist.getUTCMonth() / 3) * 3;
    const qStartUtc = Date.UTC(ist.getUTCFullYear(), qStartMonth, 1) - 330 * 60_000;
    jest.useFakeTimers({
      now: new Date(qStartUtc - 45 * DAY + 6 * 3_600_000),
      doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask', 'hrtime', 'performance'],
    });
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    history.length = 0;
    order = baseOrder();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        RewardsService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: WalletService, useValue: { reverse: jest.fn(), debitRedeem: jest.fn() } },
        { provide: TenantSettingsService, useValue: { getEffectiveSettings: jest.fn(), getConversionRate: jest.fn(), getOtpTemplateId: jest.fn() } },
        { provide: NotificationsService, useValue: mockNotifications },
        { provide: Msg91Service, useValue: { sendOtp: jest.fn() } },
        { provide: HubbleService, useValue: { isConfigured: jest.fn().mockReturnValue(false) } },
        { provide: GifsyRoleService, useValue: { getPermissions: jest.fn().mockResolvedValue(new Set()) } },
      ],
    }).compile();
    service = module.get(RewardsService);
  });

  describe('one-upload jump', () => {
    it('CONFIRMED → DELIVERED: 3 guarded transitions, 3 history rows, ONE member notification (DELIVERED)', async () => {
      const res = await service.uploadFulfilment(gifsy, file(['', '', 'TRK-1', 'Delivered', null, null]));
      expect(res).toMatchObject({ processed: 1, succeeded: 1, failed: 0, errors: [], notices: [] });
      expect(statusWrites().map((d) => d.status)).toEqual(['PROCESSING', 'DISPATCHED', 'DELIVERED']);
      expect(history.map((h) => [h.fromStatus, h.toStatus])).toEqual([
        ['CONFIRMED', 'PROCESSING'],
        ['PROCESSING', 'DISPATCHED'],
        ['DISPATCHED', 'DELIVERED'],
      ]);
      // Tracking rides on the FIRST step; each step stamps its own column (no back-dating → now).
      expect(statusWrites()[0].trackingNumber).toBe('TRK-1');
      expect(statusWrites()[1].dispatchedAt).toBeInstanceOf(Date);
      expect(statusWrites()[2].deliveredAt).toBeInstanceOf(Date);
      expect(history.every((h) => h.metadata === undefined)).toBe(true);
      // The DELIVERED step's payee/TDS snapshot ran (in-tx raw update).
      expect(mockPrisma.$executeRaw).toHaveBeenCalled();
      expect(milestoneKeys()).toEqual(['ORDER_DELIVERED']);
      expect(mockNotifications.notifyUserWithChannels.mock.calls[0][0]).toMatchObject({
        vars: expect.objectContaining({ orderId: 'RDM-1', trackingId: 'TRK-1' }),
      });
      expect(order.status).toBe('DELIVERED');
    });

    it('PROCESSING → DELIVERED: 2 steps, one notification', async () => {
      order = baseOrder({ status: 'PROCESSING' });
      const res = await service.uploadFulfilment(gifsy, file(['', '', '', 'DELIVERED', null, null]));
      expect(res.succeeded).toBe(1);
      expect(history.map((h) => h.toStatus)).toEqual(['DISPATCHED', 'DELIVERED']);
      expect(milestoneKeys()).toEqual(['ORDER_DELIVERED']);
    });

    it('a known refusal (digital voucher, no code) is caught BEFORE writing: nothing moves, no message', async () => {
      order = baseOrder({ redemptionMode: 'GIFT_CARD', fulfilmentChannel: 'DIGITAL_VOUCHER' }); // no code
      const res = await service.uploadFulfilment(gifsy, file(['', '', '', 'DELIVERED', null, sheetText(daysAgo(2))]));
      expect(res).toMatchObject({ succeeded: 0, failed: 1, notices: [] });
      expect(res.errors).toEqual([{
        row: 2,
        orderNumber: 'RDM-1',
        message:
          'Not changed (still CONFIRMED): DELIVERED would be refused — A voucher code is required before a digital voucher order can be marked delivered.',
      }]);
      expect(mockPrisma.redemptionOrder.updateMany).not.toHaveBeenCalled();
      expect(history).toHaveLength(0);
      expect(milestoneKeys()).toEqual([]);
    });

    it('a cash order jump is refused up front with nothing written', async () => {
      order = baseOrder({ redemptionMode: 'UPI' });
      const res = await service.uploadFulfilment(gifsy, file(['', '', '', 'DELIVERED', null, null]));
      expect(res.errors[0].message).toBe(
        'Not changed (still CONFIRMED): PROCESSING would be refused — Cash redemptions are settled via payout, not the dispatch workflow.',
      );
      expect(history).toHaveLength(0);
    });

    it('a refund on an order that already holds a code is refused up front (transitionOrder never called)', async () => {
      order = baseOrder({ status: 'PROCESSING', redemptionMode: 'GIFT_CARD', voucherCode: 'LIVE-1' });
      const spy = jest.spyOn(service, 'transitionOrder');
      const res = await service.uploadFulfilment(gifsy, file(['', '', '', 'cancelled', null, null]));
      expect(res.errors[0].message).toBe("A voucher code was issued for this order. Record 'Voucher cancelled with vendor' first, then refund.");
      expect(spy).not.toHaveBeenCalled();
    });

    it('CONCURRENT change mid-jump: the step is refused (CAS), the row says where it stopped, no message for a status it did not reach, no notices', async () => {
      // After PROCESSING lands, another user moves the order on to DISPATCHED.
      mockPrisma.redemptionStatusHistory.create.mockImplementationOnce(async ({ data }: { data: Row }) => {
        history.push({ ...data, createdAt: new Date() });
        order.status = 'DISPATCHED';
        return data;
      });
      const d = daysAgo(3);
      const res = await service.uploadFulfilment(gifsy, file(['', '', '', 'DELIVERED', null, sheetText(d)]));
      expect(res).toMatchObject({ succeeded: 0, failed: 1, notices: [] });
      expect(res.errors[0].message).toBe(
        'Moved CONFIRMED → PROCESSING; DISPATCHED refused: The order was changed by another upload or user at the same time — re-check it and re-upload this row',
      );
      // Only the row's own PROCESSING step wrote; the order's dispatch / delivery stamps were not touched by it.
      expect(history.map((h) => h.toStatus)).toEqual(['PROCESSING']);
      expect(order.deliveredAt).toBeNull();
      expect(milestoneKeys()).toEqual([]); // PROCESSING is not a member milestone; never ORDER_DELIVERED
    });

    it('a transition that reports "skipped" is never counted as applied', async () => {
      jest.spyOn(service, 'transitionOrder')
        .mockResolvedValueOnce({ order: { ...order, status: 'PROCESSING' } } as never)
        .mockResolvedValueOnce({ order: { ...order }, skipped: true } as never);
      const res = await service.uploadFulfilment(gifsy, file(['', '', '', 'DELIVERED', null, null]));
      expect(res.errors[0].message).toMatch(/^Moved CONFIRMED → PROCESSING; DISPATCHED refused: The order was changed by another upload or user/);
      expect(milestoneKeys()).toEqual([]);
    });

    it('a jump that issues the voucher code: the code message supersedes the milestone (no ORDER_DELIVERED)', async () => {
      order = baseOrder({ redemptionMode: 'GIFT_CARD', fulfilmentChannel: 'DIGITAL_VOUCHER' });
      const voucherSpy = jest
        .spyOn(service as unknown as { notifyVoucherIssued: () => Promise<void> }, 'notifyVoucherIssued')
        .mockResolvedValue(undefined);
      const res = await service.uploadFulfilment(gifsy, file(['CODE-123', 'Amazon', '', 'DELIVERED', null, null]));
      expect(res.succeeded).toBe(1);
      expect(statusWrites()[0]).toMatchObject({ status: 'PROCESSING', voucherCode: 'CODE-123' });
      expect(statusWrites()[1].voucherCode).toBeUndefined(); // fill values only on the first step
      expect(order.status).toBe('DELIVERED');
      expect(voucherSpy).toHaveBeenCalledTimes(1);
      expect(milestoneKeys()).toEqual([]);
    });

    it('other edges stay single-step (CANCELLED from PROCESSING) with their own notification', async () => {
      order = baseOrder({ status: 'PROCESSING' });
      const res = await service.uploadFulfilment(gifsy, file(['', '', '', 'cancelled', null, null]));
      expect(res.succeeded).toBe(1);
      expect(history.map((h) => [h.fromStatus, h.toStatus])).toEqual([['PROCESSING', 'CANCELLED']]);
      expect(milestoneKeys()).toEqual(['ORDER_CANCELLED']);
    });

    it('a backward target is a row error naming the current status + allowed next steps; nothing written', async () => {
      order = baseOrder({ status: 'DELIVERED' });
      const res = await service.uploadFulfilment(gifsy, file(['', '', '', 'Dispatched', null, null]));
      expect(res.errors[0].message).toBe("Can't move this order to DISPATCHED: it is DELIVERED; from DELIVERED it can only go to RETURNED");
      expect(mockPrisma.redemptionOrder.updateMany).not.toHaveBeenCalled();
    });

    it('an unreachable target (FAILED from CONFIRMED) is a row error', async () => {
      const res = await service.uploadFulfilment(gifsy, file(['', '', '', 'FAILED', null, null]));
      expect(res.errors[0].message).toMatch(/^Can't move this order to FAILED: it is CONFIRMED; from CONFIRMED it can only go to /);
      expect(mockPrisma.redemptionOrder.updateMany).not.toHaveBeenCalled();
    });
  });

  describe('lenient New Status', () => {
    it.each(['In transit', 'Transit', ' in-transit ', 'dispatched'])('%p on a PROCESSING order → DISPATCHED', async (word) => {
      order = baseOrder({ status: 'PROCESSING' });
      const res = await service.uploadFulfilment(gifsy, file(['', '', '', word, null, null]));
      expect(res.succeeded).toBe(1);
      expect(order.status).toBe('DISPATCHED');
      expect(milestoneKeys()).toEqual(['ORDER_DISPATCHED']);
    });

    it('an unknown word lists the valid ones', async () => {
      const res = await service.uploadFulfilment(gifsy, file(['', '', '', 'Shipped', null, null]));
      expect(res.errors[0].message).toBe(
        'Unknown New Status "Shipped" — use one of: PROCESSING, DISPATCHED, DELIVERED, CANCELLED, FAILED, RETURNED ("In transit" = DISPATCHED)',
      );
    });
  });

  describe('Dispatch / Delivery dates', () => {
    it('back-dates the stamps (12:00 IST), records effectiveAt in history metadata, keeps one notification', async () => {
      const dispatch = daysAgo(10);
      const delivery = daysAgo(5);
      const res = await service.uploadFulfilment(gifsy, file(['', '', '', 'DELIVERED', sheetText(dispatch), sheetText(delivery)]));
      expect(res).toMatchObject({ succeeded: 1, failed: 0 });
      expect(nonCalendarNotices(res.notices)).toEqual([]);
      expect(order.dispatchedAt).toEqual(istNoon(dispatch));
      expect(order.deliveredAt).toEqual(istNoon(delivery));
      expect(history.map((h) => (h.metadata as { effectiveAt?: string } | undefined)?.effectiveAt)).toEqual([
        istNoon(dispatch).toISOString(), // PROCESSING: never after the dispatch
        istNoon(dispatch).toISOString(),
        istNoon(delivery).toISOString(),
      ]);
      expect(history[2].metadata).toMatchObject({ effectiveAtSource: 'FULFILMENT_SHEET' });
      expect(milestoneKeys()).toEqual(['ORDER_DELIVERED']);
    });

    it('an Excel date cell (serial number) works like the text', async () => {
      order = baseOrder({ status: 'PROCESSING' });
      const key = daysAgo(3);
      const [y, m, d] = key.split('-').map(Number);
      const serial = Date.UTC(y, m - 1, d) / DAY + 25_569;
      const res = await service.uploadFulfilment(gifsy, file(['', '', '', 'DISPATCHED', serial, null]));
      expect(res.succeeded).toBe(1);
      expect(order.dispatchedAt).toEqual(istNoon(key));
    });

    it('a single-step DELIVERED with today\'s date stamps now (no back-dating metadata)', async () => {
      order = baseOrder({ status: 'DISPATCHED', dispatchedAt: new Date(Date.now() - 2 * DAY) });
      const before = Date.now();
      const res = await service.uploadFulfilment(gifsy, file(['', '', '', 'DELIVERED', null, sheetText(istDateKey(new Date()))]));
      expect(res.succeeded).toBe(1);
      expect((order.deliveredAt as Date).getTime()).toBeGreaterThanOrEqual(before);
      expect(history[0].metadata).toBeUndefined();
    });

    it('a date for a step already done: the SAME date is no change (re-upload → skipped); a DIFFERENT one names the saved date', async () => {
      order = baseOrder({ status: 'DISPATCHED', dispatchedAt: istNoon(daysAgo(2)) });
      let res = await service.uploadFulfilment(gifsy, file(['', '', '', '', sheetText(daysAgo(2)), null]));
      expect(res).toMatchObject({ skipped: 1, failed: 0, succeeded: 0 });
      res = await service.uploadFulfilment(gifsy, file(['', '', '', 'Dispatched', sheetText(daysAgo(2)), null]));
      expect(res).toMatchObject({ skipped: 1, failed: 0 });
      res = await service.uploadFulfilment(gifsy, file(['', '', 'TRK-9', '', sheetText(daysAgo(1)), null]));
      expect(res.errors[0].message).toBe(`Dispatch date already saved as ${sheetText(daysAgo(2))}; it can't be changed from the sheet`);
      expect(mockPrisma.redemptionOrder.updateMany).not.toHaveBeenCalled();
    });

    it('a date for a step that neither happens nor happened is a row error (nothing written)', async () => {
      order = baseOrder({ status: 'PROCESSING' });
      const res = await service.uploadFulfilment(gifsy, file(['', '', 'TRK-9', '', sheetText(daysAgo(1)), null]));
      expect(res.errors[0].message).toBe(
        'Dispatch date applies only when the status moves to DISPATCHED in this row, but this row does not change its status (PROCESSING) — clear the Dispatch date',
      );
      expect(mockPrisma.redemptionOrder.updateMany).not.toHaveBeenCalled();
    });

    it('RE-UPLOAD of the whole sheet after a jump with both dates changes nothing', async () => {
      const row = ['', '', '', 'DELIVERED', sheetText(daysAgo(6)), sheetText(daysAgo(3))];
      expect((await service.uploadFulfilment(gifsy, file(row))).succeeded).toBe(1);
      const writes = mockPrisma.redemptionOrder.updateMany.mock.calls.length;
      const res = await service.uploadFulfilment(gifsy, file(row));
      expect(res).toMatchObject({ skipped: 1, failed: 0, succeeded: 0 });
      expect(mockPrisma.redemptionOrder.updateMany.mock.calls.length).toBe(writes);
    });

    it('RE-UPLOAD after a partial stop: the already-saved Dispatch date does not fail the row; delivery applies', async () => {
      const dispatched = istNoon(daysAgo(4));
      order = baseOrder({
        status: 'DISPATCHED', dispatchedAt: dispatched,
        statusHistory: [{ toStatus: 'DISPATCHED', createdAt: new Date(), metadata: { effectiveAt: dispatched.toISOString() } }],
      });
      const res = await service.uploadFulfilment(gifsy, file(['', '', '', 'DELIVERED', sheetText(daysAgo(4)), sheetText(daysAgo(2))]));
      expect(res).toMatchObject({ succeeded: 1, failed: 0 });
      expect(order.deliveredAt).toEqual(istNoon(daysAgo(2)));
      expect(order.dispatchedAt).toEqual(dispatched);
    });

    it("earliest allowed date = the order's latest status time (its CONFIRMED / OTP row), named in the error", async () => {
      order = baseOrder({ statusHistory: [{ toStatus: 'CONFIRMED', createdAt: istNoon(daysAgo(20)), metadata: null }] });
      const res = await service.uploadFulfilment(gifsy, file(['', '', '', 'DELIVERED', null, sheetText(daysAgo(25))]));
      expect(res.errors[0].message).toBe(
        `Delivery date ${sheetText(daysAgo(25))} is before the order's last status change (CONFIRMED on ${sheetText(daysAgo(20))})`,
      );
    });

    it('future / before redemption / delivery before dispatch / unreadable → row errors', async () => {
      const tomorrow = istDateKey(new Date(Date.now() + DAY));
      let res = await service.uploadFulfilment(gifsy, file(['', '', '', 'DELIVERED', null, sheetText(tomorrow)]));
      expect(res.errors[0].message).toMatch(/is in the future/);
      res = await service.uploadFulfilment(gifsy, file(['', '', '', 'DELIVERED', sheetText(daysAgo(31)), null]));
      expect(res.errors[0].message).toMatch(/is before the order was redeemed/); // no history → the redemption
      res = await service.uploadFulfilment(gifsy, file(['', '', '', 'DELIVERED', sheetText(daysAgo(3)), sheetText(daysAgo(4))]));
      expect(res.errors[0].message).toMatch(/is before the dispatch date/);
      res = await service.uploadFulfilment(gifsy, file(['', '', '', 'DELIVERED', 'soon', null]));
      expect(res.errors[0].message).toBe('Dispatch date "soon" is not a date — use DD-MM-YYYY (e.g. 28-11-2026)');
      expect(mockPrisma.redemptionOrder.updateMany).not.toHaveBeenCalled();
    });

    it("delivery may not be before the order's stored dispatchedAt", async () => {
      order = baseOrder({ status: 'DISPATCHED', dispatchedAt: istNoon(daysAgo(5)) });
      const res = await service.uploadFulfilment(gifsy, file(['', '', '', 'DELIVERED', null, sheetText(daysAgo(6))]));
      expect(res.errors[0].message).toBe(`Delivery date ${sheetText(daysAgo(6))} is before the dispatch date ${sheetText(daysAgo(5))}`);
    });

    it('a previous-FY Delivery date is applied AND listed in notices', async () => {
      const old = daysAgo(400);
      order = baseOrder({ status: 'DISPATCHED', createdAt: new Date(Date.now() - 500 * DAY), dispatchedAt: new Date(Date.now() - 450 * DAY) });
      const res = await service.uploadFulfilment(gifsy, file(['', '', '', 'DELIVERED', null, sheetText(old)]));
      expect(res.succeeded).toBe(1);
      expect(order.deliveredAt).toEqual(istNoon(old));
      const fy = fyLabelOfDayKey(old);
      expect(res.notices).toEqual([{
        kind: 'PREVIOUS_FY_DELIVERY', row: 2, orderNumber: 'RDM-1',
        message: `Delivery date ${sheetText(old)} is in FY ${fy}, so this gift counts in FY ${fy} for 194R TDS. Check that year's TDS figures.`,
      }]);
      expect(res).toMatchObject({ noticeCount: 1, noticeCounts: { PREVIOUS_FY_DELIVERY: 1 } });
    });

    it('only a Delivery date in a jump: dispatch recorded on it, and the result says so', async () => {
      const d = daysAgo(4);
      const res = await service.uploadFulfilment(gifsy, file(['', '', '', 'DELIVERED', null, sheetText(d)]));
      expect(res.succeeded).toBe(1);
      expect(order.dispatchedAt).toEqual(istNoon(d));
      // ONE grouped line (not a per-row notice); the inherited steps say where their date came from.
      const notices = nonCalendarNotices(res.notices);
      expect(notices).toEqual([expect.objectContaining({ kind: 'DISPATCH_FROM_DELIVERY_DATE', row: null, count: 1 })]);
      expect(notices[0].message).toMatch(/^1 order had no Dispatch date, so the dispatch was recorded on the Delivery date \(RDM-1\)\./);
      expect(history.map((h) => (h.metadata as { effectiveAtSource?: string }).effectiveAtSource)).toEqual([
        'INHERITED_FROM_DELIVERY_DATE', 'INHERITED_FROM_DELIVERY_DATE', 'FULFILMENT_SHEET',
      ]);
    });
  });

  describe('timeline readers prefer the back-dated effective time', () => {
    const recorded = new Date();
    const effective = new Date(Date.now() - 10 * DAY);
    const rows = [
      { fromStatus: 'PENDING', toStatus: 'CONFIRMED', changedById: null, notes: null, createdAt: new Date(Date.now() - 20 * DAY), metadata: null },
      { fromStatus: 'DISPATCHED', toStatus: 'DELIVERED', changedById: null, notes: null, createdAt: recorded, metadata: { effectiveAt: effective.toISOString(), effectiveAtSource: 'FULFILMENT_SHEET' } },
    ];

    it('partner /track timeline: createdAt = the effective time; metadata never returned', async () => {
      order = baseOrder({ status: 'DELIVERED', deliveredAt: effective, reward: { id: 'r', name: 'R', imageUrls: [] }, quantity: 1, statusHistory: rows });
      const res = await service.trackOrder(gifsy, 'o1') /* Gifsy: no member-partner check */;
      expect(res.tracking.timeline).toEqual([
        { fromStatus: 'PENDING', toStatus: 'CONFIRMED', createdAt: rows[0].createdAt },
        { fromStatus: 'DISPATCHED', toStatus: 'DELIVERED', createdAt: effective },
      ]);
      expect(JSON.stringify(res)).not.toContain('FULFILMENT_SHEET');
    });

    it('console order detail: `at` = effective, `recordedAt` only for the back-dated row', async () => {
      order = baseOrder({
        status: 'DELIVERED', deliveredAt: effective, reward: { name: 'R' }, partner: { clientId: 'deoleo', businessName: 'B' },
        fulfilledByVendor: null, statusHistory: rows, quantity: 1, valuePaise: null,
      });
      const res = await service.getFulfilmentOrder(gifsy, 'o1');
      expect(res.statusHistory.map((h) => [h.status, h.at, h.recordedAt, h.dateOrigin])).toEqual([
        ['CONFIRMED', rows[0].createdAt, null, null],
        ['DELIVERED', effective, recorded, 'date from the fulfilment sheet'],
      ]);
    });
  });

  describe('notice grouping', () => {
    it('previous-FY first, then earlier-quarter, then ONE grouped dispatch line (count + first 3), then failed notifications', () => {
      const out = groupedFulfilmentNotices(
        [
          { kind: 'NOTIFICATION_FAILED', row: 2, orderNumber: 'A', message: 'n' },
          { kind: 'EARLIER_QUARTER_DELIVERY', row: 3, orderNumber: 'B', message: 'q' },
          { kind: 'PREVIOUS_FY_DELIVERY', row: 9, orderNumber: 'C', message: 'fy9' },
          { kind: 'PREVIOUS_FY_DELIVERY', row: 4, orderNumber: 'D', message: 'fy4' },
        ],
        ['RDM-1', 'RDM-2', 'RDM-3', 'RDM-4', 'RDM-5'].map((orderNumber, i) => ({ row: 10 + i, orderNumber })),
      );
      expect(out.notices.map((n) => [n.kind, n.row])).toEqual([
        ['PREVIOUS_FY_DELIVERY', 4],
        ['PREVIOUS_FY_DELIVERY', 9],
        ['EARLIER_QUARTER_DELIVERY', 3],
        ['DISPATCH_FROM_DELIVERY_DATE', null],
        ['NOTIFICATION_FAILED', 2],
      ]);
      expect(out.notices[3]).toMatchObject({ count: 5 });
      expect(out.notices[3].message).toMatch(/^5 orders had no Dispatch date, so the dispatch was recorded on the Delivery date \(RDM-1, RDM-2, RDM-3 and 2 more\)\./);
      expect(out.noticeCounts).toEqual({ PREVIOUS_FY_DELIVERY: 2, EARLIER_QUARTER_DELIVERY: 1, DISPATCH_FROM_DELIVERY_DATE: 5, NOTIFICATION_FAILED: 1 });
      expect(out.noticeCount).toBe(5);
      // Distinct rows: A, B, C, D (rows 2, 3, 9, 4) + the 5 dispatch rows (rows 10–14 below).
      expect(out.noticeRowCount).toBe(9);
    });
  });

  describe('re-upload of identical fill values', () => {
    it('identical tracking (blank status) → skipped, no write', async () => {
      order = baseOrder({ status: 'DISPATCHED', trackingNumber: 'TRK-1', trackingUrl: 'https://t/1' });
      const upd = jest.spyOn(service, 'updateOrder');
      const res = await service.uploadFulfilment(gifsy, file(['', '', ' TRK-1 ', '', null, null]));
      expect(res).toMatchObject({ skipped: 1, succeeded: 0, failed: 0 });
      expect(upd).not.toHaveBeenCalled();
      expect(mockPrisma.redemptionOrder.updateMany).not.toHaveBeenCalled();
    });

    it('identical voucher code + provider with New Status = current status → skipped, no write, no re-notify', async () => {
      order = baseOrder({ status: 'DELIVERED', redemptionMode: 'GIFT_CARD', voucherCode: 'CODE-1', voucherProvider: 'Amazon' });
      const tr = jest.spyOn(service, 'transitionOrder');
      const res = await service.uploadFulfilment(gifsy, file(['CODE-1', 'Amazon', '', 'Delivered', null, null]));
      expect(res).toMatchObject({ skipped: 1, succeeded: 0, failed: 0 });
      expect(tr).not.toHaveBeenCalled();
      expect(milestoneKeys()).toEqual([]);
    });

    it('only the values that DIFFER are written (same code, new tracking)', async () => {
      order = baseOrder({ status: 'PROCESSING', redemptionMode: 'GIFT_CARD', voucherCode: 'CODE-1' });
      const upd = jest.spyOn(service, 'updateOrder').mockResolvedValue({ order: {} } as never);
      const res = await service.uploadFulfilment(gifsy, file(['CODE-1', '', 'TRK-2', '', null, null]));
      expect(res.succeeded).toBe(1);
      expect(upd).toHaveBeenCalledWith(gifsy, 'o1', { trackingNumber: 'TRK-2' }, expect.objectContaining({ onNotifyError: expect.any(Function) }));
    });
  });

  describe('a member notification failing AFTER the write committed never fails the row', () => {
    it('single step: saved, succeeded, with a NOTIFICATION_FAILED notice', async () => {
      order = baseOrder({ status: 'PROCESSING' });
      mockNotifications.notifyUserWithChannels.mockRejectedValueOnce(new Error('push down'));
      const res = await service.uploadFulfilment(gifsy, file(['', '', '', 'DISPATCHED', null, null]));
      expect(res).toMatchObject({ succeeded: 1, failed: 0, errors: [] });
      expect(order.status).toBe('DISPATCHED');
      expect(res.notices).toEqual([expect.objectContaining({
        kind: 'NOTIFICATION_FAILED', row: 2, orderNumber: 'RDM-1',
        message: 'Status saved as DISPATCHED, but the message to the outlet could not be sent (DISPATCHED message: push down). Tell the outlet directly.',
      })]);
    });

    it('jump: the final message failing is a notice, the row succeeded', async () => {
      mockNotifications.notifyUserWithChannels.mockRejectedValueOnce(new Error('push down'));
      const res = await service.uploadFulfilment(gifsy, file(['', '', '', 'DELIVERED', null, null]));
      expect(res).toMatchObject({ succeeded: 1, failed: 0 });
      expect(res.notices![0]).toMatchObject({ kind: 'NOTIFICATION_FAILED', message: expect.stringMatching(/^Status saved as DELIVERED, but the message to the outlet could not be sent \(DELIVERED message: push down\)/) });
    });

    it('voucher code issued on a blank-status row: the voucher message failing is a notice, the code is saved', async () => {
      order = baseOrder({ status: 'PROCESSING', redemptionMode: 'GIFT_CARD' });
      jest.spyOn(service as unknown as { notifyVoucherIssued: () => Promise<void> }, 'notifyVoucherIssued')
        .mockRejectedValueOnce(new Error('whatsapp down'));
      const res = await service.uploadFulfilment(gifsy, file(['CODE-9', 'Amazon', '', '', null, null]));
      expect(res).toMatchObject({ succeeded: 1, failed: 0, errors: [] });
      expect(order.voucherCode).toBe('CODE-9');
      expect(res.notices![0]).toMatchObject({ kind: 'NOTIFICATION_FAILED', message: expect.stringContaining('voucher-code message: whatsapp down') });
    });

    it('the on-screen transition is unchanged: without the bulk handler a notification failure still throws', async () => {
      order = baseOrder({ status: 'PROCESSING' });
      mockNotifications.notifyUserWithChannels.mockRejectedValueOnce(new Error('push down'));
      await expect(service.transitionOrder(gifsy, 'o1', { toStatus: 'DISPATCHED' as never })).rejects.toThrow('push down');
    });
  });
});
